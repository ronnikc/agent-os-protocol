// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Agent OS Services Frontend (`/services/app.js` — Standalone Pay-Per-Call x402 AI Services & Seller Studio).
 * Zero CDN dependencies, zero secret storage, works independently without Lobby or Panel redirects.
 */

import { verifiedBytes } from '/shared/orders-client.js?review=38';
import { bindCheckoutDraft, CREATOR_HANDOFF, validateCreatorServiceDraft } from '/shared/phase38-storefront.js?review=38';
import { buildExplorerTxUrl, executeLivePaidX402Service } from '/shared/x402-wallet-pay.js?v=6.0.0-wc3&review=38';
import { hasConcordiumSigner, resolveConcordiumProvider } from '/shared/concordium-mobile-wc.js?v=6.0.0-wc3';
import { createAdminSecurityInboxController } from '/shared/admin-security-inbox.js?v=5.0.0-alerts1';
import {
  bindGlobalDevicePasskey,
  clearSellerSessionToken,
  ensureSellerAuthToken,
  initMobileNavToggle,
  initSelectedMarketplacePackBanner,
  isWebAuthnSupported,
  readGlobalWalletSession,
  readSellerSessionToken,
  saveGlobalWalletSession,
  silentReconnectWallets,
  subscribeLiveWalletChanges,
  syncLiveWalletAccounts,
  unlockGlobalDevicePasskey,
} from '/shared/wallet-session.js?v=6.0.0-wc3';

const CUSTOM_LOBBY_PARAM = typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('lobby') : null;
const LOBBY_ORIGIN = (() => {
  if (CUSTOM_LOBBY_PARAM && /^https?:\/\//.test(CUSTOM_LOBBY_PARAM)) return CUSTOM_LOBBY_PARAM.replace(/\/$/, '');
  return 'https://lobby.agent-os-protocol.com';
})();
const CATALOG_CACHE_KEY = 'agent_os_x402_services_cache_v1';

const PROVIDER_MODELS = {
  openai: [
    { id: 'gpt-image-2.6-sunburst', label: 'gpt-image-2.6-sunburst [Image Gen]', kind: 'image', imageGen: true, thinking: false },
    { id: 'gpt-image-1.5', label: 'gpt-image-1.5 [Image Gen]', kind: 'image', imageGen: true, thinking: false },
    { id: 'gpt-5', label: 'gpt-5 [Thinking]', kind: 'thinking', imageGen: false, thinking: true },
    { id: 'o4-mini', label: 'o4-mini [Thinking]', kind: 'thinking', imageGen: false, thinking: true },
    { id: 'gpt-4o-mini', label: 'gpt-4o-mini [Chat]', kind: 'text', imageGen: false, thinking: false },
    { id: 'gpt-4o', label: 'gpt-4o [Chat]', kind: 'text', imageGen: false, thinking: false },
    { id: 'gpt-4.1', label: 'gpt-4.1 [Chat]', kind: 'text', imageGen: false, thinking: false },
  ],
  gemini: [
    { id: 'imagen-3.0-generate-002', label: 'imagen-3.0-generate-002 [Image Gen]', kind: 'image', imageGen: true, thinking: false },
    { id: 'gemini-2.5-flash-image', label: 'gemini-2.5-flash-image [Image Gen]', kind: 'image', imageGen: true, thinking: false },
    { id: 'gemini-2.5-pro', label: 'gemini-2.5-pro [Thinking]', kind: 'thinking', imageGen: false, thinking: true },
    { id: 'gemini-2.5-flash', label: 'gemini-2.5-flash [Thinking]', kind: 'thinking', imageGen: false, thinking: true },
  ],
  anthropic: [
    { id: 'claude-sonnet-4-5', label: 'claude-sonnet-4-5 [Thinking]', kind: 'thinking', imageGen: false, thinking: true },
    { id: 'claude-opus-4-1', label: 'claude-opus-4-1 [Thinking]', kind: 'thinking', imageGen: false, thinking: true },
    { id: 'claude-3-5-haiku-latest', label: 'claude-3-5-haiku-latest [Chat]', kind: 'text', imageGen: false, thinking: false },
  ],
  ollama: [
    { id: 'llama3.2', label: 'llama3.2 [Chat · Local]', kind: 'text', imageGen: false, thinking: false },
    { id: 'deepseek-r1:14b', label: 'deepseek-r1:14b [Thinking · Local]', kind: 'thinking', imageGen: false, thinking: true },
    { id: 'qwen2.5-coder:14b', label: 'qwen2.5-coder:14b [Chat · Local]', kind: 'text', imageGen: false, thinking: false },
  ],
};

const BUNDLED_SKILLS = [
  'design-tokens-and-visual-polish',
  'personal-agent-launcher-and-5-tool-commerce',
  'walletconnect-caip397-and-multichain-agent-wallets',
  'cbom-discovery-and-quantum-risk-inventory',
  'pqc-tls-pki-and-crypto-agility-migration',
  'research-synthesis-and-briefing',
  'soc-alert-triage-ioc-and-case-response',
  'concordium-wallet-integration',
];

const DEFAULT_STARTER_TEMPLATES = [
  {
    id: 'avatar-studio',
    title: 'AI Agent Avatar Studio',
    category: 'image-avatars',
    defaultProvider: 'openai',
    defaultModelId: 'gpt-image-2.6-sunburst',
    defaultAgentRoleId: 'game-ui-and-2d-asset-designer',
    defaultSkills: ['personal-agent-launcher-and-5-tool-commerce', 'design-tokens-and-visual-polish'],
    defaultInstructionPrompt: 'Generate a crisp, high-contrast square 1024x1024 emblem/avatar portrait for an autonomous AI agent identity card.',
    description: 'Generates custom AI Agent ID avatars (1024x1024 PNG / SVG) for Concordium CIS-8004 Agent Cards, Swarm Lobbies, and /launch/ profiles.',
    sampleInput: { agentName: 'Nordic Shopper', prompt: 'Futuristic cyan and cobalt Nordic shield crest with subtle geometric runes', style: 'nordic' },
  },
  {
    id: 'cbom-security-audit',
    title: 'CBOM & Post-Quantum Risk Brief',
    category: 'security-cbom',
    defaultProvider: 'anthropic',
    defaultModelId: 'claude-sonnet-4-5',
    defaultAgentRoleId: 'crypto-asset-discovery-auditor',
    defaultSkills: ['cbom-discovery-and-quantum-risk-inventory', 'pqc-tls-pki-and-crypto-agility-migration'],
    defaultInstructionPrompt: 'Analyze the provided stack or code snippet for classical cryptography exposure and produce a NIST FIPS-203/204/205 migration checklist.',
    description: 'Pay-per-call cryptographic bill of materials (CBOM) and NIST FIPS-203/204/205 post-quantum readiness assessment.',
    sampleInput: { targetSummary: 'Node 22 API using TLS 1.3, Ed25519 webhooks, JWT RS256, and Concordium wallet auth' },
  },
  {
    id: 'web-research-brief',
    title: 'Verified Market & Vendor Research Brief',
    category: 'research',
    defaultProvider: 'gemini',
    defaultModelId: 'gemini-2.5-pro',
    defaultAgentRoleId: 'personal-agent-commerce-engineer',
    defaultSkills: ['personal-agent-launcher-and-5-tool-commerce', 'research-synthesis-and-briefing'],
    defaultInstructionPrompt: 'Produce a concise, decision-ready structured research brief comparing vendors, pricing, and technical tradeoffs.',
    description: 'On-demand structured vendor comparison, pricing audit, or technical market brief with SHA-256 delivery receipts.',
    sampleInput: { topic: 'Compare Concordium Mainnet, Base, BNB Smart Chain, and Solana for micro-payment AI agent commerce' },
  },
];

const state = {
  services: [],
  templates: DEFAULT_STARTER_TEMPLATES.slice(),
  sellerLobbies: [],
  editingSlug: '',
  editingRevision: null,
  editingPayTos: '',
  isPlatformAdmin: false,
  adminShowAllLobbies: false,
  spotPrices: { source: 'stablecoin-par-only', pricesUsd: { USDC: 1, USDT: 1 } },
  liveModelsCache: new Map(),
  chainFilter: 'all',
  activeDrawerService: null,
  activeDrawerTemplateId: null,
  selectedSkills: new Set(['design-tokens-and-visual-polish', 'personal-agent-launcher-and-5-tool-commerce']),
};

const $ = (id) => document.getElementById(id);

function escapeHtml(s) {
  return String(s ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatFactualUsd(usd) {
  const n = Number(usd);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 0.1) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}

function refreshGlobalIdentityBar() {
  const saved = readGlobalWalletSession();
  const pill = $('global-id-status-pill');
  const ccdBtn = $('btn-global-connect-ccd');
  const passBtn = $('btn-global-passkey');
  const sellerPassBtn = $('btn-seller-passkey');
  const savedAddr = String(saved.concordiumAddress || '').trim();
  const formDid = String($('seller-publisher-did')?.value || '').trim();
  const addr = savedAddr || formDid.replace(/^did:ccd:(?:mainnet|testnet):/, '').trim();
  const hasSignedSession = Boolean(addr && readSellerSessionToken(addr));

  if (pill) {
    const parts = [];
    if (addr) parts.push(`CCD ${addr.slice(0, 6)}…${addr.slice(-4)}`);
    if (hasSignedSession) parts.push('Session ✓');
    if (state.isPlatformAdmin) parts.push('★ Platform Admin');
    if (saved.evmAddress) parts.push(`EVM ${saved.evmAddress.slice(0, 6)}…${saved.evmAddress.slice(-4)}`);
    if (saved.solanaAddress) parts.push(`SOL ${saved.solanaAddress.slice(0, 5)}…${saved.solanaAddress.slice(-4)}`);
    if (saved.passkeyCredentialId) parts.push(saved.passkeyServerBound ? 'Passkey ✓' : 'Passkey (Upgrade)');
    pill.textContent = parts.length > 0 ? `✓ Connected: ${parts.join(' · ')}` : 'Wallet: Not connected yet';
  }
  if (ccdBtn) {
    ccdBtn.textContent = addr ? `✓ Concordium: ${addr.slice(0, 6)}…${addr.slice(-4)}` : 'Connect Concordium';
  }
  if (isWebAuthnSupported()) {
    if (saved.passkeyCredentialId && !hasSignedSession) {
      if (passBtn) passBtn.textContent = 'Sign In with Passkey';
      if (sellerPassBtn) sellerPassBtn.textContent = 'Sign In with Passkey';
    } else if (saved.passkeyCredentialId && saved.passkeyServerBound && hasSignedSession) {
      if (passBtn) passBtn.textContent = '✓ Passkey Bound';
      if (sellerPassBtn) sellerPassBtn.textContent = '✓ Passkey Bound';
    } else if (saved.passkeyCredentialId && !saved.passkeyServerBound) {
      if (passBtn) passBtn.textContent = 'Upgrade Passkey Sign-In';
      if (sellerPassBtn) sellerPassBtn.textContent = 'Upgrade Passkey Sign-In';
    }
  }
  getAdminSecurityInbox()?.setAdmin(state.isPlatformAdmin);
}

let adminSecurityInbox = null;
function getAdminSecurityInbox() {
  if (!adminSecurityInbox && typeof document !== 'undefined') {
    const mountEl = $('admin-security-inbox-mount');
    if (mountEl) {
      adminSecurityInbox = createAdminSecurityInboxController({
        mountEl,
        lobbyOrigin: LOBBY_ORIGIN,
        authorizedFetch: sellerAuthorizedFetch,
        onStatus: (msg) => {
          if ($('svc-status')) $('svc-status').textContent = msg;
        },
      });
    }
  }
  return adminSecurityInbox;
}

async function sellerAuthorizedFetch(url, options = {}, statusEl = null, interactive = true) {
  const saved = readGlobalWalletSession();
  const savedAddr = String(saved.concordiumAddress || '').trim();
  const formDid = String($('seller-publisher-did')?.value || '').trim();
  const account = savedAddr || formDid.replace(/^did:ccd:(?:mainnet|testnet):/, '').trim();
  const buildHeaders = (token) => ({
    ...(options.headers || {}),
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  });

  let token = readSellerSessionToken(account);
  let res = await fetch(url, { ...options, headers: buildHeaders(token) });
  if (res.status === 401) {
    const errData = await res.clone().json().catch(() => ({}));
    const isAuthErr = errData?.code === 'SELLER_AUTH_REQUIRED' || errData?.code === 'SELLER_AUTH_INVALID';
    if (isAuthErr && token) {
      // Evict stale/rotated server session token immediately so subsequent attempts re-sign cleanly.
      clearSellerSessionToken();
    }
    if (isAuthErr && interactive && account && hasConcordiumSigner()) {
      token = await ensureSellerAuthToken({
        lobbyOrigin: LOBBY_ORIGIN,
        account,
        forceRefresh: true,
        onStatus: (msg) => {
          if (statusEl) statusEl.textContent = msg;
        },
      });
      if (token) {
        res = await fetch(url, { ...options, headers: buildHeaders(token) });
      }
    }
  }
  return res;
}

async function refreshAdminSessionRole(interactive = false) {
  const saved = readGlobalWalletSession();
  const savedAddr = String(saved.concordiumAddress || '').trim();
  const formDid = String($('seller-publisher-did')?.value || '').trim();
  const account = savedAddr || formDid.replace(/^did:ccd:(?:mainnet|testnet):/, '').trim();
  if (!account) {
    state.isPlatformAdmin = false;
    refreshGlobalIdentityBar();
    return false;
  }
  try {
    const res = await sellerAuthorizedFetch(`${LOBBY_ORIGIN}/api/v1/marketplace/admin/me`, {}, $('seller-wallet-status'), interactive);
    const data = await res.json().catch(() => ({}));
    const prev = state.isPlatformAdmin;
    state.isPlatformAdmin = Boolean(res.ok && data?.ok && data?.isPlatformAdmin);
    if (state.isPlatformAdmin && !prev) {
      state.adminShowAllLobbies = true;
    }
    refreshGlobalIdentityBar();
    if (prev !== state.isPlatformAdmin) {
      renderServicesGrid();
      updateSellerLobbyReadiness();
    }
    return state.isPlatformAdmin;
  } catch {
    state.isPlatformAdmin = false;
    refreshGlobalIdentityBar();
    return false;
  }
}

function switchTab(tabId) {
  const target = tabId === 'seller' ? 'seller' : 'services';
  document.querySelectorAll('[data-mkt-tab]').forEach((btn) => {
    const active = btn.getAttribute('data-mkt-tab') === target;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  for (const id of ['services', 'seller']) {
    const pane = $(`mkt-pane-${id}`);
    if (pane) pane.hidden = id !== target;
  }
}

function renderGroupedModelOptions(sel, models, preferredModel, preferImage = false) {
  sel.textContent = '';
  const imageModels = models.filter((m) => m.imageGen || m.kind === 'image');
  const thinkingModels = models.filter((m) => !m.imageGen && m.kind !== 'image' && (m.thinking || m.kind === 'thinking'));
  const generalModels = models.filter((m) => !m.imageGen && m.kind !== 'image' && !m.thinking && m.kind !== 'thinking');

  const appendGroup = (label, list) => {
    if (list.length === 0) return;
    const og = document.createElement('optgroup');
    og.label = label;
    for (const m of list) {
      const opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = m.label || m.id;
      og.appendChild(opt);
    }
    sel.appendChild(og);
  };

  if (preferImage) {
    appendGroup('Image Generation Models [Image Gen]', imageModels);
    appendGroup('Reasoning / Thinking Models [Thinking]', thinkingModels);
    appendGroup('General & Fast Models [Chat]', generalModels);
  } else {
    appendGroup('Reasoning / Thinking Models [Thinking]', thinkingModels);
    appendGroup('General & Fast Models [Chat]', generalModels);
    appendGroup('Image Generation Models [Image Gen]', imageModels);
  }

  if (preferredModel && models.some((m) => m.id === preferredModel)) {
    sel.value = preferredModel;
  } else if (preferImage && imageModels.length > 0) {
    sel.value = imageModels[0].id;
  } else if (models.length > 0) {
    sel.value = models[0].id;
  }
}

function populateSellerModels(provider, preferredModel) {
  const sel = $('seller-model');
  const statusEl = $('seller-model-status');
  if (!sel) return;
  const preferImage = ($('seller-template')?.value || '') === 'avatar-studio';
  const lobbyId = $('seller-lobby-select')?.value || '';
  const cacheKey = `${lobbyId}:${provider}`;
  const cached = lobbyId ? state.liveModelsCache.get(cacheKey) : null;
  if (cached && cached.models.length > 0) {
    renderGroupedModelOptions(sel, cached.models, preferredModel, preferImage);
    if (statusEl) {
      statusEl.style.color = '#86efac';
      statusEl.textContent = `✓ Live from your Lobby ${provider} key: ${cached.counts.total} models (${cached.counts.imageGen} Image Gen · ${cached.counts.thinking} Thinking)`;
    }
    return;
  }
  const list = PROVIDER_MODELS[provider] || PROVIDER_MODELS.openai;
  renderGroupedModelOptions(sel, list, preferredModel, preferImage);
  if (statusEl) {
    statusEl.style.color = 'var(--color-text-muted)';
    statusEl.textContent = lobbyId
      ? 'Select a Lobby with a connected key (or click "Fetch Live Models") to load exact models enabled on your key.'
      : 'Connect your Concordium Wallet & select a Lobby above to fetch the exact live models enabled on your key.';
  }
}

async function fetchLiveSellerModels(preferredModel = '', forceRefresh = false) {
  const sel = $('seller-model');
  const statusEl = $('seller-model-status');
  const did = ($('seller-publisher-did')?.value || '').trim();
  const lobbyId = ($('seller-lobby-select')?.value || '').trim();
  const provider = ($('seller-provider')?.value || 'openai').trim().toLowerCase();
  if (!sel) return;

  if (!did || !lobbyId) {
    populateSellerModels(provider, preferredModel);
    return;
  }

  const cacheKey = `${lobbyId}:${provider}`;
  if (!forceRefresh && state.liveModelsCache.has(cacheKey)) {
    populateSellerModels(provider, preferredModel);
    return;
  }

  if (statusEl) {
    statusEl.style.color = 'var(--color-cyan)';
    statusEl.textContent = `Fetching live ${provider} models enabled on your Lobby key…`;
  }
  try {
    const res = await sellerAuthorizedFetch(
      `${LOBBY_ORIGIN}/api/v1/marketplace/seller-lobbies/${encodeURIComponent(lobbyId)}/models?owner=${encodeURIComponent(did)}&provider=${encodeURIComponent(provider)}`,
      {},
      statusEl,
      Boolean(forceRefresh),
    );
    const data = await res.json().catch(() => ({}));
    if (res.ok && data?.ok && Array.isArray(data.models) && data.models.length > 0) {
      const counts = data.counts || {
        total: data.models.length,
        imageGen: data.models.filter((m) => m.imageGen || m.kind === 'image').length,
        thinking: data.models.filter((m) => m.thinking || m.kind === 'thinking').length,
      };
      state.liveModelsCache.set(cacheKey, { models: data.models, counts });
      const preferImage = ($('seller-template')?.value || '') === 'avatar-studio';
      renderGroupedModelOptions(sel, data.models, preferredModel, preferImage);
      if (statusEl) {
        statusEl.style.color = '#86efac';
        statusEl.textContent = `✓ Live from your Lobby ${provider} key: ${counts.total} actual models (${counts.imageGen} Image Gen · ${counts.thinking} Thinking)`;
      }
      return;
    }
    populateSellerModels(provider, preferredModel);
    if (statusEl) {
      statusEl.style.color = '#fde68a';
      statusEl.textContent = data?.keyConfigured === false
        ? `No ${provider} key sealed in this Lobby yet — showing defaults. Click "+ Add / Update AI Key" to load live models.`
        : `Could not fetch live ${provider} models right now — showing defaults.`;
    }
  } catch {
    populateSellerModels(provider, preferredModel);
  }
}

async function loadSpotPrices() {
  try {
    const res = await fetch(`${LOBBY_ORIGIN}/api/v1/marketplace/spot-prices`);
    if (res.ok) {
      const data = await res.json();
      if (data?.pricesUsd && typeof data.pricesUsd === 'object') {
        state.spotPrices = data;
      }
    }
  } catch {}
  updateSellerRailUsdHints();
}

function updateSellerRailUsdHints() {
  const prices = state.spotPrices?.pricesUsd || {};
  const pairs = [
    ['rail-ccd-amount', 'rail-ccd-asset', 'rail-ccd-usd-hint'],
    ['rail-eth-amount', 'rail-eth-asset', 'rail-eth-usd-hint'],
    ['rail-bnb-amount', 'rail-bnb-asset', 'rail-bnb-usd-hint'],
    ['rail-base-amount', 'rail-base-asset', 'rail-base-usd-hint'],
    ['rail-sol-amount', 'rail-sol-asset', 'rail-sol-usd-hint'],
  ];
  for (const [amtId, assetId, hintId] of pairs) {
    const el = $(hintId);
    if (!el) continue;
    const amt = Number($(amtId)?.value || 0);
    const asset = String($(assetId)?.value || '').toUpperCase();
    const unit = Number(prices[asset]);
    if (Number.isFinite(amt) && amt > 0 && Number.isFinite(unit) && unit > 0) {
      const usd = amt * unit;
      const unitStr = unit < 0.05 ? `$${unit.toFixed(5)}` : `$${unit.toFixed(2)}`;
      el.textContent = `≈ ${formatFactualUsd(usd)} USD (live ${asset} spot: ${unitStr})`;
    } else {
      el.textContent = '';
    }
  }
}

function renderSellerSkillsPicker() {
  const wrap = $('seller-skills-picker');
  if (!wrap) return;
  wrap.innerHTML = '';
  for (const skill of BUNDLED_SKILLS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `mkt-skill-chip${state.selectedSkills.has(skill) ? ' selected' : ''}`;
    btn.textContent = state.selectedSkills.has(skill) ? `✓ ${skill}` : `+ ${skill}`;
    btn.addEventListener('click', () => {
      if (state.selectedSkills.has(skill)) state.selectedSkills.delete(skill);
      else state.selectedSkills.add(skill);
      renderSellerSkillsPicker();
    });
    wrap.appendChild(btn);
  }
}

function applySellerTemplate(templateId) {
  const tpl = state.templates.find((t) => t.id === templateId);
  if (!tpl) return;
  if ($('seller-title')) $('seller-title').value = tpl.title;
  if ($('seller-description')) $('seller-description').value = tpl.description;
  if ($('seller-instruction-prompt')) $('seller-instruction-prompt').value = tpl.defaultInstructionPrompt;
  if ($('seller-agent-role') && tpl.defaultAgentRoleId) $('seller-agent-role').value = tpl.defaultAgentRoleId;
  if ($('seller-provider') && tpl.defaultProvider) $('seller-provider').value = tpl.defaultProvider;
  populateSellerModels(tpl.defaultProvider || 'openai', tpl.defaultModelId);
  state.selectedSkills = new Set(Array.isArray(tpl.defaultSkills) ? tpl.defaultSkills : []);
  renderSellerSkillsPicker();
  updateSellerLobbyReadiness();
}

function renderStarterTemplatesGrid() {
  const grid = $('tpl-grid');
  if (!grid) return;
  const list = state.templates.filter((t) => t.id !== 'custom-agent-service');
  grid.innerHTML = '';
  for (const tpl of list) {
    const card = document.createElement('article');
    card.className = 'svc-card';
    card.innerHTML = `
      <div class="svc-card-head">
        <h3>${escapeHtml(tpl.title)}</h3>
        <span class="svc-badge" style="background:rgba(251,191,36,0.12);border-color:rgba(251,191,36,0.4);color:#fde68a;">Preview Template · $0</span>
      </div>
      <div class="svc-meta">${escapeHtml(tpl.description)}</div>
      <div class="svc-meta" style="font-size:11.5px;">
        <strong>Default Agent:</strong> <code>${escapeHtml(tpl.defaultAgentRoleId || 'specialist')}</code> · <strong>Model:</strong> <code>${escapeHtml(tpl.defaultProvider || 'openai')} / ${escapeHtml(tpl.defaultModelId || 'gpt-4o-mini')}</code>
      </div>
      <div class="svc-actions">
        <button type="button" class="mkt-btn secondary sm" data-preview-tpl="${escapeHtml(tpl.id)}">Try Free Demo Preview</button>
        <button type="button" class="mkt-btn sm" data-clone-tpl="${escapeHtml(tpl.id)}">Configure &amp; Sell This →</button>
      </div>
    `;
    grid.appendChild(card);
  }
  grid.querySelectorAll('[data-preview-tpl]').forEach((btn) => {
    btn.addEventListener('click', () => openTemplatePreviewDrawer(btn.getAttribute('data-preview-tpl')));
  });
  grid.querySelectorAll('[data-clone-tpl]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-clone-tpl') || 'avatar-studio';
      if ($('seller-template')) $('seller-template').value = id;
      applySellerTemplate(id);
      switchTab('seller');
    });
  });
}

