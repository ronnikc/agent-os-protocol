// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Agent OS Marketplace Frontend (`/marketplace/app.js` — Phase 35 / AO-35D).
 * Zero CDN dependencies, zero secret storage, works seamlessly against both local dev
 * and hosted `https://lobby.agent-os-protocol.com`.
 */

const LOBBY_ORIGIN = (() => {
  if (typeof window === 'undefined') return 'https://lobby.agent-os-protocol.com';
  const param = new URLSearchParams(window.location.search).get('lobby');
  if (param && /^https?:\/\//.test(param)) return param.replace(/\/$/, '');
  return 'https://lobby.agent-os-protocol.com';
})();

const PROVIDER_MODELS = {
  openai: [
    { id: 'gpt-image-1', label: 'gpt-image-1 (Recommended · AI Avatars & Images)' },
    { id: 'dall-e-3', label: 'dall-e-3 (AI Images)' },
    { id: 'gpt-4o-mini', label: 'gpt-4o-mini (Fast Text & Research)' },
    { id: 'gpt-4o', label: 'gpt-4o' },
    { id: 'gpt-4.1', label: 'gpt-4.1' },
    { id: 'gpt-5', label: 'gpt-5' },
  ],
  gemini: [
    { id: 'imagen-3.0-generate-002', label: 'imagen-3.0-generate-002 (AI Avatars & Images)' },
    { id: 'gemini-2.5-flash-image', label: 'gemini-2.5-flash-image (Nano Banana · Fast Images)' },
    { id: 'gemini-2.5-pro', label: 'gemini-2.5-pro (Deep Research & Reasoning)' },
    { id: 'gemini-2.5-flash', label: 'gemini-2.5-flash (Fast)' },
  ],
  anthropic: [
    { id: 'claude-sonnet-4-5', label: 'claude-sonnet-4-5 (Recommended · Code & Audits)' },
    { id: 'claude-opus-4-1', label: 'claude-opus-4-1 (Flagship Reasoning)' },
    { id: 'claude-3-5-haiku-latest', label: 'claude-3-5-haiku-latest (Fast)' },
  ],
  ollama: [
    { id: 'llama3.2', label: 'llama3.2 (Local Zero-Cost)' },
    { id: 'qwen2.5-coder:14b', label: 'qwen2.5-coder:14b (Local Code/CBOM)' },
    { id: 'mistral', label: 'mistral (Local)' },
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

const FEATURED_SIGNED_PACKAGES = [
  {
    title: 'Concordium x402 Commerce & Buyer Proof Pack',
    kind: 'skill-pack',
    version: '4.6.0',
    safetyScore: 100,
    publisherDid: 'did:ccd:mainnet:agent-os-official',
    description: 'Receipt-gated x402 CCD/PLT payments, EU Reg 2024/886 Payee VoP, Solana fizzl-limits v2 Merkle caps, and WalletConnect CAIP-397.',
  },
  {
    title: 'PQC CBOM & Autonomous SOC Blue-Team Pack',
    kind: 'skill-pack',
    version: '4.6.0',
    safetyScore: 100,
    publisherDid: 'did:ccd:mainnet:agent-os-official',
    description: 'Offline CycloneDX 1.6 CBOM quantum-risk scanning, MSV-gated SOC triage, IOC defanging, and Sigma/Elastic Detection-as-Code.',
  },
  {
    title: 'Research & Writing Starter Pack',
    kind: 'skill-pack',
    version: '4.6.0',
    safetyScore: 100,
    publisherDid: 'did:ccd:mainnet:agent-os-official',
    description: 'Structured web research, plain-language briefs, documentation sync, and citation-verified summaries for Boss & Research agents.',
  },
  {
    title: 'Full-Stack TDD & Security Verification Pack',
    kind: 'skill-pack',
    version: '4.6.0',
    safetyScore: 100,
    publisherDid: 'did:ccd:mainnet:agent-os-official',
    description: 'Systematic debugging, TDD verification, WCAG 2.1 AA accessibility checks, and verifiable DecisionReceipt approval gates.',
  },
];

const FALLBACK_SERVICES = [
  {
    slug: 'agent-avatar-studio',
    title: 'Agent OS Avatar Studio (Concordium + Multi-Chain x402)',
    description: 'Generates custom AI Agent ID avatars (1024x1024 PNG / crisp SVG badge) ready for Concordium CIS-8004 Agent Cards, Swarm Lobbies, and /launch/ profiles.',
    category: 'image-avatars',
    templateId: 'avatar-studio',
    agentDid: 'did:ccd:mainnet:agent:agent-avatar-studio-4dcywkkv7j',
    agentName: 'Avatar Forge Specialist',
    agentRoleId: 'game-ui-and-2d-asset-designer',
    attachedSkills: ['personal-agent-launcher-and-5-tool-commerce', 'design-tokens-and-visual-polish'],
    provider: 'openai',
    modelId: 'gpt-image-1',
    verified: true,
    paymentRails: [
      { chain: 'ccd:mainnet', networkName: 'Concordium Mainnet', asset: 'CCD', amountDisplay: '5', amountUsdEstimate: 0.05, payTo: '4DCywKkv7jegSt2oJoYuhwm7nJHJYN4zh4vzRdfcFKHSpFxq3H' },
      { chain: 'eip155:8453', networkName: 'Base', asset: 'USDC', amountDisplay: '0.05', amountUsdEstimate: 0.05, payTo: '0xa099fc4b7fa5f01ab3977be3d518dafef13de19c' },
      { chain: 'eip155:1', networkName: 'Ethereum Mainnet', asset: 'USDC', amountDisplay: '0.05', amountUsdEstimate: 0.05, payTo: '0xa099fc4b7fa5f01ab3977be3d518dafef13de19c' },
      { chain: 'eip155:56', networkName: 'BNB Smart Chain', asset: 'USDC', amountDisplay: '0.05', amountUsdEstimate: 0.05, payTo: '0xa099fc4b7fa5f01ab3977be3d518dafef13de19c' },
    ],
    sampleInput: {
      agentName: 'Nordic Shopper',
      prompt: 'Futuristic cyan and cobalt Nordic shield crest with subtle geometric runes',
      style: 'nordic',
    },
  },
];

const state = {
  services: [],
  templates: [],
  chainFilter: 'all',
  activeDrawerService: null,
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

function switchTab(tabId) {
  document.querySelectorAll('[data-mkt-tab]').forEach((btn) => {
    const active = btn.getAttribute('data-mkt-tab') === tabId;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  for (const id of ['services', 'seller', 'bounties', 'packages']) {
    const pane = $(`mkt-pane-${id}`);
    if (pane) pane.hidden = id !== tabId;
  }
}

function populateSellerModels(provider, preferredModel) {
  const sel = $('seller-model');
  if (!sel) return;
  const list = PROVIDER_MODELS[provider] || PROVIDER_MODELS.openai;
  sel.innerHTML = list.map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.label)}</option>`).join('');
  if (preferredModel && list.some((m) => m.id === preferredModel)) {
    sel.value = preferredModel;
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
  if (!tpl) {
    if (templateId === 'avatar-studio') {
      if ($('seller-title')) $('seller-title').value = 'AI Agent Avatar Studio';
      if ($('seller-description')) $('seller-description').value = FALLBACK_SERVICES[0].description;
      if ($('seller-instruction-prompt')) $('seller-instruction-prompt').value = 'Generate a crisp, high-contrast square 1024x1024 emblem/avatar portrait for an autonomous AI agent identity card.';
      if ($('seller-provider')) $('seller-provider').value = 'openai';
      populateSellerModels('openai', 'gpt-image-1');
    }
    return;
  }
  if ($('seller-title')) $('seller-title').value = tpl.title;
  if ($('seller-description')) $('seller-description').value = tpl.description;
  if ($('seller-instruction-prompt')) $('seller-instruction-prompt').value = tpl.defaultInstructionPrompt;
  if ($('seller-agent-role') && tpl.defaultAgentRoleId) $('seller-agent-role').value = tpl.defaultAgentRoleId;
  if ($('seller-provider') && tpl.defaultProvider) $('seller-provider').value = tpl.defaultProvider;
  populateSellerModels(tpl.defaultProvider || 'openai', tpl.defaultModelId);
  state.selectedSkills = new Set(Array.isArray(tpl.defaultSkills) ? tpl.defaultSkills : []);
  renderSellerSkillsPicker();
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
    statusEl.textContent = filtered.length > 0
      ? `Showing ${filtered.length} verified x402 AI service(s) — click "Try Free Preview" or "Inspect HTTP 402 Quote" on any service.`
      : 'No x402 services match this filter yet. Be the first to launch one in "2. Offer a Service (Seller Studio)"!';
  }

  grid.innerHTML = '';
  for (const svc of filtered) {
    const hasCcd = (svc.paymentRails || []).some((r) => String(r.chain || '').startsWith('ccd:'));
    const card = document.createElement('article');
    card.className = `svc-card${hasCcd ? ' concordium-featured' : ''}`;
    const railsHtml = (svc.paymentRails || [])
      .map((r) => {
        const cls = String(r.chain || '').startsWith('ccd:') ? 'svc-badge ccd' : 'svc-badge chain';
        return `<span class="${cls}">${escapeHtml(r.amountDisplay)} ${escapeHtml(r.asset)} · ${escapeHtml(r.networkName)}</span>`;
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
    card.innerHTML = `
      <div class="svc-card-head">
        <h3>${escapeHtml(svc.title)}</h3>
        <div style="display:flex;gap:4px;flex-wrap:wrap;justify-content:flex-end;">
          ${mcpBadge}
          <span class="svc-badge${hasCcd ? ' ccd' : ''}">${svc.verified ? '✓ Verified Agent ID' : 'x402 Service'}</span>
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
        <button type="button" class="mkt-btn sm" data-try-slug="${escapeHtml(svc.slug)}">Try Live Preview (Free)</button>
        <button type="button" class="mkt-btn secondary sm" data-quote-slug="${escapeHtml(svc.slug)}">Inspect HTTP 402 Quote</button>
      </div>
    `;
    grid.appendChild(card);
  }

  grid.querySelectorAll('[data-try-slug]').forEach((btn) => {
    btn.addEventListener('click', () => openServiceDrawer(btn.getAttribute('data-try-slug'), 'preview'));
  });
  grid.querySelectorAll('[data-quote-slug]').forEach((btn) => {
    btn.addEventListener('click', () => openServiceDrawer(btn.getAttribute('data-quote-slug'), 'quote'));
  });
}

function openServiceDrawer(slug, mode) {
  const svc = state.services.find((s) => s.slug === slug);
  if (!svc) return;
  state.activeDrawerService = svc;
  const drawer = $('svc-try-drawer');
  if (drawer) drawer.hidden = false;
  if ($('drawer-svc-title')) $('drawer-svc-title').textContent = svc.title;
  const sample = svc.sampleInput || {};
  if ($('drawer-input-name')) $('drawer-input-name').value = sample.agentName || svc.agentName || 'My Shopping Agent';
  if ($('drawer-input-prompt')) $('drawer-input-prompt').value = sample.prompt || sample.topic || sample.targetSummary || '';
  if ($('drawer-style-wrap')) $('drawer-style-wrap').hidden = svc.category !== 'image-avatars';
  if ($('drawer-rail-select')) {
    $('drawer-rail-select').innerHTML = (svc.paymentRails || [])
      .map((r, i) => `<option value="${i}">${escapeHtml(r.networkName)} — ${escapeHtml(r.amountDisplay)} ${escapeHtml(r.asset)} (~$${Number(r.amountUsdEstimate || 0).toFixed(2)})</option>`)
      .join('');
  }
  if ($('drawer-avatar-wrap')) $('drawer-avatar-wrap').hidden = true;
  if (mode === 'quote') void runDrawerQuote();
  else void runDrawerDryRun();
  drawer?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

async function runDrawerQuote() {
  const svc = state.activeDrawerService;
  if (!svc) return;
  if ($('drawer-status')) $('drawer-status').textContent = `Fetching live HTTP 402 Payment Required quote from /x402/services/${svc.slug}…`;
  try {
    const res = await fetch(`${LOBBY_ORIGIN}/x402/services/${encodeURIComponent(svc.slug)}`);
    const data = await res.json().catch(() => ({}));
    if ($('drawer-status')) {
      $('drawer-status').textContent = `HTTP ${res.status} (${res.status === 402 ? 'Standard x402 Payment Required' : 'OK'}) · ${Array.isArray(data.accepts) ? data.accepts.length : 0} payment rail(s) ready.`;
    }
    if ($('drawer-output-pre')) $('drawer-output-pre').textContent = JSON.stringify(data, null, 2);
  } catch (err) {
    if ($('drawer-status')) $('drawer-status').textContent = `Quote request failed: ${err instanceof Error ? err.message : String(err)}`;
  }
}

async function runDrawerDryRun() {
  const svc = state.activeDrawerService;
  if (!svc) return;
  if ($('drawer-status')) $('drawer-status').textContent = `Invoking free dry-run preview on /x402/services/${svc.slug}/invoke?dryRun=1…`;
  try {
    const input = {
      agentName: $('drawer-input-name')?.value?.trim() || 'My Shopping Agent',
      prompt: $('drawer-input-prompt')?.value?.trim() || 'Futuristic cyan Nordic shield emblem',
      topic: $('drawer-input-prompt')?.value?.trim() || '',
      targetSummary: $('drawer-input-prompt')?.value?.trim() || '',
      style: $('drawer-input-style')?.value || 'nordic',
    };
    const res = await fetch(`${LOBBY_ORIGIN}/x402/services/${encodeURIComponent(svc.slug)}/invoke?dryRun=1`, {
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

async function loadMarketplaceCatalog() {
  try {
    const res = await fetch(`${LOBBY_ORIGIN}/api/v1/marketplace/services`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    state.services = Array.isArray(data.services) && data.services.length > 0 ? data.services : FALLBACK_SERVICES.slice();
    state.templates = Array.isArray(data.templates) ? data.templates : [];
    if ($('metric-total-services')) $('metric-total-services').textContent = String(data.stats?.totalActiveServices ?? state.services.length);
    if ($('metric-ccd-services')) $('metric-ccd-services').textContent = String(data.stats?.concordiumServices ?? state.services.length);
    if ($('metric-chains-count')) $('metric-chains-count').textContent = `${data.stats?.supportedChainsCount ?? 8} Chains`;
  } catch {
    state.services = FALLBACK_SERVICES.slice();
    if ($('metric-total-services')) $('metric-total-services').textContent = String(state.services.length);
    if ($('metric-ccd-services')) $('metric-ccd-services').textContent = String(state.services.length);
  }
  applySellerTemplate($('seller-template')?.value || 'avatar-studio');
  renderServicesGrid();
}

async function loadSignedPackages(query = '') {
  const grid = $('pkg-grid');
  if (!grid) return;
  let items = FEATURED_SIGNED_PACKAGES.slice();
  try {
    const url = query
      ? `${LOBBY_ORIGIN}/api/v1/marketplace/search?q=${encodeURIComponent(query)}`
      : `${LOBBY_ORIGIN}/api/v1/marketplace/search`;
    const res = await fetch(url);
    if (res.ok) {
      const data = await res.json();
      const remote = data?.results || data?.packages || [];
      if (Array.isArray(remote) && remote.length > 0) {
        items = remote.map((r) => ({
          title: r.manifest?.title || r.slug,
          kind: r.manifest?.kind || 'package',
          version: r.manifest?.version || '4.6.0',
          safetyScore: r.safetyScore ?? r.manifest?.safetyScore ?? 100,
          publisherDid: r.publisherDid || r.manifest?.publisherDid || 'did:ccd:mainnet:agent-os-official',
          description: r.manifest?.description || '',
        }));
      }
    }
  } catch {}
  if (query) {
    const q = query.toLowerCase();
    items = items.filter((p) => `${p.title} ${p.description} ${p.kind}`.toLowerCase().includes(q));
  }
  grid.innerHTML = items
    .map(
      (p) => `
      <article class="svc-card">
        <div class="svc-card-head">
          <h3>${escapeHtml(p.title)}</h3>
          <span class="svc-badge ccd">Safety ${Number(p.safetyScore)}/100</span>
        </div>
        <div class="svc-meta">${escapeHtml(p.description)}</div>
        <div class="svc-meta" style="font-size:11.5px;">
          Publisher: <code>${escapeHtml(p.publisherDid)}</code> · <code>${escapeHtml(p.kind)}</code> · v${escapeHtml(p.version)}
        </div>
      </article>`,
    )
    .join('');
}

async function connectSellerConcordium() {
  const statusEl = $('seller-wallet-status');
  const ccd = window.concordium;
  if (!ccd) {
    if (statusEl) statusEl.textContent = 'Concordium Browser Wallet extension not detected. Install it or click "Fill Demo Seller Identity" to test.';
    return;
  }
  try {
    const raw = typeof ccd.connect === 'function' ? await ccd.connect() : (await ccd.requestAccounts?.())?.[0];
    const addr = typeof raw === 'string' ? raw : raw?.address || '';
    if (!addr) throw new Error('Wallet prompt closed');
    if ($('seller-publisher-did')) $('seller-publisher-did').value = `did:ccd:mainnet:${addr}`;
    if ($('rail-ccd-payto')) $('rail-ccd-payto').value = addr;
    if ($('rail-ccd-on')) $('rail-ccd-on').checked = true;
    if (statusEl) statusEl.textContent = `✓ Connected Concordium Mainnet seller wallet ${addr.slice(0, 8)}…${addr.slice(-6)}.`;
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
    if (statusEl) statusEl.textContent = `✓ Linked Solana receiving wallet ${addr.slice(0, 8)}…${addr.slice(-6)}.`;
  } catch (err) {
    if (statusEl) statusEl.textContent = `Solana connect failed: ${err instanceof Error ? err.message : String(err)}`;
  }
}

async function publishSellerService() {
  const statusEl = $('seller-publish-status');
  const outEl = $('seller-publish-result');
  const rails = [];
  const addRail = (onId, chain, amountId, assetId, payToId, usdFactor = 1) => {
    if (!$(onId)?.checked) return;
    const payTo = $(payToId)?.value?.trim() || '';
    const amountDisplay = $(amountId)?.value?.trim() || '0.05';
    const asset = $(assetId)?.value || 'USDC';
    if (!payTo) return;
    const num = Number(amountDisplay) || 0.05;
    const usdEst = asset === 'CCD' ? Number((num * 0.01).toFixed(4)) : num * usdFactor;
    rails.push({ chain, asset, amountDisplay, amountUsdEstimate: usdEst, payTo });
  };

  addRail('rail-ccd-on', 'ccd:mainnet', 'rail-ccd-amount', 'rail-ccd-asset', 'rail-ccd-payto');
  addRail('rail-eth-on', 'eip155:1', 'rail-eth-amount', 'rail-eth-asset', 'rail-eth-payto');
  addRail('rail-bnb-on', 'eip155:56', 'rail-bnb-amount', 'rail-bnb-asset', 'rail-bnb-payto');
  addRail('rail-base-on', 'eip155:8453', 'rail-base-amount', 'rail-base-asset', 'rail-base-payto');
  addRail('rail-sol-on', 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', 'rail-sol-amount', 'rail-sol-asset', 'rail-sol-payto');

  const rawMcpUrls = ($('seller-mcp-urls')?.value || '')
    .split(',')
    .map((u) => u.trim())
    .filter(Boolean);
  const primaryToolName = $('seller-mcp-tool')?.value?.trim() || undefined;
  const mcpConnectors = rawMcpUrls.map((url, idx) => ({
    url,
    toolName: idx === 0 ? primaryToolName : undefined,
  }));

  const payload = {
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
    lobbyId: $('seller-lobby-id')?.value?.trim() || undefined,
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

  if (statusEl) statusEl.textContent = 'Publishing live x402 service to Agent OS Marketplace…';
  try {
    const res = await fetch(`${LOBBY_ORIGIN}/api/v1/marketplace/services`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.ok) throw new Error(data?.error || `HTTP ${res.status}`);
    if (statusEl) statusEl.textContent = `✓ Published! Live HTTP 402 quote: ${data.service.quoteUrl}`;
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
    await loadMarketplaceCatalog();
  } catch (err) {
    if (statusEl) statusEl.textContent = `Publish failed: ${err instanceof Error ? err.message : String(err)}`;
  }
}

function initMarketplace() {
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
  $('btn-drawer-dryrun')?.addEventListener('click', () => { void runDrawerDryRun(); });
  $('btn-drawer-quote')?.addEventListener('click', () => { void runDrawerQuote(); });
  $('btn-drawer-copy-prompt')?.addEventListener('click', async () => {
    const svc = state.activeDrawerService;
    if (!svc) return;
    const prompt = `Inspect the x402 quote for "${svc.title}" at ${LOBBY_ORIGIN}/x402/services/${svc.slug} and evaluate checkout against my spend budget.`;
    try { await navigator.clipboard.writeText(prompt); } catch {}
    if ($('drawer-status')) $('drawer-status').textContent = '✓ Copied Claude / ChatGPT prompt to clipboard!';
  });

  $('seller-template')?.addEventListener('change', (e) => applySellerTemplate(e.target.value));
  $('seller-provider')?.addEventListener('change', (e) => populateSellerModels(e.target.value));
  $('btn-seller-connect-ccd')?.addEventListener('click', () => { void connectSellerConcordium(); });
  $('btn-seller-connect-evm')?.addEventListener('click', () => { void connectSellerEvm(); });
  $('btn-seller-connect-sol')?.addEventListener('click', () => { void connectSellerSolana(); });
  $('btn-seller-demo')?.addEventListener('click', () => {
    if ($('seller-publisher-did')) $('seller-publisher-did').value = 'did:ccd:mainnet:4DCywKkv7jegSt2oJoYuhwm7nJHJYN4zh4vzRdfcFKHSpFxq3H';
    if ($('rail-ccd-payto')) $('rail-ccd-payto').value = '4DCywKkv7jegSt2oJoYuhwm7nJHJYN4zh4vzRdfcFKHSpFxq3H';
    if ($('rail-eth-payto')) $('rail-eth-payto').value = '0xa099fc4b7fa5f01ab3977be3d518dafef13de19c';
    if ($('rail-bnb-payto')) $('rail-bnb-payto').value = '0xa099fc4b7fa5f01ab3977be3d518dafef13de19c';
    if ($('rail-base-payto')) $('rail-base-payto').value = '0xa099fc4b7fa5f01ab3977be3d518dafef13de19c';
    if ($('rail-eth-on')) $('rail-eth-on').checked = true;
    if ($('rail-bnb-on')) $('rail-bnb-on').checked = true;
    if ($('rail-base-on')) $('rail-base-on').checked = true;
    if ($('seller-wallet-status')) $('seller-wallet-status').textContent = '✓ Loaded demo Concordium + ETH + BNB + Base seller wallets.';
  });
  $('btn-publish-service')?.addEventListener('click', () => { void publishSellerService(); });
  $('btn-pkg-search')?.addEventListener('click', () => { void loadSignedPackages($('pkg-search-input')?.value?.trim() || ''); });

  populateSellerModels('openai', 'gpt-image-1');
  renderSellerSkillsPicker();
  void loadMarketplaceCatalog();
  void loadSignedPackages();

  if (window.location.hash === '#offer' || window.location.hash === '#seller') switchTab('seller');
  else if (window.location.hash === '#bounties') switchTab('bounties');
  else if (window.location.hash === '#packages') switchTab('packages');
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initMarketplace);
} else {
  initMarketplace();
}