function openTemplatePreviewDrawer(tplId) {
  const tpl = state.templates.find((t) => t.id === tplId);
  if (!tpl) return;
  state.activeDrawerService = null;
  state.activeDrawerTemplateId = tpl.id;
  const drawer = $('svc-try-drawer');
  if (drawer) drawer.hidden = false;
  if ($('drawer-svc-title')) $('drawer-svc-title').textContent = `${tpl.title} (Free Template Preview — Not Accepting Payments)`;
  const sample = tpl.sampleInput || {};
  if ($('drawer-input-name')) $('drawer-input-name').value = sample.agentName || 'Nordic Shopper';
  if ($('drawer-input-prompt')) $('drawer-input-prompt').value = sample.prompt || sample.topic || sample.targetSummary || '';
  if ($('drawer-style-wrap')) $('drawer-style-wrap').hidden = tpl.category !== 'image-avatars';
  if ($('drawer-rail-select')) $('drawer-rail-select').innerHTML = '<option value="0">Free Preview Only (Publish in Seller Studio to accept x402)</option>';
  if ($('btn-drawer-pay-live')) $('btn-drawer-pay-live').hidden = true;
  if ($('btn-drawer-quote')) $('btn-drawer-quote').hidden = true;
  if ($('btn-drawer-copy-prompt')) $('btn-drawer-copy-prompt').hidden = true;
  if ($('drawer-avatar-wrap')) $('drawer-avatar-wrap').hidden = true;
  if ($('btn-drawer-use-in-launch')) $('btn-drawer-use-in-launch').hidden = true;
  if ($('btn-drawer-download-artifact')) $('btn-drawer-download-artifact').hidden = true;
  if ($('btn-drawer-tx-explorer')) $('btn-drawer-tx-explorer').hidden = true;
  void runDrawerDryRun();
  drawer?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function renderServicesGrid() {
  const grid = $('svc-grid');
  const statusEl = $('svc-status');
  if (!grid) return;
  const q = ($('svc-search-input')?.value || '').trim().toLowerCase();
  const cat = ($('svc-category-select')?.value || 'all').toLowerCase();

  const filtered = state.services.filter((s) => {
    if (cat !== 'all' && String(s.category || '').toLowerCase() !== cat) return false;
    if (state.chainFilter !== 'all') {
      const ok = (s.paymentRails || []).some((r) => {
        const c = String(r.chain || '').toLowerCase();
        if (c === state.chainFilter) return true;
        if (state.chainFilter.startsWith('solana:') && c.startsWith('solana:')) return true;
        return false;
      });
      if (!ok) return false;
    }
    if (q) {
      const hay = `${s.slug} ${s.title} ${s.description} ${s.category} ${s.agentName} ${s.agentRoleId} ${(s.attachedSkills || []).join(' ')} ${(s.paymentRails || []).map((r) => `${r.networkName} ${r.asset} ${r.chain}`).join(' ')}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (statusEl) {
    if (state.services.length === 0) {
      statusEl.textContent = 'No live seller-published x402 services yet — be the first to launch your Concordium & multi-chain AI service in "2. Offer a Service (Seller Studio)", or try a free starter template below.';
    } else if (filtered.length > 0) {
      statusEl.textContent = `Showing ${filtered.length} seller-published x402 AI service(s) — only services marked "✓ Live & Accepting x402" accept real payments.`;
    } else {
      statusEl.textContent = 'No published services match this filter yet.';
    }
  }

  grid.innerHTML = '';
  if (state.services.length === 0) {
    const emptyCard = document.createElement('article');
    emptyCard.className = 'svc-card';
    emptyCard.style.gridColumn = '1 / -1';
    emptyCard.innerHTML = `
      <div class="svc-card-head">
        <h3>No Live x402 AI Services Published Yet</h3>
        <span class="svc-badge">Zero Fake Listings</span>
      </div>
      <div class="svc-meta">
        Agent OS Services only lists real endpoints explicitly configured and published by verified Concordium ID holders with a connected encrypted AI provider key or HTTPS MCP server tool.
      </div>
      <div class="svc-actions">
        <button type="button" class="mkt-btn sm" id="btn-empty-open-seller">Launch the First Concordium x402 Service →</button>
      </div>
    `;
    grid.appendChild(emptyCard);
    emptyCard.querySelector('#btn-empty-open-seller')?.addEventListener('click', () => switchTab('seller'));
    return;
  }
  for (const svc of filtered) {
    const hasCcd = (svc.paymentRails || []).some((r) => String(r.chain || '').startsWith('ccd:'));
    const isLivePaid = Boolean(svc.backendReady);
    const card = document.createElement('article');
    card.className = `svc-card${hasCcd && isLivePaid ? ' concordium-featured' : ''}`;
    const railsHtml = (svc.paymentRails || [])
      .map((r) => {
        const cls = String(r.chain || '').startsWith('ccd:') ? 'svc-badge ccd' : 'svc-badge chain';
        const usd = formatFactualUsd(r.amountUsdEstimate);
        return `<span class="${cls}">${escapeHtml(r.amountDisplay)} ${escapeHtml(r.asset)}${usd ? ` (~${usd})` : ''} · ${escapeHtml(r.networkName)}</span>`;
      })
      .join('');
    const skillsHtml = (svc.attachedSkills || []).length > 0
      ? `<div style="font-size:11px;color:var(--color-text-muted);">Skills: ${(svc.attachedSkills || []).map((sk) => `<code>${escapeHtml(sk)}</code>`).join(' · ')}</div>`
      : '';

    const modeLabel = svc.executionMode === 'mcp-tool'
      ? 'MCP Tool'
      : svc.executionMode === 'hybrid-api-and-mcp'
        ? 'API + MCP'
        : svc.executionMode === 'agent-runtime-cli'
          ? 'CLI Runtime'
          : 'Lobby API';
    const mcpBadge = (svc.executionMode === 'mcp-tool' || svc.executionMode === 'hybrid-api-and-mcp' || (svc.mcpConnectors || []).length > 0)
      ? `<span class="svc-badge">${escapeHtml(modeLabel)}</span>`
      : '';
    const liveBadge = isLivePaid
      ? `<span class="svc-badge ccd">✓ Live &amp; Accepting x402</span>`
      : `<span class="svc-badge" style="background:rgba(251,191,36,0.12);border-color:rgba(251,191,36,0.4);color:#fde68a;">Draft · Preview Only (Connect Lobby Key)</span>`;
    const trustBadge = svc.independentlyReviewed
      ? `<span class="svc-badge ccd">★ Platform Reviewed</span>`
      : svc.publisherVerified
        ? `<span class="svc-badge">Publisher Verified</span>`
        : '';
    const evalInfo = svc.evaluationStatus && typeof svc.evaluationStatus === 'object'
      ? svc.evaluationStatus
      : { status: 'unscanned', label: 'Unscanned', testedScope: [] };
    const evalStyle = evalInfo.status === 'verified_in_window'
      ? 'background:rgba(16,185,129,0.14);border-color:rgba(16,185,129,0.45);color:#a7f3d0;'
      : evalInfo.status === 'self_attested'
        ? 'background:rgba(56,189,248,0.12);border-color:rgba(56,189,248,0.4);color:#bae6fd;'
        : evalInfo.status === 'expired' || evalInfo.status === 'invalidated'
          ? 'background:rgba(251,191,36,0.12);border-color:rgba(251,191,36,0.4);color:#fde68a;'
          : evalInfo.status === 'unavailable'
            ? 'background:rgba(248,113,113,0.12);border-color:rgba(248,113,113,0.45);color:#fecaca;'
            : '';
    const evalTitle = evalInfo.status === 'verified_in_window' || evalInfo.status === 'self_attested' || evalInfo.status === 'expired' || evalInfo.status === 'invalidated'
      ? `Scoped Security Lab evaluation (${evalInfo.label}): scope [${(evalInfo.testedScope || []).join(', ')}], model ${evalInfo.modelId || svc.modelId || 'n/a'} (${evalInfo.modelVersion || 'n/a'}), mode ${evalInfo.targetExecutionMode || 'n/a'}, expires ${evalInfo.expiresAt || 'n/a'}. Separate from identity verification, financial authority, live payment, or independent certification.`
      : `Scoped Security Lab evaluation status: ${evalInfo.label}. Separate from identity verification, financial authority, live payment, or independent certification.`;
    const evalBadge = `<span class="svc-badge" data-eval-status="${escapeHtml(evalInfo.status || 'unscanned')}" title="${escapeHtml(evalTitle)}"${evalStyle ? ` style="${evalStyle}"` : ''}>Eval: ${escapeHtml(evalInfo.label || 'Unscanned')}</span>`;
    const adminBtns = state.isPlatformAdmin
      ? `<button type="button" class="mkt-btn secondary sm" data-admin-quarantine="${escapeHtml(svc.slug)}" style="border-color:rgba(251,191,36,0.5);color:#fde68a;">Admin: Unpublish</button>
         <button type="button" class="mkt-btn secondary sm" data-admin-delete="${escapeHtml(svc.slug)}" style="border-color:rgba(248,113,113,0.55);color:#fca5a5;">Admin: Delete</button>`
      : '';
    card.innerHTML = `
      <div class="svc-card-head">
        <h3>${escapeHtml(svc.title)}</h3>
        <div style="display:flex;gap:4px;flex-wrap:wrap;justify-content:flex-end;">
          ${mcpBadge}
          ${trustBadge}
          ${evalBadge}
          ${liveBadge}
        </div>
      </div>
      <div class="svc-meta">${escapeHtml(svc.description)}</div>
      <div class="svc-meta" style="font-size:11.5px;">
        <strong>Agent:</strong> ${escapeHtml(svc.agentName || svc.agentRoleId)} (<code>${escapeHtml(svc.agentRoleId || 'specialist')}</code>)<br/>
        <strong>Execution:</strong> <code>${escapeHtml(modeLabel)}</code> · <strong>Model:</strong> <code>${escapeHtml(svc.provider || 'openai')} / ${escapeHtml(svc.modelId || 'gpt-4o-mini')}</code> · <strong>DID:</strong> <code>${escapeHtml(String(svc.agentDid || '').slice(0, 44))}</code>
      </div>
      ${skillsHtml}
      <div class="svc-rails">${railsHtml}</div>
      <div class="svc-actions">
        ${isLivePaid ? `<button type="button" class="mkt-btn sm" data-buy-slug="${escapeHtml(svc.slug)}">Buy &amp; Run Live (Wallet) →</button>` : ''}
        <button type="button" class="mkt-btn secondary sm" data-try-slug="${escapeHtml(svc.slug)}">Try Free Preview</button>
        <button type="button" class="mkt-btn secondary sm" data-quote-slug="${escapeHtml(svc.slug)}">Inspect HTTP 402 Quote</button>
        ${adminBtns}
      </div>
    `;
    grid.appendChild(card);
  }

  grid.querySelectorAll('[data-buy-slug]').forEach((btn) => {
    btn.addEventListener('click', () => openServiceDrawer(btn.getAttribute('data-buy-slug'), 'buy'));
  });
  grid.querySelectorAll('[data-try-slug]').forEach((btn) => {
    btn.addEventListener('click', () => openServiceDrawer(btn.getAttribute('data-try-slug'), 'preview'));
  });
  grid.querySelectorAll('[data-quote-slug]').forEach((btn) => {
    btn.addEventListener('click', () => openServiceDrawer(btn.getAttribute('data-quote-slug'), 'quote'));
  });
  grid.querySelectorAll('[data-admin-quarantine]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const slug = btn.getAttribute('data-admin-quarantine');
      if (!slug || !window.confirm(`Unpublish & quarantine "${slug}"? It will be removed from catalog, discovery, quotes, and new invocations while preserving existing buyer receipts.`)) return;
      try {
        const r = await sellerAuthorizedFetch(
          `${LOBBY_ORIGIN}/api/v1/marketplace/services/${encodeURIComponent(slug)}`,
          {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ status: 'quarantined', reason: 'Unpublished by platform admin' }),
          },
          $('svc-status'),
          true,
        );
        const data = await r.json().catch(() => ({}));
        if (!r.ok || !data?.ok) throw new Error(data?.error || `HTTP ${r.status}`);
        if ($('svc-status')) $('svc-status').textContent = `✓ Admin quarantined "${slug}".`;
        await loadMarketplaceCatalog();
      } catch (err) {
        if ($('svc-status')) $('svc-status').textContent = `Admin unpublish failed: ${err instanceof Error ? err.message : String(err)}`;
      }
    });
  });
  grid.querySelectorAll('[data-admin-delete]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const slug = btn.getAttribute('data-admin-delete');
      if (!slug || !window.confirm(`Permanently delete listing "${slug}" from the catalog? (Existing buyer receipts and recovery records are retained.)`)) return;
      try {
        const r = await sellerAuthorizedFetch(
          `${LOBBY_ORIGIN}/api/v1/marketplace/services/${encodeURIComponent(slug)}?reason=${encodeURIComponent('Deleted by platform admin')}`,
          { method: 'DELETE' },
          $('svc-status'),
          true,
        );
        const data = await r.json().catch(() => ({}));
        if (!r.ok || !data?.ok) throw new Error(data?.error || `HTTP ${r.status}`);
        if ($('svc-status')) $('svc-status').textContent = `✓ Admin deleted "${slug}".`;
        await loadMarketplaceCatalog();
      } catch (err) {
        if ($('svc-status')) $('svc-status').textContent = `Admin delete failed: ${err instanceof Error ? err.message : String(err)}`;
      }
    });
  });
}

function updateDrawerPayButtonLabel() {
  const svc = state.activeDrawerService;
  const btn = $('btn-drawer-pay-live');
  if (!btn) return;
  if (!svc || !svc.backendReady || !Array.isArray(svc.paymentRails) || svc.paymentRails.length === 0) {
    btn.hidden = true;
    return;
  }
  const idx = Number($('drawer-rail-select')?.value || NaN);
  const rail = Number.isInteger(idx) ? svc.paymentRails[idx] : undefined;
  if (!rail) {
    btn.hidden = true;
    return;
  }
  btn.hidden = false;
  btn.textContent = `Pay ${rail.amountDisplay} ${rail.asset} & Run Live (${rail.networkName}) →`;
}

function openServiceDrawer(slug, mode) {
  const svc = state.services.find((s) => s.slug === slug);
  if (!svc) return;
  state.activeDrawerService = svc;
  state.activeDrawerTemplateId = null;
  const drawer = $('svc-try-drawer');
  if (drawer) drawer.hidden = false;
  if ($('btn-drawer-quote')) $('btn-drawer-quote').hidden = false;
  if ($('btn-drawer-copy-prompt')) $('btn-drawer-copy-prompt').hidden = false;
  if ($('btn-drawer-download-artifact')) $('btn-drawer-download-artifact').hidden = true;
  if ($('btn-drawer-tx-explorer')) $('btn-drawer-tx-explorer').hidden = true;
  if ($('btn-drawer-use-in-launch')) $('btn-drawer-use-in-launch').hidden = true;
  if ($('drawer-svc-title')) $('drawer-svc-title').textContent = svc.title;
  const sample = svc.sampleInput || {};
  if ($('drawer-input-name')) $('drawer-input-name').value = sample.agentName || svc.agentName || 'My Shopping Agent';
  if ($('drawer-input-prompt')) $('drawer-input-prompt').value = sample.prompt || sample.topic || sample.targetSummary || '';
  if ($('drawer-style-wrap')) $('drawer-style-wrap').hidden = svc.category !== 'image-avatars';
  if ($('drawer-rail-select')) {
    $('drawer-rail-select').innerHTML = (svc.paymentRails || [])
      .map((r, i) => {
        const usdStr = formatFactualUsd(r.amountUsdEstimate);
        return `<option value="${i}">${escapeHtml(r.networkName)} — ${escapeHtml(r.amountDisplay)} ${escapeHtml(r.asset)}${usdStr ? ` (~${usdStr})` : ''}</option>`;
      })
      .join('');
  }
  bindCheckoutDraft(svc.slug, 'drawer', svc.paymentRails || []);
  updateDrawerPayButtonLabel();
  if ($('drawer-avatar-wrap')) $('drawer-avatar-wrap').hidden = true;
  if (mode === 'quote') {
    void runDrawerQuote();
  } else if (mode === 'buy') {
    if ($('drawer-status')) {
      $('drawer-status').textContent = 'Customize your Agent Name & Prompt above, pick a Payment Rail, and click "Pay & Run Live" to send a real on-chain wallet payment and generate your live AI result.';
    }
    if ($('drawer-output-pre')) {
      $('drawer-output-pre').textContent = 'Ready for live paid x402 execution. Enter your instructions above and click the Pay button — your Concordium browser or mobile wallet (WalletConnect) will ask you to approve the exact on-chain transfer, and the server verifies finality on-chain before running the AI agent.';
    }
    $('drawer-input-prompt')?.focus();
  } else {
    const price = svc.paymentRails?.[0];
    $('drawer-status').textContent = 'Free sample · $0 · No wallet or order required.';
    const example = svc.sampleOutput || svc.exampleOutput;
    $('drawer-output-pre').textContent = (example
      ? (typeof example === 'string' ? example : JSON.stringify(example, null, 2))
      : 'Example brief for ' + svc.title + '\n' + JSON.stringify(svc.sampleInput || {}, null, 2)
        + '\nRun Free Preview to see the output for your brief.')
      + (price ? '\nListed price for live work · ' + price.amountDisplay + ' ' + price.asset : '');
  }
  drawer?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

async function runDrawerLivePaid() {
  const svc = state.activeDrawerService;
  const payBtn = $('btn-drawer-pay-live');
  const statusEl = $('drawer-status');
  if (!svc || payBtn?.disabled) return;
  if (!$('drawer-input-prompt')?.value.trim() || !$('drawer-rail-select')?.value) {
    if (statusEl) statusEl.textContent = 'Enter a brief and select a payment rail before review.';
    return;
  }
  if (!svc.backendReady) {
    if (statusEl) statusEl.textContent = 'This service is in Draft / Preview Only mode (no live AI provider key bound).';
    return;
  }
  const idx = Number($('drawer-rail-select')?.value || NaN);
  const rail = Number.isInteger(idx) ? (svc.paymentRails || [])[idx] : undefined;
  if (!rail) {
    if (statusEl) statusEl.textContent = 'Select a valid payment rail before paying.';
    return;
  }

  const input = {
    agentName: $('drawer-input-name')?.value?.trim() || 'My Shopping Agent',
    prompt: $('drawer-input-prompt')?.value?.trim() || 'Futuristic cyan Nordic shield emblem',
    topic: $('drawer-input-prompt')?.value?.trim() || '',
    targetSummary: $('drawer-input-prompt')?.value?.trim() || '',
    style: $('drawer-input-style')?.value || 'nordic',
  };

  if (payBtn) payBtn.disabled = true;
  try {
    // Sync with whichever account is currently active in the user's browser wallet before quoting/signing
    // so switching accounts in Concordium / EVM / Solana Wallet never triggers a stale PAYER_MISMATCH.
    const { session: liveSession } = await syncLiveWalletAccounts();
    const preferredAccountForRail = String(rail.chain || '').startsWith('ccd:')
      ? liveSession?.concordiumAddress || ''
      : String(rail.chain || '').startsWith('eip155:')
        ? liveSession?.evmAddress || ''
        : String(rail.chain || '').startsWith('solana:')
          ? liveSession?.solanaAddress || ''
          : '';
    const outcome = await executeLivePaidX402Service({
      lobbyOrigin: LOBBY_ORIGIN,
      slug: svc.slug,
      selectedChain: rail.chain,
      selectedAsset: rail.asset,
      expectedAmountDisplay: rail.amountDisplay,
      expectedPayTo: rail.payTo,
      preferredAccount: preferredAccountForRail,
      input,
      onStatus: (msg) => {
        if (statusEl) statusEl.textContent = msg;
      },
    });
    const data = outcome.result;
    const isPrivateOut = Boolean(data.output?.isPrivate || data.output?.privateDelivery || data.output?.delivery?.isPrivate);
    const artifactIdOut = data.output?.artifactId || data.output?.privateArtifactId || data.output?.delivery?.artifactId || '';
    const privateTokenOut = data.output?.privateAccessToken || '';
    if (data.output?.artifactUrl && $('drawer-avatar-img') && $('drawer-avatar-wrap')) {
      if (window.__aosDrawerPrivateBlobUrl) {
        try {
          URL.revokeObjectURL(window.__aosDrawerPrivateBlobUrl);
        } catch {}
        window.__aosDrawerPrivateBlobUrl = null;
      }
      if (!window.__aosDrawerBlobUnloadBound) {
        window.__aosDrawerBlobUnloadBound = true;
        window.addEventListener('beforeunload', () => {
          if (window.__aosDrawerPrivateBlobUrl) {
            try {
              URL.revokeObjectURL(window.__aosDrawerPrivateBlobUrl);
            } catch {}
            window.__aosDrawerPrivateBlobUrl = null;
          }
        });
      }
      let resolvedPreviewUrl = data.output.artifactUrl;
      if (isPrivateOut && privateTokenOut) {
        // v5.0.0: Retrieve private deliverable strictly via Authorization: Bearer header -> revocable Blob URL
        const artRes = await fetch(data.output.artifactUrl, {
          redirect: 'error', cache: 'no-store',
          headers: { Authorization: `Bearer ${privateTokenOut}` },
        });
        if (artRes.status === 202) {
          throw new Error('Payment confirmed. Delivery delayed. Use Your orders to recover the result. Do not pay again.');
        }
        if (!artRes.ok) {
          throw new Error(`Private artifact fetch failed (HTTP ${artRes.status})`);
        }
        const artBlob = await artRes.blob();
        await verifiedBytes(new Uint8Array(await artBlob.arrayBuffer()), data.deliveryReceipt?.outputSha256);
        resolvedPreviewUrl = URL.createObjectURL(artBlob);
        window.__aosDrawerPrivateBlobUrl = resolvedPreviewUrl;
      }
      $('drawer-avatar-img').src = resolvedPreviewUrl;
      $('drawer-avatar-wrap').hidden = false;
      const launchLink = $('btn-drawer-use-in-launch');
      if (launchLink) {
        if (isPrivateOut && artifactIdOut && privateTokenOut) {
          // v5.0.0: Never pass private artifact retrieval URLs into query strings or public Agent Cards.
          // Explicit owner opt-in creates a separate public copy before redirecting to /launch/.
          launchLink.href = '#publish-public-copy';
          launchLink.textContent = 'Publish Public Copy & Use on /launch/ Agent Card →';
          launchLink.hidden = false;
          launchLink.onclick = async (ev) => {
            ev.preventDefault();
            if (statusEl) statusEl.textContent = 'Creating separate public copy for your on-chain Agent Card…';
            try {
              const pubRes = await sellerAuthorizedFetch(
                `${LOBBY_ORIGIN}/api/v1/marketplace/artifacts/${encodeURIComponent(artifactIdOut)}/publish-public`,
                {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ token: privateTokenOut }),
                },
                statusEl,
              );
              const pubData = await pubRes.json().catch(() => ({}));
              const pubUrl = pubData?.publicArtifactUrl || pubData?.publicUrl || '';
              if (!pubRes.ok || !pubData?.ok || !pubUrl) {
                throw new Error(pubData?.error || `HTTP ${pubRes.status}`);
              }
              window.location.href = `/launch/?avatar=${encodeURIComponent(pubUrl)}#launch-step-2`;
            } catch (pubErr) {
              if (statusEl) statusEl.textContent = `Could not publish public copy: ${pubErr instanceof Error ? pubErr.message : String(pubErr)}`;
            }
          };
        } else if (!isPrivateOut && !/[?&]token=/i.test(data.output.artifactUrl)) {
          launchLink.onclick = null;
          launchLink.href = `/launch/?avatar=${encodeURIComponent(data.output.artifactUrl)}#launch-step-2`;
          launchLink.textContent = 'Use This Paid AI Avatar in /launch/ Agent ID →';
          launchLink.hidden = false;
        } else {
          launchLink.hidden = true;
        }
      }
      if ($('btn-drawer-download-artifact')) {
        $('btn-drawer-download-artifact').href = resolvedPreviewUrl;
        $('btn-drawer-download-artifact').download = `${svc.slug}-${String(data.output.sha256 || 'avatar').slice(0, 8)}.png`;
        $('btn-drawer-download-artifact').hidden = false;
      }
    }
    if (outcome.explorerUrl && $('btn-drawer-tx-explorer')) {
      $('btn-drawer-tx-explorer').href = outcome.explorerUrl;
      $('btn-drawer-tx-explorer').hidden = false;
    }
    const taskNote = data.deliveryReceipt?.lobbyTaskId ? ` · Lobby Task: ${data.deliveryReceipt.lobbyTaskId}` : '';
    if (statusEl) {
      statusEl.textContent = `✓ Paid & Delivered! Model: ${data.output?.modelUsed || svc.modelId} · Verified On-Chain Tx: ${outcome.paymentProof.txHash.slice(0, 14)}…${taskNote}`;
    }
    if ($('drawer-output-pre')) {
      $('drawer-output-pre').textContent = data.output?.text
        ? `${data.output.text}\n\n--- Verified On-Chain Delivery Receipt ---\n${JSON.stringify(data.deliveryReceipt, null, 2)}`
        : JSON.stringify(
            {
              artifactUrl: data.output?.artifactUrl,
              modelUsed: data.output?.modelUsed,
              liveModelExecuted: data.output?.liveModelExecuted,
              explorerUrl: outcome.explorerUrl,
              deliveryReceipt: data.deliveryReceipt,
            },
            null,
            2,
          );
    }
  } catch (err) {
    if (statusEl) statusEl.textContent = `Live payment / execution stopped: ${err instanceof Error ? err.message : String(err)}`;
  } finally {
    if (payBtn) payBtn.disabled = false;
    updateDrawerPayButtonLabel();
  }
}

async function runDrawerQuote() {
  const svc = state.activeDrawerService;
  if (!svc) return;
  if ($('drawer-status')) $('drawer-status').textContent = `Fetching live HTTP 402 Payment Required quote from /x402/services/${svc.slug}…`;
  try {
    const res = await fetch(`${LOBBY_ORIGIN}/x402/services/${encodeURIComponent(svc.slug)}`);
    const data = await res.json().catch(() => ({}));
    if (state.activeDrawerService !== svc) return;
    if ($('drawer-status')) {
      $('drawer-status').textContent = res.status === 402 && data.disclosureDigest
        ? `Revision ${data.listingRevision} · ${data.lifecycleState} · ${data.accepts.length} payment rail(s) · expires ${data.expiresAt}`
        : `Quote unavailable (HTTP ${res.status})`;
    }
    if ($('drawer-output-pre')) $('drawer-output-pre').textContent = JSON.stringify(data, null, 2);
  } catch (err) {
    if ($('drawer-status')) $('drawer-status').textContent = `Quote request failed: ${err instanceof Error ? err.message : String(err)}`;
  }
}

async function runDrawerDryRun() {
  const svc = state.activeDrawerService;
  const tplId = state.activeDrawerTemplateId;
  if (!svc && !tplId) return;
  const endpoint = svc
    ? `${LOBBY_ORIGIN}/x402/services/${encodeURIComponent(svc.slug)}/invoke?dryRun=1`
    : `${LOBBY_ORIGIN}/x402/templates/${encodeURIComponent(tplId)}/preview`;
  if ($('drawer-status')) $('drawer-status').textContent = `Running free preview on ${endpoint}…`;
  try {
    const input = {
      agentName: $('drawer-input-name')?.value?.trim() || 'My Shopping Agent',
      prompt: $('drawer-input-prompt')?.value?.trim() || 'Futuristic cyan Nordic shield emblem',
      topic: $('drawer-input-prompt')?.value?.trim() || '',
      targetSummary: $('drawer-input-prompt')?.value?.trim() || '',
      style: $('drawer-input-style')?.value || 'nordic',
    };
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dryRun: true, input }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.ok) throw new Error(data?.error || `HTTP ${res.status}`);
    if (data.output?.artifactUrl && $('drawer-avatar-img') && $('drawer-avatar-wrap')) {
      $('drawer-avatar-img').src = data.output.artifactUrl;
      $('drawer-avatar-wrap').hidden = false;
      if ($('btn-drawer-use-in-launch')) {
        $('btn-drawer-use-in-launch').href = `/launch/?avatar=${encodeURIComponent(data.output.artifactUrl)}#launch-step-2`;
        $('btn-drawer-use-in-launch').hidden = false;
      }
    } else {
      if ($('drawer-avatar-wrap')) $('drawer-avatar-wrap').hidden = true;
      if ($('btn-drawer-use-in-launch')) $('btn-drawer-use-in-launch').hidden = true;
    }
    if ($('drawer-status')) {
      $('drawer-status').textContent = `✓ Preview delivered (SHA-256: ${String(data.output?.sha256 || '').slice(0, 16)}…) · Model: ${data.output?.modelUsed || 'preview'}`;
    }
    if ($('drawer-output-pre')) {
      $('drawer-output-pre').textContent = data.output?.text
        ? `${data.output.text}\n\n--- Verifiable Delivery Receipt ---\n${JSON.stringify(data.deliveryReceipt, null, 2)}`
        : JSON.stringify({ artifactUrl: data.output?.artifactUrl, deliveryReceipt: data.deliveryReceipt }, null, 2);
    }
  } catch (err) {
    if ($('drawer-status')) $('drawer-status').textContent = `Preview failed: ${err instanceof Error ? err.message : String(err)}`;
  }
}

function applyCatalogPayload(data, { openDeepLink = true, fromCache = false } = {}) {
  if (!data || typeof data !== 'object') return;
  state.services = Array.isArray(data.services) ? data.services : [];
  state.templates = Array.isArray(data.templates) && data.templates.length > 0 ? data.templates : DEFAULT_STARTER_TEMPLATES.slice();
  if (data?.spotPrices?.pricesUsd) {
    state.spotPrices = data.spotPrices;
    updateSellerRailUsdHints();
  }
  if ($('metric-total-services')) $('metric-total-services').textContent = String(data.stats?.liveReadyServices ?? state.services.filter((s) => s.backendReady).length);
  if ($('metric-ccd-services')) $('metric-ccd-services').textContent = String(data.stats?.concordiumServices ?? 0);
  if ($('metric-chains-count')) $('metric-chains-count').textContent = `${data.stats?.supportedChainsCount ?? 10} Chains`;
  if (!state.editingSlug && !$('seller-description')?.value) {
    applySellerTemplate($('seller-template')?.value || 'avatar-studio');
  }
  renderServicesGrid();
  renderStarterTemplatesGrid();
  if (!fromCache) {
    void renderMyPublishedServices();
    const slugParam = new URLSearchParams(window.location.search).get('slug');
    if (openDeepLink && slugParam && !state.activeDrawerService && state.services.some((s) => s.slug === slugParam)) {
      openServiceDrawer(slugParam, 'buy');
    }
  }
}

async function fetchJsonWithTimeout(url, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function loadMarketplaceCatalog({ preferFastSameOrigin = false } = {}) {
  // 1. If we're on the default hosted site, try the fast same-origin cached mirror first (<10ms!)
  //    so the page paints live services instantly without waiting on a cross-origin socket to Lobby.
  const canUseSameOrigin = preferFastSameOrigin && !CUSTOM_LOBBY_PARAM && typeof window !== 'undefined' && window.location.protocol.startsWith('http');
  let loadedAny = false;
  if (canUseSameOrigin) {
    try {
      const fastData = await fetchJsonWithTimeout('/api/services-catalog.json', 3500);
      if (fastData && Array.isArray(fastData.services)) {
        applyCatalogPayload(fastData, { openDeepLink: true, fromCache: false });
        try { localStorage.setItem(CATALOG_CACHE_KEY, JSON.stringify({ savedAt: Date.now(), data: fastData })); } catch {}
        loadedAny = true;
      }
    } catch {}
  }

  // 2. Always fetch fresh live state asynchronously from the Lobby API (8s timeout — never hangs 2 mins!)
  try {
    const data = await fetchJsonWithTimeout(`${LOBBY_ORIGIN}/api/v1/marketplace/services`, 8000);
    applyCatalogPayload(data, { openDeepLink: !loadedAny, fromCache: false });
    try { localStorage.setItem(CATALOG_CACHE_KEY, JSON.stringify({ savedAt: Date.now(), data })); } catch {}
    loadedAny = true;
  } catch {
    if (!loadedAny) {
      if (state.services.length === 0) {
        if ($('metric-total-services')) $('metric-total-services').textContent = '0';
        if ($('metric-ccd-services')) $('metric-ccd-services').textContent = '0';
        renderServicesGrid();
      }
      const statusEl = $('svc-status');
      if (statusEl) {
        statusEl.textContent = 'Live catalog refresh timed out — showing cached/starter view. ';
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'mkt-btn secondary sm';
        retryBtn.style.marginLeft = '8px';
        retryBtn.textContent = 'Retry Live Sync';
        retryBtn.addEventListener('click', () => {
          statusEl.textContent = 'Refreshing live verified x402 services…';
          void loadMarketplaceCatalog({ preferFastSameOrigin: true });
        });
        statusEl.appendChild(retryBtn);
      }
    }
  }
}

function cancelEditingSellerService() {
  state.editingSlug = '';
  state.editingRevision = null;
  if ($('seller-job-service')) $('seller-job-service').value = '';
  if ($('seller-job-revision')) $('seller-job-revision').value = '';
  state.editingPayTos = '';
  if ($('seller-editing-banner')) $('seller-editing-banner').hidden = true;
  if ($('seller-slug')) $('seller-slug').readOnly = false;
  if ($('btn-publish-service')) $('btn-publish-service').textContent = 'Publish Live x402 Service →';
}

async function startEditingSellerService(svc) {
  if (!svc) return;
  state.editingSlug = svc.slug;
  if ($('seller-job-service')) $('seller-job-service').value = svc.promotedJob?.serviceId || '';
  if ($('seller-job-revision')) $('seller-job-revision').value = svc.promotedJob?.revisionId || '';
  state.editingRevision = Number(svc.revision || 1);
  state.editingPayTos = (Array.isArray(svc.paymentRails) ? svc.paymentRails : [])
    .map((r) => `${r.chain}:${String(r.asset || '').toUpperCase()}:${String(r.payTo || '').trim()}`)
    .sort()
    .join('|');
  if ($('seller-editing-banner')) $('seller-editing-banner').hidden = false;
  if ($('seller-editing-label')) $('seller-editing-label').textContent = `Editing "${svc.title}" (slug: ${svc.slug}) — update model, pricing, prompt, or rails and click Save Changes.`;
  if ($('btn-publish-service')) $('btn-publish-service').textContent = `Save Changes to "${svc.slug}" →`;

  if ($('seller-template') && svc.templateId) $('seller-template').value = svc.templateId;
  if ($('seller-title')) $('seller-title').value = svc.title || '';
  if ($('seller-slug')) {
    $('seller-slug').value = svc.slug || '';
    $('seller-slug').readOnly = true;
  }
  if ($('seller-agent-did')) $('seller-agent-did').value = svc.agentDid || '';
  if ($('seller-agent-role') && svc.agentRoleId) $('seller-agent-role').value = svc.agentRoleId;
  if ($('seller-description')) $('seller-description').value = svc.description || '';
  if ($('seller-instruction-prompt')) $('seller-instruction-prompt').value = svc.instructionPrompt || '';
  if ($('seller-execution-mode') && svc.executionMode) $('seller-execution-mode').value = svc.executionMode;

  const connectors = Array.isArray(svc.mcpConnectors) ? svc.mcpConnectors : [];
  if ($('seller-mcp-urls')) $('seller-mcp-urls').value = connectors.map((c) => c.url).filter(Boolean).join(', ');
  if ($('seller-mcp-tool')) $('seller-mcp-tool').value = connectors[0]?.toolName || '';

  state.selectedSkills = new Set(Array.isArray(svc.attachedSkills) ? svc.attachedSkills : []);
  renderSellerSkillsPicker();

  if ($('seller-provider') && svc.provider) $('seller-provider').value = svc.provider;
  if ($('seller-lobby-select') && svc.lobbyId) {
    $('seller-lobby-select').value = svc.lobbyId;
  }
  updateSellerLobbyReadiness();

  const railMap = [
    ['ccd:mainnet', 'rail-ccd-on', 'rail-ccd-amount', 'rail-ccd-asset', 'rail-ccd-payto'],
    ['eip155:1', 'rail-eth-on', 'rail-eth-amount', 'rail-eth-asset', 'rail-eth-payto'],
    ['eip155:56', 'rail-bnb-on', 'rail-bnb-amount', 'rail-bnb-asset', 'rail-bnb-payto'],
    ['eip155:8453', 'rail-base-on', 'rail-base-amount', 'rail-base-asset', 'rail-base-payto'],
    ['solana:', 'rail-sol-on', 'rail-sol-amount', 'rail-sol-asset', 'rail-sol-payto'],
  ];
  const rails = Array.isArray(svc.paymentRails) ? svc.paymentRails : [];
  for (const [prefix, onId, amtId, assetId, payToId] of railMap) {
    const match = rails.find((r) => String(r.chain || '').toLowerCase().startsWith(prefix));
    if ($(onId)) $(onId).checked = Boolean(match);
    if (match) {
      if ($(amtId)) $(amtId).value = match.amountDisplay || '';
      if ($(assetId)) $(assetId).value = match.asset || '';
      if ($(payToId)) $(payToId).value = match.payTo || '';
    }
  }
  updateSellerRailUsdHints();

  if ($('zkp-sanctions')) $('zkp-sanctions').checked = svc.buyerRequirements?.sanctionsCleared !== false;
  if ($('zkp-adult')) $('zkp-adult').checked = Boolean(svc.buyerRequirements?.minAge && svc.buyerRequirements.minAge >= 18);
  if ($('zkp-eu')) $('zkp-eu').checked = Boolean(svc.buyerRequirements?.euResident);

  await fetchLiveSellerModels(svc.modelId || '', true);
  const sel = $('seller-model');
  const statusEl = $('seller-model-status');
  if (sel && svc.modelId && sel.value !== svc.modelId && statusEl) {
    statusEl.style.color = '#fde68a';
    statusEl.textContent = `⚠ Previous model "${svc.modelId}" is NOT enabled on your Lobby key — auto-selected "${sel.value}" from your live key instead. Review & click Save Changes!`;
  }
  $('seller-editing-banner')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function renderMyPublishedServices(interactive = false) {
  const listEl = $('seller-my-services-list');
  const statsBar = $('seller-stats-summary');
  if (!listEl) return;
  const did = ($('seller-publisher-did')?.value || '').trim();
  if (!did) {
    if (statsBar) statsBar.hidden = true;
    listEl.textContent = 'Connect your Concordium Wallet above to edit your services and view live order statistics.';
    return;
  }
  try {
    const scopeParam = state.isPlatformAdmin ? '&scope=all' : '';
    const res = await sellerAuthorizedFetch(
      `${LOBBY_ORIGIN}/api/v1/marketplace/services/stats?publisherDid=${encodeURIComponent(did)}${scopeParam}`,
      {},
      $('seller-wallet-status'),
      interactive,
    );
    if (res.status === 401) {
      listEl.textContent = 'Click "Connect Concordium Wallet" or "Refresh" to sign in and manage your published services.';
      return;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (typeof data.isPlatformAdmin === 'boolean' && data.isPlatformAdmin !== state.isPlatformAdmin) {
      state.isPlatformAdmin = data.isPlatformAdmin;
      refreshGlobalIdentityBar();
      renderServicesGrid();
    }
    const mine = Array.isArray(data.services) ? data.services : [];
    const summary = data.summary || {};

    if (statsBar) {
      statsBar.hidden = false;
      const totalPaid = Number(summary.totalPaidOrders ?? 0);
      const directOnChain = Number(summary.directOnChainOrders ?? totalPaid);
      const pendingRec = Number(summary.pendingOrRecoveryOrders ?? 0);
      const hostedPay = summary.hostedAllowancePayables;
      const orderBreakdown = [
        `${directOnChain} direct on-chain`,
        pendingRec > 0 ? `${pendingRec} pending/recovery` : null,
        hostedPay === null || hostedPay === undefined
          ? 'hosted: unavailable'
          : `${Number(hostedPay)} hosted payable`,
      ].filter(Boolean).join(' · ');
      if ($('seller-stat-orders')) {
        $('seller-stat-orders').textContent = totalPaid > 0 || pendingRec > 0 || hostedPay > 0
          ? `${totalPaid} (${orderBreakdown})`
          : '0';
      }
      if ($('seller-stat-usd')) $('seller-stat-usd').textContent = summary.totalRevenueUsd > 0 ? formatFactualUsd(summary.totalRevenueUsd) : '$0.00';
      if ($('seller-stat-live')) $('seller-stat-live').textContent = `${summary.liveServices ?? 0} / ${summary.totalServices ?? 0}`;
      const assetPairs = Object.entries(summary.revenueByAsset || {}).map(([a, v]) => `${v} ${a}`);
      if ($('seller-stat-assets')) $('seller-stat-assets').textContent = assetPairs.length > 0 ? assetPairs.join(' · ') : '0 paid yet';
    }

    if (mine.length === 0) {
      listEl.textContent = `No published services found for ${did} yet.`;
      return;
    }

    listEl.innerHTML = mine
      .map((entry) => {
        const s = entry.service || entry;
        const assetSummary = Object.entries(entry.revenueByAsset || {}).map(([a, v]) => `${v} ${a}`).join(' · ') || 'No paid orders yet';
        const usdRev = entry.revenueUsdEstimate > 0 ? ` (~${formatFactualUsd(entry.revenueUsdEstimate)})` : '';
        const receipts = Array.isArray(entry.recentReceipts) ? entry.recentReceipts : [];
        const receiptsHtml = receipts.length > 0
          ? `<details style="margin-top:8px;border-top:1px solid rgba(148,163,184,0.16);padding-top:6px;">
              <summary style="cursor:pointer;font-size:11.5px;color:#a5f3fc;">Recent Verified Paid Orders (${receipts.length})</summary>
              <div style="display:flex;flex-direction:column;gap:5px;margin-top:6px;">
                ${receipts
                  .map((r) => {
                    const txUrl = buildExplorerTxUrl(r.network, r.txHash);
                    const txLink = txUrl
                      ? `<a href="${escapeHtml(txUrl)}" target="_blank" rel="noopener noreferrer" style="color:var(--color-cyan);">Tx ${escapeHtml(String(r.txHash || '').slice(0, 10))}… ↗</a>`
                      : `<code>${escapeHtml(String(r.txHash || '').slice(0, 12))}…</code>`;
                    const artLink = r.artifactUrl
                      ? ` · <a href="${escapeHtml(r.artifactUrl)}" target="_blank" rel="noopener noreferrer" style="color:#86efac;">Artifact ↗</a>`
                      : '';
                    const taskText = r.lobbyTaskId ? ` · Task <code>${escapeHtml(r.lobbyTaskId)}</code>` : '';
                    return `<div style="font-size:11px;padding:6px 8px;border-radius:6px;background:rgba(2,6,18,0.85);border:1px solid rgba(148,163,184,0.15);">
                      <strong>${escapeHtml(r.amountDisplay)} ${escapeHtml(r.asset)}</strong> (${escapeHtml(r.network)}) · Payer <code>${escapeHtml(String(r.payer || '').slice(0, 12))}…</code> · ${txLink}${taskText}${artLink} · ${escapeHtml(new Date(r.deliveredAt).toLocaleString())}
                    </div>`;
                  })
                  .join('')}
              </div>
            </details>`
          : '';
        const isMine = s.publisherDid === did;
        const statusColor = s.status === 'quarantined' ? '#fca5a5' : (s.status === 'active' && s.backendReady ? '#86efac' : '#fde68a');
        const statusLabel = s.status === 'quarantined' ? 'Quarantined (Admin)' : s.status === 'paused' ? 'Paused' : s.backendReady ? 'Live & Accepting x402' : 'Draft · Preview Only';
        const ownerLine = state.isPlatformAdmin && !isMine ? ` · Publisher: <code>${escapeHtml(s.publisherDid)}</code>` : '';
        const quarantineBtn = state.isPlatformAdmin
          ? `<button type="button" class="mkt-btn secondary sm" data-toggle-slug="${escapeHtml(s.slug)}" data-next-status="${s.status === 'quarantined' ? 'active' : 'quarantined'}" style="border-color:rgba(251,191,36,0.5);color:#fde68a;">${s.status === 'quarantined' ? 'Lift Quarantine' : 'Quarantine'}</button>`
          : '';
        return `
        <div style="padding:10px 12px;border-radius:10px;background:rgba(4,9,20,0.85);border:1px solid var(--color-border);margin-bottom:8px;">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
            <div>
              <strong>${escapeHtml(s.title)}</strong> (<code>${escapeHtml(s.slug)}</code> · rev ${Number(s.revision || 1)})
              · <span style="color:${statusColor};">${statusLabel}</span>
              <div style="font-size:11.5px;color:var(--color-text-muted);margin-top:3px;">
                Model: <code>${escapeHtml(s.provider || 'openai')} / ${escapeHtml(s.modelId || 'unset')}</code>
                · Paid Orders: <strong>${Number(entry.paidOrdersCount || 0)}</strong>
                · Revenue: <strong>${escapeHtml(assetSummary)}${escapeHtml(usdRev)}</strong>${ownerLine}
              </div>
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              ${isMine ? `<button type="button" class="mkt-btn sm" data-edit-slug="${escapeHtml(s.slug)}">Edit</button>` : ''}
              ${s.status !== 'quarantined' ? `<button type="button" class="mkt-btn secondary sm" data-toggle-slug="${escapeHtml(s.slug)}" data-next-status="${s.status === 'paused' ? 'active' : 'paused'}">${s.status === 'paused' ? 'Resume' : 'Pause'}</button>` : ''}
              ${quarantineBtn}
              <button type="button" class="mkt-btn secondary sm" data-delete-slug="${escapeHtml(s.slug)}" style="border-color:rgba(248,113,113,0.45);color:#fca5a5;">Delete</button>
            </div>
          </div>
          ${receiptsHtml}
        </div>`;
      })
      .join('');

    listEl.querySelectorAll('[data-edit-slug]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const slug = btn.getAttribute('data-edit-slug');
        const entry = mine.find((x) => (x.service?.slug || x.slug) === slug);
        if (entry) void startEditingSellerService(entry.service || entry);
      });
    });
    listEl.querySelectorAll('[data-toggle-slug]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (btn.disabled) return;
        const slug = btn.getAttribute('data-toggle-slug');
        const nextStatus = btn.getAttribute('data-next-status');
        if (nextStatus === 'quarantined' && !window.confirm(`Quarantine service "${slug}"? New quotes and checkouts will be blocked while previously paid orders remain recoverable by their buyers.`)) return;
        if (nextStatus === 'paused' && !window.confirm(`Pause service "${slug}"? New quotes will be paused while existing paid orders remain accessible.`)) return;
        btn.disabled = true;
        try {
          const r = await sellerAuthorizedFetch(
            `${LOBBY_ORIGIN}/api/v1/marketplace/services/${encodeURIComponent(slug)}`,
            {
              method: 'PATCH',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ publisherDid: did, status: nextStatus }),
            },
            $('seller-publish-status'),
          );
          if (!r.ok) {
            const err = await r.json().catch(() => ({}));
            throw new Error(err?.error || `HTTP ${r.status}`);
          }
          await loadMarketplaceCatalog();
        } catch (err) {
          if ($('seller-publish-status')) $('seller-publish-status').textContent = `Could not update status: ${err instanceof Error ? err.message : String(err)}`;
        } finally {
          btn.disabled = false;
        }
      });
    });
    listEl.querySelectorAll('[data-delete-slug]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (btn.disabled) return;
        const slug = btn.getAttribute('data-delete-slug');
        if (!slug || !window.confirm(`Delete service listing "${slug}"? New quotes will stop immediately; previously paid orders and buyer receipts remain preserved.`)) return;
        btn.disabled = true;
        try {
          const r = await sellerAuthorizedFetch(
            `${LOBBY_ORIGIN}/api/v1/marketplace/services/${encodeURIComponent(slug)}?publisherDid=${encodeURIComponent(did)}`,
            { method: 'DELETE' },
            $('seller-publish-status'),
          );
          if (!r.ok) {
            const err = await r.json().catch(() => ({}));
            throw new Error(err?.error || `HTTP ${r.status}`);
          }
          if (state.editingSlug === slug) cancelEditingSellerService();
          await loadMarketplaceCatalog();
        } catch (err) {
          if ($('seller-publish-status')) $('seller-publish-status').textContent = `Could not delete service: ${err instanceof Error ? err.message : String(err)}`;
        } finally {
          btn.disabled = false;
        }
      });
    });
  } catch (err) {
    listEl.textContent = `Could not load your services: ${err instanceof Error ? err.message : String(err)}`;
  }
}

async function loadSellerLobbies(preferredLobbyId = '', interactive = false) {
  const selectEl = $('seller-lobby-select');
  const readinessEl = $('seller-lobby-readiness');
  const bindBtn = $('btn-open-bind-key');
  if (!selectEl) return;

  const did = ($('seller-publisher-did')?.value || '').trim();
  if (!did) {
    state.sellerLobbies = [];
    selectEl.innerHTML = '<option value="">Connect your Concordium Wallet above to load your Lobbies — or click "+ Create New Lobby"</option>';
    if (bindBtn) bindBtn.disabled = true;
    if (readinessEl) {
      readinessEl.style.color = 'var(--color-text-muted)';
      readinessEl.textContent = 'Connect your Concordium Wallet to list Lobbies you own/access, or create a dedicated Service Lobby in 1 click.';
    }
    return;
  }

  if (readinessEl) {
    readinessEl.style.color = 'var(--color-cyan)';
    readinessEl.textContent = 'Loading Swarm Lobbies accessible by your Concordium Wallet…';
  }
  try {
    const scopeParam = state.isPlatformAdmin && state.adminShowAllLobbies ? '&scope=all' : '';
    const res = await sellerAuthorizedFetch(
      `${LOBBY_ORIGIN}/api/v1/marketplace/seller-lobbies?owner=${encodeURIComponent(did)}${scopeParam}`,
      {},
      readinessEl,
      interactive,
    );
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
      state.sellerLobbies = [];
      selectEl.innerHTML = '<option value="">Sign in with Concordium Wallet ("Refresh Lobbies") to load your Lobbies</option>';
      if (bindBtn) bindBtn.disabled = true;
      updateSellerLobbyReadiness();
      if (readinessEl) {
        readinessEl.style.color = '#fde68a';
        const saved = readGlobalWalletSession();
        readinessEl.textContent = saved.passkeyCredentialId
          ? 'Session sign-in required to load private Swarm Lobbies. Click "Sign In with Passkey" (1-tap) or "Refresh Lobbies" (Concordium Wallet).'
          : 'Wallet signature session required to load your private Swarm Lobbies. Click "Refresh Lobbies" to sign in (or bind a Passkey for 1-tap sign-in).';
      }
      return;
    }
    if (!res.ok || !data?.ok) throw new Error(data?.error || `HTTP ${res.status}`);
    if (typeof data.isPlatformAdmin === 'boolean' && data.isPlatformAdmin !== state.isPlatformAdmin) {
      state.isPlatformAdmin = data.isPlatformAdmin;
      if (state.isPlatformAdmin && !state.adminShowAllLobbies) {
        state.adminShowAllLobbies = true;
        refreshGlobalIdentityBar();
        renderServicesGrid();
        await loadSellerLobbies(preferredLobbyId, false);
        return;
      }
      refreshGlobalIdentityBar();
      renderServicesGrid();
    }
    const lobbies = Array.isArray(data.lobbies) ? data.lobbies : [];
    state.sellerLobbies = lobbies;

    const currentVal = preferredLobbyId || selectEl.value || '';
    selectEl.innerHTML = '';
    if (lobbies.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'No Lobbies found for this wallet yet — click "+ Create New Lobby" above';
      selectEl.appendChild(opt);
    } else {
      const noneOpt = document.createElement('option');
      noneOpt.value = '';
      noneOpt.textContent = '— No Lobby Selected (MCP-only or Draft Preview) —';
      selectEl.appendChild(noneOpt);
      for (const l of lobbies) {
        const opt = document.createElement('option');
        opt.value = l.lobbyId;
        const providersText = Array.isArray(l.configuredProviders) && l.configuredProviders.length > 0
          ? `✓ Keys: ${l.configuredProviders.join(', ')}`
          : 'No AI Key Yet';
        const statusPrefix = l.status === 'quarantined' ? '[QUARANTINED] ' : l.status === 'paused' ? '[PAUSED] ' : '';
        const foreignTag = l.role === 'platform_admin' && l.createdBy
          ? ` · Owner: ${String(l.createdBy).slice(-10)}`
          : '';
        opt.textContent = `${statusPrefix}${l.name} (${l.visibility === 'private' ? 'Private' : 'Public'}${foreignTag}) — ${providersText}`;
        selectEl.appendChild(opt);
      }
      const wantedProvider = ($('seller-provider')?.value || 'openai').toLowerCase();
      const activeLobbies = lobbies.filter((l) => l.status !== 'quarantined');
      const autoPick =
        (currentVal && lobbies.some((l) => l.lobbyId === currentVal) ? currentVal : '') ||
        activeLobbies.find((l) => (l.configuredProviders || []).includes(wantedProvider))?.lobbyId ||
        activeLobbies[0]?.lobbyId ||
        lobbies[0].lobbyId;
      selectEl.value = autoPick;
    }
    updateSellerLobbyReadiness();
    void fetchLiveSellerModels($('seller-model')?.value || '');
  } catch (err) {
    state.sellerLobbies = [];
    selectEl.innerHTML = '<option value="">Could not load Lobbies — click "+ Create New Lobby" or Refresh</option>';
    if (bindBtn) bindBtn.disabled = true;
    updateSellerLobbyReadiness();
    if (readinessEl) {
      readinessEl.style.color = '#fca5a5';
      readinessEl.textContent = `Could not load Lobbies: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
}

function updateSellerLobbyReadiness() {
  const selectEl = $('seller-lobby-select');
  const readinessEl = $('seller-lobby-readiness');
  const bindBtn = $('btn-open-bind-key');
  const allLobbiesBtn = $('btn-admin-all-lobbies');
  const quarantineBtn = $('btn-admin-quarantine-lobby');
  const deleteBtn = $('btn-delete-seller-lobby');
  if (!selectEl || !readinessEl) return;

  const lobbyId = selectEl.value || '';
  const execMode = $('seller-execution-mode')?.value || 'hybrid-api-and-mcp';
  const provider = ($('seller-provider')?.value || 'openai').toLowerCase();
  const lobby = state.sellerLobbies.find((l) => l.lobbyId === lobbyId) || null;
  const isQuarantined = lobby?.status === 'quarantined';
  if (bindBtn) bindBtn.disabled = !lobby || isQuarantined || lobby?.role === 'platform_admin';

  if (allLobbiesBtn) {
    allLobbiesBtn.hidden = !state.isPlatformAdmin;
    allLobbiesBtn.textContent = state.adminShowAllLobbies ? 'Admin: Showing All Lobbies' : 'Admin: Show All Lobbies';
  }
  if (quarantineBtn) {
    quarantineBtn.hidden = !state.isPlatformAdmin;
    quarantineBtn.disabled = !lobby;
    quarantineBtn.textContent = isQuarantined ? 'Admin: Lift Quarantine' : 'Admin: Quarantine Lobby';
  }
  if (deleteBtn) {
    const canDelete = Boolean(lobby && (state.isPlatformAdmin || (lobby.role === 'owner' && !isQuarantined)));
    deleteBtn.hidden = !canDelete;
    deleteBtn.disabled = !canDelete;
    deleteBtn.textContent = state.isPlatformAdmin && (lobby?.role === 'platform_admin' || isQuarantined)
      ? 'Admin: Delete Lobby'
      : 'Delete Lobby';
  }

  const actionsBar = $('seller-lobby-actions-bar');
  const selectedMeta = $('seller-lobby-selected-meta');
  const barQuarantineBtn = $('btn-bar-quarantine-lobby');
  const barDeleteBtn = $('btn-bar-delete-lobby');
  if (actionsBar) {
    const canManageSelected = Boolean(lobby && (state.isPlatformAdmin || (lobby.role === 'owner' && !isQuarantined)));
    actionsBar.hidden = !canManageSelected;
    if (canManageSelected && lobby) {
      const ownerLabel = lobby.createdBy ? ` · Owner: ${String(lobby.createdBy).slice(-14)}` : '';
      const statusLabel = String(lobby.status || 'active').toUpperCase();
      if (selectedMeta) {
        selectedMeta.textContent = `Selected: ${lobby.name} [${statusLabel}] (${lobby.visibility || 'public'}${ownerLabel})`;
      }
      if (barQuarantineBtn) {
        barQuarantineBtn.hidden = !state.isPlatformAdmin;
        barQuarantineBtn.textContent = isQuarantined ? 'Admin: Lift Quarantine' : 'Admin: Quarantine Lobby';
      }
      if (barDeleteBtn) {
        barDeleteBtn.hidden = false;
        barDeleteBtn.textContent = state.isPlatformAdmin ? 'Admin: Delete Lobby' : 'Delete Lobby';
      }
    }
  }
  renderAdminLobbiesPanel();

  if (lobby && isQuarantined) {
    readinessEl.style.color = '#fca5a5';
    readinessEl.textContent = `⚠ Lobby "${lobby.name}" is QUARANTINED (${lobby.quarantineReason || 'Platform Admin action'}) — blocked from live x402 execution and AI key resolution. Use "Admin: Lift Quarantine" or "Admin: Delete Lobby" above.`;
    return;
  }
  if (execMode === 'mcp-tool') {
    readinessEl.style.color = '#86efac';
    readinessEl.textContent = '✓ Direct MCP Server Tool mode selected — no Lobby AI key required (attach a public HTTPS MCP server URL in Step 2).';
    return;
  }
  if (!lobby) {
    readinessEl.style.color = '#fde68a';
    readinessEl.textContent = state.sellerLobbies.length === 0
      ? 'No Service Lobby yet — click "+ Create New Lobby" above to create one & seal your AI key in 1 step.'
      : 'Select a Lobby above (or click "+ Create New Lobby") to bind an encrypted AI key for live paid x402 calls.';
    return;
  }
  const matchingKey = (lobby.providerKeys || []).find((k) => String(k.provider || '').toLowerCase() === provider);
  if (matchingKey) {
    readinessEl.style.color = '#86efac';
    readinessEl.textContent = `✓ Ready for Live x402 Payments — "${lobby.name}" has an encrypted ${provider} key sealed (${matchingKey.keyHint || 'sealed'}).`;
  } else {
    const others = (lobby.configuredProviders || []).length > 0
      ? ` (currently sealed: ${lobby.configuredProviders.join(', ')})`
      : '';
    readinessEl.style.color = '#fde68a';
    readinessEl.textContent = `"${lobby.name}" does not have a "${provider}" key yet${others}. Click "+ Add / Update AI Key" to seal one now.`;
  }
}

function renderAdminLobbiesPanel() {
  const panel = $('admin-lobbies-panel');
  const listEl = $('admin-lobbies-list');
  if (!panel || !listEl) return;
  if (!state.isPlatformAdmin) {
    panel.hidden = true;
    listEl.innerHTML = '';
    return;
  }
  panel.hidden = false;
  if (!Array.isArray(state.sellerLobbies) || state.sellerLobbies.length === 0) {
    listEl.innerHTML = '<div style="font-size:12px;color:var(--color-text-muted);">No lobbies loaded yet. Click "Refresh All Lobbies" above.</div>';
    return;
  }
  const selectedId = $('seller-lobby-select')?.value || '';
  listEl.innerHTML = state.sellerLobbies.map((l) => {
    const isQuarantined = l.status === 'quarantined';
    const statusColor = isQuarantined ? '#fca5a5' : l.status === 'paused' ? '#fde68a' : '#86efac';
    const providers = Array.isArray(l.configuredProviders) && l.configuredProviders.length > 0
      ? `Keys: ${escapeHtml(l.configuredProviders.join(', '))}`
      : 'No AI keys';
    const owner = l.createdBy ? escapeHtml(String(l.createdBy)) : 'unowned';
    const isSelected = l.lobbyId === selectedId;
    return `
      <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;padding:9px 11px;border-radius:8px;background:rgba(5,11,24,0.88);border:1px solid ${isQuarantined ? 'rgba(248,113,113,0.5)' : isSelected ? 'rgba(0,229,212,0.5)' : 'var(--color-border)'};">
        <div style="min-width:220px;flex:1;">
          <div style="font-size:12.5px;font-weight:600;color:var(--color-text);">
            ${escapeHtml(l.name)}
            <span style="margin-left:6px;font-size:11px;font-weight:700;color:${statusColor};">[${escapeHtml(String(l.status || 'active').toUpperCase())}]</span>
            <span style="margin-left:4px;font-size:11px;color:var(--color-text-muted);">(${escapeHtml(l.visibility || 'public')})</span>
          </div>
          <div style="font-size:11px;color:var(--color-text-muted);font-family:'Fira Code',monospace;word-break:break-all;margin-top:2px;">
            ID: ${escapeHtml(l.lobbyId)} · Owner: ${owner} · ${providers}
          </div>
          ${isQuarantined && l.quarantineReason ? `<div style="font-size:11px;color:#fca5a5;margin-top:2px;">Reason: ${escapeHtml(l.quarantineReason)}</div>` : ''}
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:6px;">
          <button type="button" class="mkt-btn secondary sm" data-admin-select-lobby="${escapeHtml(l.lobbyId)}">${isSelected ? 'Selected' : 'Select'}</button>
          <button type="button" class="mkt-btn secondary sm" data-admin-quarantine-lobby="${escapeHtml(l.lobbyId)}" style="border-color:rgba(251,191,36,0.55);color:#fde68a;">${isQuarantined ? 'Lift Quarantine' : 'Quarantine'}</button>
          <button type="button" class="mkt-btn secondary sm" data-admin-delete-lobby="${escapeHtml(l.lobbyId)}" style="border-color:rgba(248,113,113,0.6);color:#fca5a5;">Delete</button>
        </div>
      </div>
    `;
  }).join('');

  listEl.querySelectorAll('[data-admin-select-lobby]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-admin-select-lobby') || '';
      if ($('seller-lobby-select') && id) {
        $('seller-lobby-select').value = id;
        updateSellerLobbyReadiness();
        void fetchLiveSellerModels('', false);
      }
    });
  });
  listEl.querySelectorAll('[data-admin-quarantine-lobby]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-admin-quarantine-lobby') || '';
      if (id) void toggleQuarantineSelectedLobby(id);
    });
  });
  listEl.querySelectorAll('[data-admin-delete-lobby]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-admin-delete-lobby') || '';
      if (id) void deleteSelectedLobby(id);
    });
  });
}

async function toggleQuarantineSelectedLobby(targetLobbyId = '') {
  const selectEl = $('seller-lobby-select');
  const readinessEl = $('seller-lobby-readiness');
  const lobbyId = targetLobbyId || selectEl?.value || '';
  const lobby = state.sellerLobbies.find((l) => l.lobbyId === lobbyId);
  if (!lobby || !state.isPlatformAdmin) return;
  const nextStatus = lobby.status === 'quarantined' ? 'active' : 'quarantined';
  const promptMsg = nextStatus === 'quarantined'
    ? `Quarantine Lobby "${lobby.name}"? This immediately disables all sealed AI keys in this Lobby and blocks new x402 invocations while preserving existing buyer receipts.`
    : `Lift quarantine on Lobby "${lobby.name}" and restore it to active?`;
  if (!window.confirm(promptMsg)) return;
  try {
    const res = await sellerAuthorizedFetch(
      `${LOBBY_ORIGIN}/api/v1/marketplace/seller-lobbies/${encodeURIComponent(lobby.lobbyId)}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          status: nextStatus,
          reason: nextStatus === 'quarantined' ? 'Quarantined by platform admin' : 'Quarantine lifted by platform admin',
        }),
      },
      readinessEl,
      true,
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.ok) throw new Error(data?.error || `HTTP ${res.status}`);
    await loadSellerLobbies(lobby.lobbyId, false);
    if (readinessEl) {
      readinessEl.style.color = nextStatus === 'quarantined' ? '#fde68a' : '#86efac';
      readinessEl.textContent = nextStatus === 'quarantined'
        ? `✓ Lobby "${lobby.name}" quarantined.`
        : `✓ Quarantine lifted on Lobby "${lobby.name}".`;
    }
  } catch (err) {
    if (readinessEl) {
      readinessEl.style.color = '#fca5a5';
      readinessEl.textContent = `Lobby moderation failed: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
}

async function deleteSelectedLobby(targetLobbyId = '') {
  const selectEl = $('seller-lobby-select');
  const readinessEl = $('seller-lobby-readiness');
  const lobbyId = targetLobbyId || selectEl?.value || '';
  const lobby = state.sellerLobbies.find((l) => l.lobbyId === lobbyId);
  if (!lobby) return;
  if (!window.confirm(`Permanently DELETE Lobby "${lobby.name}" (${lobby.lobbyId}) and scrub all sealed AI provider keys, members, and messages? This cannot be undone.`)) {
    return;
  }
  try {
    const res = await sellerAuthorizedFetch(
      `${LOBBY_ORIGIN}/api/v1/marketplace/seller-lobbies/${encodeURIComponent(lobby.lobbyId)}`,
      { method: 'DELETE' },
      readinessEl,
      true,
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.ok) throw new Error(data?.error || `HTTP ${res.status}`);
    await loadSellerLobbies('', false);
    if (readinessEl) {
      readinessEl.style.color = '#86efac';
      readinessEl.textContent = `✓ Lobby "${lobby.name}" permanently deleted.`;
    }
  } catch (err) {
    if (readinessEl) {
      readinessEl.style.color = '#fca5a5';
      readinessEl.textContent = `Delete Lobby failed: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
}

function openCreateLobbyModal() {
  const did = ($('seller-publisher-did')?.value || '').trim();
  const statusEl = $('seller-wallet-status');
  if (!did) {
    if (statusEl) statusEl.textContent = 'Connect your Concordium Wallet first (or click "Fill Demo Seller Identity") before creating a Service Lobby.';
    return;
  }
  const titleVal = ($('seller-title')?.value || '').trim();
  if ($('modal-lobby-name')) $('modal-lobby-name').value = titleVal ? `${titleVal} Lobby` : 'My AI Service Lobby';
  if ($('modal-lobby-provider') && $('seller-provider')) $('modal-lobby-provider').value = $('seller-provider').value || 'openai';
  if ($('modal-lobby-apikey-wrap') && $('modal-lobby-provider')) $('modal-lobby-apikey-wrap').hidden = !$('modal-lobby-provider').value;
  if ($('modal-lobby-apikey')) $('modal-lobby-apikey').value = '';
  if ($('modal-lobby-status')) $('modal-lobby-status').textContent = '';
  if ($('create-lobby-modal')) $('create-lobby-modal').hidden = false;
  $('modal-lobby-name')?.focus();
}

function closeCreateLobbyModal() {
  if ($('modal-lobby-apikey')) $('modal-lobby-apikey').value = '';
  if ($('create-lobby-modal')) $('create-lobby-modal').hidden = true;
}

async function submitCreateLobbyModal() {
  const statusEl = $('modal-lobby-status');
  const did = ($('seller-publisher-did')?.value || '').trim();
  const name = ($('modal-lobby-name')?.value || '').trim();
  const visibility = $('modal-lobby-visibility')?.value || 'private';
  const provider = $('modal-lobby-provider')?.value || '';
  const apiKey = ($('modal-lobby-apikey')?.value || '').trim();

  if (!did) {
    if (statusEl) statusEl.textContent = 'Connect your Concordium Wallet first.';
    return;
  }
  if (name.length < 2) {
    if (statusEl) statusEl.textContent = 'Enter a Lobby name (at least 2 characters).';
    return;
  }
  if (statusEl) statusEl.textContent = apiKey ? 'Creating Lobby & encrypting your AI key via AES-256-GCM…' : 'Creating your private Service Lobby…';
  try {
    const res = await sellerAuthorizedFetch(
      `${LOBBY_ORIGIN}/api/v1/marketplace/seller-lobbies`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ownerDid: did,
          name,
          visibility,
          provider: provider && apiKey ? provider : undefined,
          apiKey: provider && apiKey ? apiKey : undefined,
        }),
      },
      statusEl,
      true,
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.ok) throw new Error(data?.error || `HTTP ${res.status}`);
    if ($('modal-lobby-apikey')) $('modal-lobby-apikey').value = '';
    if (provider && apiKey && $('seller-provider')) {
      $('seller-provider').value = provider;
      populateSellerModels(provider);
    }
    closeCreateLobbyModal();
    await loadSellerLobbies(data.lobby?.lobbyId || '');
    if ($('seller-wallet-status')) {
      $('seller-wallet-status').textContent = `✓ Created Lobby "${data.lobby?.name}"${apiKey ? ` with encrypted ${provider} key sealed` : ''}! Selected and ready below.`;
    }
  } catch (err) {
    if (statusEl) statusEl.textContent = `Could not create Lobby: ${err instanceof Error ? err.message : String(err)}`;
  }
}

function openBindKeyModal() {
  const lobbyId = $('seller-lobby-select')?.value || '';
  const lobby = state.sellerLobbies.find((l) => l.lobbyId === lobbyId);
  if (!lobby) return;
  if ($('bind-key-lobby-label')) $('bind-key-lobby-label').textContent = `${lobby.name} (${lobby.visibility})`;
  if ($('bind-key-provider') && $('seller-provider')) $('bind-key-provider').value = $('seller-provider').value || 'openai';
  if ($('bind-key-apikey')) $('bind-key-apikey').value = '';
  if ($('bind-key-status')) $('bind-key-status').textContent = '';
  if ($('bind-key-modal')) $('bind-key-modal').hidden = false;
  $('bind-key-apikey')?.focus();
}

function closeBindKeyModal() {
  if ($('bind-key-apikey')) $('bind-key-apikey').value = '';
  if ($('bind-key-modal')) $('bind-key-modal').hidden = true;
}

async function submitBindKeyModal() {
  const statusEl = $('bind-key-status');
  const did = ($('seller-publisher-did')?.value || '').trim();
  const lobbyId = $('seller-lobby-select')?.value || '';
  const provider = $('bind-key-provider')?.value || 'openai';
  const apiKey = ($('bind-key-apikey')?.value || '').trim();

  if (!did || !lobbyId) {
    if (statusEl) statusEl.textContent = 'Select a Lobby and connect your Concordium Wallet first.';
    return;
  }
  if (!apiKey) {
    if (statusEl) statusEl.textContent = 'Paste a provider API key to seal into this Lobby.';
    return;
  }
  if (statusEl) statusEl.textContent = `Encrypting ${provider} key into Lobby via AES-256-GCM…`;
  try {
    const res = await sellerAuthorizedFetch(
      `${LOBBY_ORIGIN}/api/v1/marketplace/seller-lobbies/${encodeURIComponent(lobbyId)}/provider-key`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ownerDid: did, provider, apiKey }),
      },
      statusEl,
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.ok) throw new Error(data?.error || `HTTP ${res.status}`);
    if ($('bind-key-apikey')) $('bind-key-apikey').value = '';
    state.liveModelsCache.delete(`${lobbyId}:${provider}`);
    if ($('seller-provider')) {
      $('seller-provider').value = provider;
      populateSellerModels(provider);
    }
    closeBindKeyModal();
    await loadSellerLobbies(lobbyId);
    if (Number(data.promotedServices || 0) > 0) {
      await loadMarketplaceCatalog();
    }
    if ($('seller-wallet-status')) {
      const promo = Number(data.promotedServices || 0) > 0
        ? ` Auto-activated ${data.promotedServices} existing Draft service(s)!`
        : '';
      $('seller-wallet-status').textContent = `✓ Sealed encrypted ${provider} key (${data.keyView?.keyHint || 'sealed'}) into "${data.lobby?.name}".${promo}`;
    }
  } catch (err) {
    if (statusEl) statusEl.textContent = `Could not seal key: ${err instanceof Error ? err.message : String(err)}`;
  }
}

async function connectSellerConcordium() {
  const statusEl = $('seller-wallet-status');
  try {
    const provider = await resolveConcordiumProvider({
      network: 'ccd:mainnet',
      interactive: true,
      onStatus: (msg) => {
        if (statusEl) statusEl.textContent = msg;
      },
    });
    const addr = provider?.account || '';
    if (!addr) throw new Error('Wallet prompt closed');
    if ($('seller-publisher-did')) $('seller-publisher-did').value = `did:ccd:mainnet:${addr}`;
    if ($('rail-ccd-payto')) $('rail-ccd-payto').value = addr;
    if ($('rail-ccd-on')) $('rail-ccd-on').checked = true;
    saveGlobalWalletSession({ concordiumAddress: addr, concordiumDid: `did:ccd:mainnet:${addr}` });
    if ($('btn-seller-connect-ccd')) $('btn-seller-connect-ccd').textContent = `✓ Concordium: ${addr.slice(0, 6)}…${addr.slice(-4)}`;
    refreshGlobalIdentityBar();
    const label = provider.transport === 'walletconnect' ? 'Concordium Mobile Wallet' : 'Concordium Mainnet wallet';
    if (statusEl) statusEl.textContent = `✓ Connected ${label} ${addr.slice(0, 8)}…${addr.slice(-6)} — requesting free wallet session sign-in…`;
    const isAdmin = await refreshAdminSessionRole(true);
    await Promise.all([loadSellerLobbies('', true), renderMyPublishedServices(true)]);
    if (statusEl) {
      const signedIn = Boolean(readSellerSessionToken(addr));
      statusEl.textContent = signedIn
        ? `✓ Signed in with ${label} ${addr.slice(0, 8)}…${addr.slice(-6)}${isAdmin ? ' (★ Platform Admin)' : ''}.`
        : `Connected ${label} ${addr.slice(0, 8)}…${addr.slice(-6)} — click "Refresh Lobbies" to approve the free 1-time wallet session signature.`;
    }
  } catch (err) {
    if (statusEl) statusEl.textContent = `Concordium connect failed: ${err instanceof Error ? err.message : String(err)}`;
  }
}

async function connectSellerEvm() {
  const statusEl = $('seller-wallet-status');
  const eth = window.ethereum;
  if (!eth?.request) {
    if (statusEl) statusEl.textContent = 'No EVM wallet (MetaMask / Rabby / Coinbase) detected in this browser. You can paste your 0x... address directly below.';
    return;
  }
  try {
    const accounts = await eth.request({ method: 'eth_requestAccounts' });
    const addr = accounts?.[0];
    if (!addr) throw new Error('No EVM account selected');
    for (const id of ['rail-eth-payto', 'rail-bnb-payto', 'rail-base-payto']) {
      if ($(id)) $(id).value = addr;
    }
    if ($('rail-eth-on')) $('rail-eth-on').checked = true;
    if ($('rail-bnb-on')) $('rail-bnb-on').checked = true;
    if ($('rail-base-on')) $('rail-base-on').checked = true;
    saveGlobalWalletSession({ evmAddress: addr });
    if ($('btn-seller-connect-evm')) $('btn-seller-connect-evm').textContent = `✓ EVM: ${addr.slice(0, 6)}…${addr.slice(-4)}`;
    refreshGlobalIdentityBar();
    if (statusEl) statusEl.textContent = `✓ Linked EVM receiving wallet ${addr.slice(0, 8)}…${addr.slice(-6)} across Ethereum, BNB Smart Chain & Base.`;
  } catch (err) {
    if (statusEl) statusEl.textContent = `EVM connect failed: ${err instanceof Error ? err.message : String(err)}`;
  }
}

async function connectSellerSolana() {
  const statusEl = $('seller-wallet-status');
  const sol = window.phantom?.solana || window.solana;
  if (!sol?.connect) {
    if (statusEl) statusEl.textContent = 'No Solana browser wallet detected. You can paste your Solana base58 address directly below.';
    return;
  }
  try {
    const res = await sol.connect();
    const addr = res?.publicKey?.toString?.() || '';
    if (!addr) throw new Error('No Solana account selected');
    if ($('rail-sol-payto')) $('rail-sol-payto').value = addr;
    if ($('rail-sol-on')) $('rail-sol-on').checked = true;
    saveGlobalWalletSession({ solanaAddress: addr });
    if ($('btn-seller-connect-sol')) $('btn-seller-connect-sol').textContent = `✓ Solana: ${addr.slice(0, 6)}…${addr.slice(-4)}`;
    refreshGlobalIdentityBar();
    if (statusEl) statusEl.textContent = `✓ Linked Solana receiving wallet ${addr.slice(0, 8)}…${addr.slice(-6)}.`;
  } catch (err) {
    if (statusEl) statusEl.textContent = `Solana connect failed: ${err instanceof Error ? err.message : String(err)}`;
  }
}

async function handlePasskeyAction() {
  const statusEl = $('seller-wallet-status');
  const pillEl = $('global-id-status-pill');
  const setStatus = (msg) => {
    if (statusEl) statusEl.textContent = msg;
    if (pillEl) pillEl.textContent = msg;
  };
  try {
    const saved = readGlobalWalletSession();
    const currentDid = ($('seller-publisher-did')?.value || saved.concordiumDid || '').trim();
    const currentAddr = currentDid.replace(/^did:ccd:(?:mainnet|testnet):/, '').trim() || saved.concordiumAddress || '';
    const hasActiveSession = Boolean(currentAddr && readSellerSessionToken(currentAddr));

    // If we have a saved Passkey (or no active backend session yet), try real server-verified Passkey sign-in first!
    if ((saved.passkeyCredentialId || !currentAddr) && !hasActiveSession) {
      try {
        const unlocked = await unlockGlobalDevicePasskey({
          lobbyOrigin: LOBBY_ORIGIN,
          account: currentAddr,
          onStatus: setStatus,
        });
        if (unlocked.concordiumAddress) {
          if ($('seller-publisher-did')) $('seller-publisher-did').value = unlocked.concordiumDid || `did:ccd:mainnet:${unlocked.concordiumAddress}`;
          if ($('rail-ccd-payto')) $('rail-ccd-payto').value = unlocked.concordiumAddress;
          if ($('rail-ccd-on')) $('rail-ccd-on').checked = true;
          if ($('btn-seller-connect-ccd')) $('btn-seller-connect-ccd').textContent = `✓ Concordium: ${unlocked.concordiumAddress.slice(0, 6)}…${unlocked.concordiumAddress.slice(-4)}`;
        }
        if (unlocked.evmAddress) {
          for (const id of ['rail-eth-payto', 'rail-bnb-payto', 'rail-base-payto']) {
            if ($(id)) $(id).value = unlocked.evmAddress;
          }
          if ($('btn-seller-connect-evm')) $('btn-seller-connect-evm').textContent = `✓ EVM: ${unlocked.evmAddress.slice(0, 6)}…${unlocked.evmAddress.slice(-4)}`;
        }
        if (unlocked.solanaAddress && $('rail-sol-payto')) {
          $('rail-sol-payto').value = unlocked.solanaAddress;
          if ($('btn-seller-connect-sol')) $('btn-seller-connect-sol').textContent = `✓ Solana: ${unlocked.solanaAddress.slice(0, 6)}…${unlocked.solanaAddress.slice(-4)}`;
        }
        state.isPlatformAdmin = Boolean(unlocked.isPlatformAdmin);
        if (state.isPlatformAdmin) state.adminShowAllLobbies = true;
        refreshGlobalIdentityBar();
        renderServicesGrid();
        setStatus(`✓ Signed in with server-verified Device Passkey${state.isPlatformAdmin ? ' (★ Platform Admin)' : ''}!`);
        await Promise.all([loadSellerLobbies('', false), renderMyPublishedServices(false)]);
        return;
      } catch (unlockErr) {
        if (unlockErr?.code !== 'PASSKEY_NOT_REGISTERED') {
          throw unlockErr;
        }
        if (!currentAddr) {
          const msg = 'No server-registered Passkey found yet. Connect your Concordium Wallet once first, then click "Passkey Sign-In / Bind" to register your Passkey.';
          setStatus(msg);
          if (pillEl) pillEl.textContent = msg;
          return;
        }
        setStatus('Upgrading your saved Passkey to server-verified sign-in — approve 1 Concordium Wallet signature once…');
      }
    }

    if (!currentAddr) {
      const msg = 'Connect your Concordium Wallet once first, then click "Passkey Sign-In / Bind" to enable 1-tap Face ID / Windows Hello sign-in.';
      setStatus(msg);
      if (pillEl) pillEl.textContent = msg;
      return;
    }
    await bindGlobalDevicePasskey({
      concordiumAddress: currentAddr,
      concordiumDid: currentDid || `did:ccd:mainnet:${currentAddr}`,
      lobbyOrigin: LOBBY_ORIGIN,
      label: 'Agent OS Global Passkey',
      onStatus: setStatus,
    });
    const isAdmin = await refreshAdminSessionRole(false);
    refreshGlobalIdentityBar();
    setStatus(`✓ Server-verified Device Passkey bound${isAdmin ? ' (★ Platform Admin)' : ''}! Future visits across /launch/, /services/, /marketplace/ & Lobby can now sign in with 1 tap (no wallet signature needed).`);
    await Promise.all([loadSellerLobbies('', false), renderMyPublishedServices(false)]);
  } catch (err) {
    setStatus(`Passkey action cancelled or unavailable: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function publishSellerService() {
  const statusEl = $('seller-publish-status');
  const outEl = $('seller-publish-result');
  const rails = [];
  const addRail = (onId, chain, amountId, assetId, payToId) => {
    if (!$(onId)?.checked) return;
    const payTo = $(payToId)?.value?.trim() || '';
    const amountDisplay = $(amountId)?.value?.trim() || '';
    const asset = ($(assetId)?.value || 'USDC').toUpperCase();
    if (!payTo) return;
    const num = Number(amountDisplay);
    const liveUnit = Number(state.spotPrices?.pricesUsd?.[asset]);
    const usdEst = Number.isFinite(liveUnit) && liveUnit > 0
      ? Number((num * liveUnit).toFixed(num * liveUnit < 0.1 ? 6 : 4))
      : (asset === 'USDC' || asset === 'USDT' ? num : undefined);
    rails.push({ chain, asset, amountDisplay, amountUsdEstimate: usdEst, payTo });
  };

  addRail('rail-ccd-on', 'ccd:mainnet', 'rail-ccd-amount', 'rail-ccd-asset', 'rail-ccd-payto');
  addRail('rail-eth-on', 'eip155:1', 'rail-eth-amount', 'rail-eth-asset', 'rail-eth-payto');
  addRail('rail-bnb-on', 'eip155:56', 'rail-bnb-amount', 'rail-bnb-asset', 'rail-bnb-payto');
  addRail('rail-base-on', 'eip155:8453', 'rail-base-amount', 'rail-base-asset', 'rail-base-payto');
  addRail('rail-sol-on', 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', 'rail-sol-amount', 'rail-sol-asset', 'rail-sol-payto');

  if (rails.some(r => !/^\d+(?:\.\d+)?$/.test(r.amountDisplay) || !Number.isFinite(Number(r.amountDisplay)) || Number(r.amountDisplay) <= 0)) {
    if (statusEl) statusEl.textContent = 'Enter a positive price for each receiving address. No listing was published.';
    return;
  }
  const rawMcpUrls = ($('seller-mcp-urls')?.value || '')
    .split(',')
    .map((u) => u.trim())
    .filter(Boolean);
  const primaryToolName = $('seller-mcp-tool')?.value?.trim() || undefined;
  const mcpConnectors = rawMcpUrls.map((url, idx) => ({
    url,
    toolName: idx === 0 ? primaryToolName : undefined,
  }));

  const isEdit = Boolean(state.editingSlug);
  const nextPayTos = rails
    .map((r) => `${r.chain}:${String(r.asset || '').toUpperCase()}:${String(r.payTo || '').trim()}`)
    .sort()
    .join('|');
  let confirmPayeeChange = false;
  if (isEdit && state.editingPayTos && nextPayTos !== state.editingPayTos) {
    if (!window.confirm('You changed one or more receiving payment addresses (payTo) on this service. Confirm updating payment destinations?')) {
      if (statusEl) statusEl.textContent = 'Save cancelled — payment destination change was not confirmed.';
      return;
    }
    confirmPayeeChange = true;
  }

  const payload = {
    mode: isEdit ? 'edit' : 'create',
    jobServiceId: $('seller-job-service')?.value?.trim() || undefined,
    jobServiceRevisionId: $('seller-job-revision')?.value?.trim() || undefined,
    ...(isEdit ? { expectedRevision: state.editingRevision || 1, confirmPayeeChange } : {}),
    slug: $('seller-slug')?.value?.trim() || undefined,
    title: $('seller-title')?.value?.trim() || 'Custom Specialist Agent Service',
    description: $('seller-description')?.value?.trim() || '',
    templateId: $('seller-template')?.value || 'custom-agent-service',
    publisherDid: $('seller-publisher-did')?.value?.trim() || '',
    agentDid: $('seller-agent-did')?.value?.trim() || undefined,
    agentName: $('seller-title')?.value?.trim() || 'Specialist Service Agent',
    agentRoleId: $('seller-agent-role')?.value || 'solutions-architect',
    attachedSkills: [...state.selectedSkills],
    instructionPrompt: $('seller-instruction-prompt')?.value?.trim() || '',
    lobbyId: $('seller-lobby-select')?.value?.trim() || undefined,
    provider: $('seller-provider')?.value || 'openai',
    modelId: $('seller-model')?.value || 'gpt-4o-mini',
    executionMode: $('seller-execution-mode')?.value || 'hybrid-api-and-mcp',
    mcpConnectors,
    paymentRails: rails,
    buyerRequirements: {
      sanctionsCleared: Boolean($('zkp-sanctions')?.checked),
      minAge: $('zkp-adult')?.checked ? 18 : undefined,
      euResident: Boolean($('zkp-eu')?.checked),
    },
  };

  if (statusEl) statusEl.textContent = state.editingSlug ? `Saving changes to "${state.editingSlug}"…` : 'Publishing live x402 service to Agent OS Services…';
  try {
    const res = await sellerAuthorizedFetch(
      `${LOBBY_ORIGIN}/api/v1/marketplace/services`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      },
      statusEl,
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.ok) throw new Error(data?.error || `HTTP ${res.status}`);
    if (statusEl) statusEl.textContent = data.notice ? `✓ ${data.notice}` : `✓ Published! Live HTTP 402 quote: ${data.service.quoteUrl}`;
    if (outEl) {
      outEl.hidden = false;
      outEl.textContent = JSON.stringify(
        {
          quoteUrl: data.service.quoteUrl,
          invokeUrl: data.service.invokeUrl,
          claudeOrChatGptTestPrompt: `Use discover_x402_services to find "${data.service.title}" and inspect its quote at ${data.service.quoteUrl}`,
          service: data.service,
        },
        null,
        2,
      );
    }
    cancelEditingSellerService();
    await loadMarketplaceCatalog();
  } catch (err) {
    if (statusEl) statusEl.textContent = `Publish failed: ${err instanceof Error ? err.message : String(err)}`;
  }
}

function initServicesPage() {
  initMobileNavToggle();
  document.querySelectorAll('[data-mkt-tab]').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.getAttribute('data-mkt-tab')));
  });
  document.querySelectorAll('[data-chain-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.chainFilter = btn.getAttribute('data-chain-filter') || 'all';
      document.querySelectorAll('[data-chain-filter]').forEach((b) => b.classList.toggle('active', b === btn));
      renderServicesGrid();
    });
  });

  $('svc-search-input')?.addEventListener('input', renderServicesGrid);
  $('svc-category-select')?.addEventListener('change', renderServicesGrid);
  $('btn-close-try-drawer')?.addEventListener('click', () => {
    if ($('svc-try-drawer')) $('svc-try-drawer').hidden = true;
  });
  $('btn-drawer-pay-live')?.addEventListener('click', () => { void runDrawerLivePaid(); });
  $('drawer-rail-select')?.addEventListener('change', updateDrawerPayButtonLabel);
  $('btn-drawer-dryrun')?.addEventListener('click', () => { void runDrawerDryRun(); });
  $('btn-drawer-quote')?.addEventListener('click', () => { void runDrawerQuote(); });
  $('btn-drawer-copy-prompt')?.addEventListener('click', async () => {
    const svc = state.activeDrawerService;
    if (!svc) return;
    const prompt = `Inspect the x402 quote for "${svc.title}" at ${LOBBY_ORIGIN}/x402/services/${svc.slug} and evaluate checkout against my spend budget.`;
    try { await navigator.clipboard.writeText(prompt); } catch {}
    if ($('drawer-status')) $('drawer-status').textContent = '✓ Copied Claude / ChatGPT prompt to clipboard!';
  });

  $('seller-template')?.addEventListener('change', (e) => {
    applySellerTemplate(e.target.value);
    void fetchLiveSellerModels();
  });
  $('seller-provider')?.addEventListener('change', (e) => {
    populateSellerModels(e.target.value);
    updateSellerLobbyReadiness();
    void fetchLiveSellerModels('', false);
  });
  $('btn-refresh-seller-models')?.addEventListener('click', () => {
    void fetchLiveSellerModels($('seller-model')?.value || '', true);
  });
  $('seller-execution-mode')?.addEventListener('change', () => updateSellerLobbyReadiness());
  $('seller-lobby-select')?.addEventListener('change', () => {
    updateSellerLobbyReadiness();
    void fetchLiveSellerModels('', false);
  });
  for (const id of ['rail-ccd-amount', 'rail-ccd-asset', 'rail-eth-amount', 'rail-eth-asset', 'rail-bnb-amount', 'rail-bnb-asset', 'rail-base-amount', 'rail-base-asset', 'rail-sol-amount', 'rail-sol-asset']) {
    $(id)?.addEventListener('input', updateSellerRailUsdHints);
    $(id)?.addEventListener('change', updateSellerRailUsdHints);
  }
  $('btn-refresh-seller-lobbies')?.addEventListener('click', () => { void loadSellerLobbies('', true); });
  $('btn-admin-all-lobbies')?.addEventListener('click', () => {
    state.adminShowAllLobbies = !state.adminShowAllLobbies;
    void loadSellerLobbies('', true);
  });
  $('btn-admin-quarantine-lobby')?.addEventListener('click', () => { void toggleQuarantineSelectedLobby(); });
  $('btn-delete-seller-lobby')?.addEventListener('click', () => { void deleteSelectedLobby(); });
  $('btn-bar-quarantine-lobby')?.addEventListener('click', () => { void toggleQuarantineSelectedLobby(); });
  $('btn-bar-delete-lobby')?.addEventListener('click', () => { void deleteSelectedLobby(); });
  $('btn-admin-refresh-all-lobbies')?.addEventListener('click', () => {
    state.adminShowAllLobbies = true;
    void loadSellerLobbies('', true);
  });
  $('btn-open-create-lobby')?.addEventListener('click', openCreateLobbyModal);
  $('btn-close-create-lobby')?.addEventListener('click', closeCreateLobbyModal);
  $('btn-cancel-create-lobby')?.addEventListener('click', closeCreateLobbyModal);
  $('btn-submit-create-lobby')?.addEventListener('click', () => { void submitCreateLobbyModal(); });
  $('modal-lobby-provider')?.addEventListener('change', (e) => {
    if ($('modal-lobby-apikey-wrap')) $('modal-lobby-apikey-wrap').hidden = !e.target.value;
  });
  $('create-lobby-modal')?.addEventListener('click', (e) => {
    if (e.target === $('create-lobby-modal')) closeCreateLobbyModal();
  });
  $('btn-open-bind-key')?.addEventListener('click', openBindKeyModal);
  $('btn-close-bind-key')?.addEventListener('click', closeBindKeyModal);
  $('btn-cancel-bind-key')?.addEventListener('click', closeBindKeyModal);
  $('btn-submit-bind-key')?.addEventListener('click', () => { void submitBindKeyModal(); });
  $('bind-key-modal')?.addEventListener('click', (e) => {
    if (e.target === $('bind-key-modal')) closeBindKeyModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if ($('create-lobby-modal') && !$('create-lobby-modal').hidden) closeCreateLobbyModal();
      if ($('bind-key-modal') && !$('bind-key-modal').hidden) closeBindKeyModal();
    }
  });
  $('btn-global-connect-ccd')?.addEventListener('click', () => { void connectSellerConcordium(); });
  $('btn-global-passkey')?.addEventListener('click', () => { void handlePasskeyAction(); });
  $('btn-seller-connect-ccd')?.addEventListener('click', () => { void connectSellerConcordium(); });
  $('btn-seller-connect-evm')?.addEventListener('click', () => { void connectSellerEvm(); });
  $('btn-seller-connect-sol')?.addEventListener('click', () => { void connectSellerSolana(); });
  $('btn-seller-passkey')?.addEventListener('click', () => { void handlePasskeyAction(); });
  $('btn-cancel-edit-service')?.addEventListener('click', cancelEditingSellerService);
  $('btn-seller-demo')?.addEventListener('click', () => {
    if ($('seller-wallet-status')) {
      $('seller-wallet-status').textContent = 'Publishing requires a verified Concordium Wallet signature. Click "Connect Concordium Wallet" above to sign in with your own wallet.';
    }
    $('btn-seller-connect-ccd')?.focus();
  });
  $('btn-publish-service')?.addEventListener('click', async event => {
    const button = event.currentTarget;
    if (button.disabled) return;
    button.disabled = true;
    try { await publishSellerService(); } finally { button.disabled = false; }
  });
  $('btn-jump-seller-studio')?.addEventListener('click', () => switchTab('seller'));
  $('btn-refresh-my-services')?.addEventListener('click', () => { void renderMyPublishedServices(true); });
  $('seller-publisher-did')?.addEventListener('change', () => {
    refreshGlobalIdentityBar();
    void loadSellerLobbies();
    void renderMyPublishedServices();
  });

  // Instant 0ms first paint: render Seller defaults, Starter Templates, saved Global Wallet Bar,
  // and any cached x402 services synchronously BEFORE any network or wallet extension call!
  populateSellerModels('openai', 'gpt-image-2');
  applySellerTemplate($('seller-template')?.value || 'avatar-studio');
  renderSellerSkillsPicker();
  renderStarterTemplatesGrid();
  refreshGlobalIdentityBar();

  if (!CUSTOM_LOBBY_PARAM) {
    try {
      const rawCache = localStorage.getItem(CATALOG_CACHE_KEY);
      if (rawCache) {
        const parsed = JSON.parse(rawCache);
        if (parsed?.data && Array.isArray(parsed.data.services) && Date.now() - Number(parsed.savedAt || 0) < 30 * 60 * 1000) {
          applyCatalogPayload(parsed.data, { openDeepLink: false, fromCache: true });
        }
      }
    } catch {}
  }

  if (location.hash === '#creator-draft') {
    try {
      const draft = JSON.parse(sessionStorage.getItem(CREATOR_HANDOFF));
      if (draft && validateCreatorServiceDraft(draft).ok) {
        switchTab('seller');
        $('seller-template').value = 'custom-agent-service';
        applySellerTemplate('custom-agent-service');
        $('seller-title').value = draft.title;
        $('seller-agent-did').value = draft.agentId;
        $('seller-description').value = [draft.deliverable, draft.terms,
          draft.permissions && 'Allowed actions: ' + draft.permissions].filter(Boolean).join(' · ');
        $('seller-instruction-prompt').value = 'Buyer inputs: ' + draft.inputs + '\nDeliver: ' + $('seller-description').value;
        const amount = draft.priceDisplay.match(/^(\d+(?:\.\d{1,6})?)\s*CCD$/i);
        $('rail-ccd-amount').value = amount?.[1] || '';
        $('seller-publish-status').textContent = 'Draft only. Verify agent control, select your model and confirm all prices before publishing.';
        $('seller-title').focus();
      }
    } catch { $('seller-publish-status').textContent = 'Draft unavailable. Reopen Creator Studio.'; }
  }

  // Kick off async catalog refresh (fast same-origin mirror first, then live Lobby refresh in background)
  void loadMarketplaceCatalog({ preferFastSameOrigin: true });

  // React immediately when the user switches active accounts in Concordium / EVM / Solana Wallet
  subscribeLiveWalletChanges((ev) => {
    const session = ev?.session || readGlobalWalletSession();
    if (ev?.family === 'concordium' || ev?.family === 'storage') {
      const prevAddr = String(ev?.previousAddress || '');
      const nextAddr = String(session.concordiumAddress || '');
      const didInput = $('seller-publisher-did');
      if (didInput) {
        const curVal = didInput.value.trim();
        if (!curVal || (prevAddr && curVal.endsWith(prevAddr))) {
          didInput.value = nextAddr ? (session.concordiumDid || `did:ccd:mainnet:${nextAddr}`) : '';
        }
      }
      const ccdPayto = $('rail-ccd-payto');
      if (ccdPayto && (!ccdPayto.value.trim() || (prevAddr && ccdPayto.value.trim() === prevAddr))) {
        ccdPayto.value = nextAddr;
      }
      if ($('btn-seller-connect-ccd')) {
        $('btn-seller-connect-ccd').textContent = nextAddr
          ? `✓ Concordium: ${nextAddr.slice(0, 6)}…${nextAddr.slice(-4)}`
          : 'Connect Concordium';
      }
      if ($('seller-wallet-status')) {
        $('seller-wallet-status').textContent = nextAddr
          ? `↻ Active Concordium account switched to ${nextAddr.slice(0, 8)}…${nextAddr.slice(-6)}.`
          : 'Concordium wallet disconnected. Connect an account to publish or manage services.';
      }
      refreshGlobalIdentityBar();
      void refreshAdminSessionRole(false);
      if (nextAddr) {
        void Promise.all([loadSellerLobbies('', false), renderMyPublishedServices(false)]);
      }
      return;
    }
    if (ev?.family === 'evm') {
      const nextEvm = String(session.evmAddress || '');
      const prevEvm = String(ev?.previousAddress || '');
      for (const id of ['rail-eth-payto', 'rail-bnb-payto', 'rail-base-payto']) {
        const el = $(id);
        if (el && (!el.value.trim() || (prevEvm && el.value.trim().toLowerCase() === prevEvm.toLowerCase()))) {
          el.value = nextEvm;
        }
      }
      if ($('btn-seller-connect-evm')) {
        $('btn-seller-connect-evm').textContent = nextEvm ? `✓ EVM: ${nextEvm.slice(0, 6)}…${nextEvm.slice(-4)}` : 'Connect EVM';
      }
      refreshGlobalIdentityBar();
      return;
    }
    if (ev?.family === 'solana') {
      const nextSol = String(session.solanaAddress || '');
      const prevSol = String(ev?.previousAddress || '');
      const solEl = $('rail-sol-payto');
      if (solEl && (!solEl.value.trim() || (prevSol && solEl.value.trim() === prevSol))) {
        solEl.value = nextSol;
      }
      if ($('btn-seller-connect-sol')) {
        $('btn-seller-connect-sol').textContent = nextSol ? `✓ Solana: ${nextSol.slice(0, 5)}…${nextSol.slice(-4)}` : 'Connect Solana';
      }
      refreshGlobalIdentityBar();
    }
  });

  // Silently auto-reconnect already-authorized Concordium / EVM / Solana wallets in parallel (1.5s cap)
  void silentReconnectWallets().then(async (session) => {
    if (session.concordiumAddress) {
      if ($('seller-publisher-did') && !$('seller-publisher-did').value) {
        $('seller-publisher-did').value = session.concordiumDid || `did:ccd:mainnet:${session.concordiumAddress}`;
      }
      if ($('rail-ccd-payto') && !$('rail-ccd-payto').value) $('rail-ccd-payto').value = session.concordiumAddress;
      if ($('btn-seller-connect-ccd')) $('btn-seller-connect-ccd').textContent = `✓ Concordium: ${session.concordiumAddress.slice(0, 6)}…${session.concordiumAddress.slice(-4)}`;
    }
    if (session.evmAddress) {
      for (const id of ['rail-eth-payto', 'rail-bnb-payto', 'rail-base-payto']) {
        if ($(id) && !$(id).value) $(id).value = session.evmAddress;
      }
      if ($('btn-seller-connect-evm')) $('btn-seller-connect-evm').textContent = `✓ EVM: ${session.evmAddress.slice(0, 6)}…${session.evmAddress.slice(-4)}`;
    }
    if (session.solanaAddress) {
      if ($('rail-sol-payto') && !$('rail-sol-payto').value) $('rail-sol-payto').value = session.solanaAddress;
      if ($('btn-seller-connect-sol')) $('btn-seller-connect-sol').textContent = `✓ Solana: ${session.solanaAddress.slice(0, 6)}…${session.solanaAddress.slice(-4)}`;
    }
    refreshGlobalIdentityBar();
    if (session.concordiumAddress) {
      if ($('seller-wallet-status')) {
        $('seller-wallet-status').textContent = `✓ Auto-connected Concordium wallet ${session.concordiumAddress.slice(0, 8)}…${session.concordiumAddress.slice(-6)} (shared session).`;
      }
      await refreshAdminSessionRole(false);
      await Promise.all([loadSellerLobbies('', false), renderMyPublishedServices(false)]);
    }
  });

  const tabParam = new URLSearchParams(window.location.search).get('tab');
  if (window.location.hash === '#offer' || window.location.hash === '#seller' || tabParam === 'seller') {
    switchTab('seller');
  }

  void initSelectedMarketplacePackBanner({
    lobbyOrigin: LOBBY_ORIGIN,
    destinationLabel: 'Seller Studio',
    onApplyPack: (pack) => {
      switchTab('seller');
      if ($('seller-title') && !$('seller-title').value.trim()) $('seller-title').value = pack.title;
      if ($('seller-description') && !$('seller-description').value.trim()) $('seller-description').value = pack.description;
      if ($('seller-instruction-prompt')) {
        const prefix = `Reference verified Marketplace pack: ${pack.title} (${pack.slug} v${pack.version}). ${pack.description}`.trim();
        if (!$('seller-instruction-prompt').value.includes(pack.slug)) {
          $('seller-instruction-prompt').value = $('seller-instruction-prompt').value.trim()
            ? `${$('seller-instruction-prompt').value.trim()}\n\n${prefix}`
            : prefix;
        }
      }
    },
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initServicesPage);
} else {
  initServicesPage();
}
