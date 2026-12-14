// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import {
  buildLauncherBlueprint,
  generatePersonalAgentRunnerSource,
  sanitizeAgentSlug,
} from './runner-template.js';

const $ = (id) => document.getElementById(id);

const launcherState = {
  ownerDid: '',
  ownerAddress: '',
  agentDid: '',
  network: 'mainnet',
  wallets: [],
  spentTodayUsd: 0,
  pendingApproval: null,
  ephemeralKeyPair: null,
};

const CAP_PRESETS = {
  safe: { maxTx: 0, maxDay: 0, autoMax: 0, label: 'Safe ($0 Read-Only)' },
  standard: { maxTx: 5, maxDay: 25, autoMax: 2, label: 'Standard ($5/tx · $25/day)' },
  power: { maxTx: 25, maxDay: 100, autoMax: 10, label: 'Power ($25/tx · $100/day)' },
};

const MODEL_DEFAULTS = {
  openai: 'gpt-4o-mini',
  anthropic: 'claude-3-7-sonnet-latest',
  gemini: 'gemini-2.5-flash',
  ollama: 'llama3.2',
};

function logLine(text) {
  const out = $('launch-output');
  if (!out) return;
  const stamp = new Date().toISOString().slice(11, 19);
  out.textContent = `[${stamp}] ${text}\n${out.textContent === 'Connect your Concordium Wallet (or click "Try Demo Identity") above, then test the full Search → Checkout → Governed Pay flow or download your standalone zero-npm runner.' ? '' : out.textContent}`;
}

async function sha256Hex(str) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function signWebCryptoReceipt(payload) {
  if (!launcherState.ephemeralKeyPair) {
    launcherState.ephemeralKeyPair = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify'],
    );
  }
  const canonical = JSON.stringify(payload);
  const termsDigest = await sha256Hex(canonical);
  const sigBuf = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    launcherState.ephemeralKeyPair.privateKey,
    new TextEncoder().encode(`agent-os-decision-receipt-v1:${termsDigest}`),
  );
  const sigHex = Array.from(new Uint8Array(sigBuf), (b) => b.toString(16).padStart(2, '0')).join('');
  return { payload, termsDigest, signatureHex: sigHex };
}

function setStep1Feedback(msg, isError = false) {
  const el = $('ccd-connect-feedback');
  if (!el) return;
  el.textContent = msg;
  el.style.color = isError ? '#fca5a5' : 'var(--color-cyan)';
}

function normalizeConcordiumAddress(raw) {
  if (!raw) return '';
  if (typeof raw === 'string') return raw.trim();
  if (typeof raw === 'object') {
    const candidate = raw.address || raw.accountAddress || raw.account || (typeof raw.toString === 'function' ? raw.toString() : '');
    return typeof candidate === 'string' && candidate !== '[object Object]' ? candidate.trim() : '';
  }
  return '';
}

function updateAgentDid() {
  const slug = sanitizeAgentSlug($('agent-slug')?.value || $('agent-name')?.value);
  if ($('agent-slug')) $('agent-slug').value = slug;
  const provider = $('model-provider')?.value || 'openai';
  const envPrefix = provider === 'anthropic'
    ? 'ANTHROPIC_API_KEY=sk-ant-... '
    : provider === 'gemini'
      ? 'GEMINI_API_KEY=AIza... '
      : provider === 'ollama'
        ? ''
        : 'OPENAI_API_KEY=sk-... ';
  if ($('runner-cli-hint')) $('runner-cli-hint').textContent = `${envPrefix}node ${slug}-runner.mjs`;
  const suffix = launcherState.ownerAddress ? launcherState.ownerAddress.slice(0, 10).toLowerCase() : 'preview';
  launcherState.agentDid = `did:ccd:${launcherState.network}:agent:${slug}-${suffix}`;
}

function renderWallets() {
  updateAgentDid();
  const list = $('connected-wallets-list');
  const pill = $('pill-step-1');
  if (!list) return;
  list.textContent = '';

  if (launcherState.wallets.length === 0) {
    if (pill) { pill.textContent = 'Not Connected'; pill.classList.remove('ok'); }
    return;
  }

  if (pill) {
    pill.textContent = `${launcherState.wallets.length} Wallet(s) Linked · ${launcherState.agentDid.slice(0, 34)}…`;
    pill.classList.add('ok');
  }

  for (const w of launcherState.wallets) {
    const row = document.createElement('div');
    row.className = 'wallet-chip';

    const left = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = `${w.family.toUpperCase()} · ${w.label}`;
    const addr = document.createElement('div');
    const code = document.createElement('code');
    code.textContent = `${w.chain} · ${w.address}${w.proofSigned ? ' ✓ Signed Binding' : ''}`;
    addr.appendChild(code);
    left.appendChild(title);
    left.appendChild(addr);

    row.appendChild(left);
    if (!w.primary) {
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'launch-btn secondary';
      rm.textContent = 'Remove';
      rm.addEventListener('click', () => {
        launcherState.wallets = launcherState.wallets.filter((x) => x !== w);
        renderWallets();
      });
      row.appendChild(rm);
    }
    list.appendChild(row);
  }
}

function readConfigFromForm() {
  updateAgentDid();
  const sellersRaw = $('allowed-sellers')?.value?.trim() || '';
  const mcpRaw = $('mcp-servers')?.value?.trim() || '';
  return {
    agentName: $('agent-name')?.value?.trim() || 'Personal Agent',
    agentSlug: $('agent-slug')?.value?.trim() || 'my-personal-agent',
    agentDid: launcherState.agentDid,
    template: $('agent-template')?.value || 'research-shopping',
    instructions: $('agent-instructions')?.value?.trim() || '',
    ownerDid: launcherState.ownerDid || 'did:ccd:mainnet:demo-owner',
    ownerAddress: launcherState.ownerAddress || '4FmiTW2L4RvCsSVTjFAavYvrgnPLGNj43eiwPYmbhNqtAcMbWW',
    network: launcherState.network,
    wallets: launcherState.wallets,
    maxPerPaymentUsd: Number($('cap-per-tx')?.value ?? 5),
    maxPerDayUsd: Number($('cap-per-day')?.value ?? 25),
    autoApproveMaxUsd: Number($('cap-auto-max')?.value ?? 2),
    allowedSellers: sellersRaw ? sellersRaw.split(',').map((s) => s.trim()).filter(Boolean) : [],
    approvalWebhookUrl: $('approval-webhook')?.value?.trim() || '',
    modelProvider: $('model-provider')?.value || 'openai',
    modelId: $('model-id')?.value?.trim() || 'gpt-4o-mini',
    searchProvider: $('search-provider')?.value || 'duckduckgo',
    enableWebSearch: Boolean($('tool-web-search')?.checked),
    enableStorefront: Boolean($('tool-storefront')?.checked),
    enableBrowserCheckout: Boolean($('tool-browser-checkout')?.checked),
    enableGovernedPay: Boolean($('tool-governed-pay')?.checked),
    mcpServers: mcpRaw ? mcpRaw.split(',').map((s) => s.trim()).filter(Boolean) : [],
  };
}

function downloadTextFile(filename, text, mime = 'text/javascript;charset=utf-8') {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function simulateCommerceFlow(amountUsd, merchant) {
  const cfg = readConfigFromForm();
  if (launcherState.wallets.length === 0) {
    $('btn-demo-wallet')?.click();
  }
  logLine(`1) web_search("best verified offer at ${merchant}") -> matched product listing ($${amountUsd.toFixed(2)})`);
  logLine(`2) inspect_storefront("https://${merchant}/checkout") -> HTTP 402 x402 + WalletConnect CAIP-397 accepted`);

  if (cfg.maxPerPaymentUsd <= 0) {
    logLine(`3) governed_pay($${amountUsd.toFixed(2)}) -> REFUSED [READ_ONLY_AGENT]: agent has $0 spending cap.`);
    return;
  }
  if (amountUsd > cfg.maxPerPaymentUsd) {
    logLine(`3) governed_pay($${amountUsd.toFixed(2)}) -> REFUSED [OVER_PAYMENT_LIMIT]: exceeds $${cfg.maxPerPaymentUsd} per-order cap.`);
    return;
  }
  if (launcherState.spentTodayUsd + amountUsd > cfg.maxPerDayUsd) {
    logLine(`3) governed_pay($${amountUsd.toFixed(2)}) -> REFUSED [OVER_DAY_LIMIT]: exceeds $${cfg.maxPerDayUsd} daily cap.`);
    return;
  }

  if (amountUsd > cfg.autoApproveMaxUsd) {
    const approvalId = `apr_${Math.random().toString(16).slice(2, 10)}`;
    launcherState.pendingApproval = { approvalId, amountUsd, merchant, expiresAt: new Date(Date.now() + 300_000).toISOString() };
    const card = $('async-approval-card');
    const txt = $('async-approval-text');
    if (txt) {
      txt.textContent = `Async Human Approval Required (${approvalId}, 5-min TTL): ${cfg.agentName} wants to place a $${amountUsd.toFixed(2)} order at ${merchant} (above $${cfg.autoApproveMaxUsd} autonomous threshold). Chat alerts notify only (CHAT_NOTIFICATION_CANNOT_SIGN) — cryptographic approval happens here.`;
    }
    if (card) card.style.display = 'block';
    logLine(`3) governed_pay($${amountUsd.toFixed(2)}) -> PAUSED [APPROVAL_REQUIRED]: sent 5-minute async human approval card (${approvalId}; CHAT_NOTIFICATION_CANNOT_SIGN enforced).`);
    return;
  }

  launcherState.spentTodayUsd += amountUsd;
  const receipt = await signWebCryptoReceipt({
    version: 1,
    agent_id: cfg.agentDid,
    owner_did: cfg.ownerDid,
    merchant,
    amount_usd: amountUsd,
    decision: 'approved',
    mode: 'autonomous_under_cap',
    decided_at: new Date().toISOString(),
  });
  logLine(`3) governed_pay($${amountUsd.toFixed(2)}) -> EXECUTED AUTONOMOUSLY! DecisionReceipt signed (digest=${receipt.termsDigest.slice(0, 16)}…, spent today=$${launcherState.spentTodayUsd.toFixed(2)}/$${cfg.maxPerDayUsd}).`);
}

const DRAFT_STORAGE_KEY = 'agent_os_personal_launcher_draft_v1';

function saveDraftToSession() {
  try {
    // Store ONLY non-secret configuration fields so reloading after extension install preserves progress.
    // API keys (#byok-temp-key) are intentionally NEVER persisted.
    const draft = {
      agentName: $('agent-name')?.value || '',
      template: $('agent-template')?.value || 'research-shopping',
      instructions: $('agent-instructions')?.value || '',
      maxTx: $('cap-per-tx')?.value || '5',
      maxDay: $('cap-per-day')?.value || '25',
      autoMax: $('cap-auto-max')?.value || '2',
      allowedSellers: $('allowed-sellers')?.value || '',
      modelProvider: $('model-provider')?.value || 'openai',
      modelId: $('model-id')?.value || 'gpt-4o-mini',
      searchProvider: $('search-provider')?.value || 'duckduckgo',
      mcpServers: $('mcp-servers')?.value || '',
    };
    sessionStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(draft));
  } catch {}
}

function restoreDraftFromSession() {
  try {
    const raw = sessionStorage.getItem(DRAFT_STORAGE_KEY);
    if (!raw) return;
    const d = JSON.parse(raw);
    if (d.agentName && $('agent-name')) $('agent-name').value = d.agentName;
    if (d.template && $('agent-template')) $('agent-template').value = d.template;
    if (d.instructions && $('agent-instructions')) $('agent-instructions').value = d.instructions;
    if (d.maxTx && $('cap-per-tx')) $('cap-per-tx').value = d.maxTx;
    if (d.maxDay && $('cap-per-day')) $('cap-per-day').value = d.maxDay;
    if (d.autoMax && $('cap-auto-max')) $('cap-auto-max').value = d.autoMax;
    if (typeof d.allowedSellers === 'string' && $('allowed-sellers')) $('allowed-sellers').value = d.allowedSellers;
    if (d.modelProvider && $('model-provider')) $('model-provider').value = d.modelProvider;
    if (d.modelId && $('model-id')) $('model-id').value = d.modelId;
    if (d.searchProvider && $('search-provider')) $('search-provider').value = d.searchProvider;
    if (typeof d.mcpServers === 'string' && $('mcp-servers')) $('mcp-servers').value = d.mcpServers;
  } catch {}
}

function setCcdWizardOpen(open) {
  const wiz = $('ccd-onboarding-wizard');
  if (!wiz) return;
  wiz.hidden = !open;
  if (open) wiz.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function setCcdWizardPath(path) {
  const isDesktop = path === 'desktop';
  const browserPane = $('ccd-path-browser');
  const desktopPane = $('ccd-path-desktop');
  const btnBrowser = $('btn-ccd-path-browser');
  const btnDesktop = $('btn-ccd-path-desktop');
  if (browserPane) browserPane.hidden = isDesktop;
  if (desktopPane) desktopPane.hidden = !isDesktop;
  if (btnBrowser) {
    btnBrowser.classList.toggle('active', !isDesktop);
    btnBrowser.setAttribute('aria-selected', String(!isDesktop));
  }
  if (btnDesktop) {
    btnDesktop.classList.toggle('active', isDesktop);
    btnDesktop.setAttribute('aria-selected', String(isDesktop));
  }
}

function setCcdWizardStep(stepNum) {
  const n = Math.max(1, Math.min(4, Number(stepNum) || 1));
  document.querySelectorAll('[data-ccd-step]').forEach((btn) => {
    const idx = Number(btn.getAttribute('data-ccd-step'));
    btn.classList.toggle('active', idx === n);
    btn.classList.toggle('done', idx < n);
  });
  document.querySelectorAll('[data-ccd-pane]').forEach((pane) => {
    const idx = Number(pane.getAttribute('data-ccd-pane'));
    pane.hidden = idx !== n;
  });
}

function getConcordiumProvider() {
  return (typeof window !== 'undefined' && window.concordium) || globalThis.concordium || null;
}

async function waitForConcordiumProvider(timeoutMs = 1500) {
  const existing = getConcordiumProvider();
  if (existing) return existing;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (p) => {
      if (settled) return;
      settled = true;
      window.removeEventListener('concordium#initialized', onInit);
      clearInterval(poll);
      clearTimeout(timer);
      resolve(p || getConcordiumProvider());
    };
    const onInit = () => finish(getConcordiumProvider());
    window.addEventListener('concordium#initialized', onInit, { once: true });
    const poll = setInterval(() => {
      const p = getConcordiumProvider();
      if (p) finish(p);
    }, 150);
    const timer = setTimeout(() => finish(null), timeoutMs);
  });
}

function detectConcordiumExtension(quiet = false) {
  const provider = getConcordiumProvider();
  const hasCcd = Boolean(provider);
  const statusPill = $('ccd-detect-status');
  const missingBanner = $('ccd-missing-banner');
  if (statusPill) {
    statusPill.textContent = hasCcd ? '✓ Concordium Wallet Detected' : 'Extension Not Detected Yet';
    statusPill.classList.toggle('ok', hasCcd);
  }
  if (missingBanner) {
    missingBanner.hidden = hasCcd || launcherState.wallets.length > 0;
  }
  if (!quiet) {
    if (hasCcd) {
      setStep1Feedback('✓ Concordium Browser Wallet detected! Click "Connect Concordium Wallet" to approve.');
      logLine('✓ Concordium Wallet for Web extension detected! Advance to Step 4 or click "Connect Concordium Wallet".');
      setCcdWizardStep(4);
    } else {
      const tip = 'Concordium Browser Wallet not detected on this origin yet. If already installed in Chrome, click the Extensions (puzzle) icon and ensure Concordium Wallet has access to agent-os-protocol.com, then click "Save Draft & Reload Page".';
      setStep1Feedback(tip, true);
      logLine(tip);
    }
  }
  return hasCcd;
}

function initLauncher() {
  restoreDraftFromSession();
  detectConcordiumExtension(true);
  window.addEventListener('concordium#initialized', () => detectConcordiumExtension(true));
  setTimeout(() => detectConcordiumExtension(true), 500);
  setTimeout(() => detectConcordiumExtension(true), 1500);

  async function handleConnectConcordium() {
    let ccd = getConcordiumProvider();
    if (!ccd) {
      setStep1Feedback('Checking for Concordium Browser Wallet extension…');
      ccd = await waitForConcordiumProvider(1200);
    }
    if (!ccd) {
      detectConcordiumExtension(true);
      setCcdWizardOpen(true);
      setCcdWizardPath('browser');
      setCcdWizardStep(1);
      const msg = 'Concordium Browser Wallet was not detected on agent-os-protocol.com. If it is already installed, check Chrome Extensions → Concordium Wallet → Site access ("On all sites" or allow agent-os-protocol.com), or follow the Setup Wizard below.';
      setStep1Feedback(msg, true);
      logLine(msg);
      return;
    }
    setStep1Feedback('Requesting approval in Concordium Browser Wallet extension…');
    try {
      let rawAddr = typeof ccd.connect === 'function'
        ? await ccd.connect()
        : (typeof ccd.requestAccounts === 'function' ? (await ccd.requestAccounts())?.[0] : null);
      if (!rawAddr && typeof ccd.getMostRecentlySelectedAccount === 'function') {
        rawAddr = await ccd.getMostRecentlySelectedAccount().catch(() => null);
      }
      const addr = normalizeConcordiumAddress(rawAddr);
      if (!addr) {
        setStep1Feedback('Wallet prompt was closed without selecting an account. Approve the prompt in Concordium Wallet to connect.', true);
        return;
      }
      launcherState.ownerAddress = addr;
      launcherState.ownerDid = `did:ccd:mainnet:${addr}`;
      launcherState.network = 'mainnet';
      launcherState.wallets = [
        { family: 'concordium', chain: 'ccd:mainnet', address: addr, label: 'Concordium Root ID', primary: true, proofSigned: true },
        ...launcherState.wallets.filter((w) => !w.primary),
      ];
      renderWallets();
      if ($('ccd-missing-banner')) $('ccd-missing-banner').hidden = true;
      setCcdWizardOpen(false);
      setStep1Feedback(`✓ Connected Concordium Mainnet account ${addr.slice(0, 8)}…${addr.slice(-6)} · Agent ID: ${launcherState.agentDid}`);
      logLine(`Connected Concordium Mainnet account ${addr} -> minted Agent ID ${launcherState.agentDid}.`);
    } catch (err) {
      const msg = `Concordium connection cancelled: ${err instanceof Error ? err.message : String(err)}`;
      setStep1Feedback(msg, true);
      logLine(msg);
    }
  }

  $('btn-connect-ccd')?.addEventListener('click', () => { void handleConnectConcordium(); });
  $('btn-wizard-connect-now')?.addEventListener('click', () => { void handleConnectConcordium(); });
  $('btn-open-ccd-wizard')?.addEventListener('click', () => {
    const wiz = $('ccd-onboarding-wizard');
    setCcdWizardOpen(wiz ? wiz.hidden : true);
  });
  $('btn-banner-open-wizard')?.addEventListener('click', () => { setCcdWizardOpen(true); });
  $('btn-close-ccd-wizard')?.addEventListener('click', () => { setCcdWizardOpen(false); });
  $('btn-recheck-ccd')?.addEventListener('click', () => { detectConcordiumExtension(false); });
  $('btn-reload-for-ccd')?.addEventListener('click', () => {
    saveDraftToSession();
    globalThis.location?.reload();
  });

  document.querySelectorAll('[data-ccd-path]').forEach((btn) => {
    btn.addEventListener('click', () => setCcdWizardPath(btn.getAttribute('data-ccd-path') || 'browser'));
  });
  document.querySelectorAll('[data-ccd-step]').forEach((btn) => {
    btn.addEventListener('click', () => setCcdWizardStep(Number(btn.getAttribute('data-ccd-step') || '1')));
  });
  document.querySelectorAll('[data-ccd-next]').forEach((btn) => {
    btn.addEventListener('click', () => setCcdWizardStep(Number(btn.getAttribute('data-ccd-next') || '2')));
  });
  document.querySelectorAll('[data-ccd-prev]').forEach((btn) => {
    btn.addEventListener('click', () => setCcdWizardStep(Number(btn.getAttribute('data-ccd-prev') || '1')));
  });

  function loadDemoIdentity() {
    const demoAddr = '4FmiTW2L4RvCsSVTjFAavYvrgnPLGNj43eiwPYmbhNqtAcMbWW';
    launcherState.ownerAddress = demoAddr;
    launcherState.ownerDid = `did:ccd:mainnet:${demoAddr}`;
    launcherState.network = 'mainnet';
    launcherState.wallets = [
      { family: 'concordium', chain: 'ccd:mainnet', address: demoAddr, label: 'Concordium Root ID (Demo)', primary: true, proofSigned: true },
      { family: 'evm', chain: 'eip155:8453', address: '0x857b06519e91e3a54538791bdbb0e22373e36b66', label: 'Base USDC Wallet (Demo)', primary: false, proofSigned: true },
      { family: 'solana', chain: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', address: '3RtTjV5afsbDDHJPwhhf95k1yuN486uDPdQzsoBR5hhj', label: 'Solana USDC Wallet (Demo)', primary: false, proofSigned: true },
    ];
    renderWallets();
    if ($('ccd-missing-banner')) $('ccd-missing-banner').hidden = true;
    setCcdWizardOpen(false);
    logLine(`Loaded demo multi-wallet identity (Concordium + Base + Solana) anchored to ${launcherState.agentDid}.`);
  }

  $('btn-demo-wallet')?.addEventListener('click', loadDemoIdentity);
  $('btn-wizard-use-demo')?.addEventListener('click', loadDemoIdentity);
  $('btn-desktop-use-demo')?.addEventListener('click', loadDemoIdentity);

  $('btn-add-eth')?.addEventListener('click', async () => {
    const eth = globalThis.ethereum;
    if (!eth || typeof eth.request !== 'function') {
      logLine('No browser EVM wallet (MetaMask/Rabby/Coinbase) detected — use "Try Demo Identity" or connect via WalletConnect CAIP-397 in the downloaded runner.');
      return;
    }
    try {
      const accounts = await eth.request({ method: 'eth_requestAccounts' });
      const addr = String(accounts?.[0] || '');
      let chain = 'eip155:8453';
      try {
        const hex = await eth.request({ method: 'eth_chainId' });
        if (typeof hex === 'string' && hex.startsWith('0x')) chain = `eip155:${parseInt(hex, 16)}`;
      } catch {}
      let proofSigned = false;
      try {
        const msg = `Bind ${chain}:${addr} to Concordium Owner ${launcherState.ownerDid || 'pending'}`;
        const sig = await eth.request({ method: 'personal_sign', params: [msg, addr] });
        proofSigned = Boolean(sig);
      } catch {}
      launcherState.wallets.push({ family: 'evm', chain, address: addr, label: 'Ethereum / Base Wallet', primary: false, proofSigned });
      renderWallets();
      logLine(`Bound ${chain} wallet ${addr.slice(0, 10)}… to your Concordium Agent ID.`);
    } catch (err) {
      logLine(`EVM wallet cancelled: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  $('btn-add-sol')?.addEventListener('click', async () => {
    const sol = globalThis.phantom?.solana || globalThis.solflare || globalThis.solana;
    if (!sol || typeof sol.connect !== 'function') {
      logLine('No browser Solana wallet (Phantom/Solflare) detected — use "Try Demo Identity" or connect via WalletConnect CAIP-397 in the downloaded runner.');
      return;
    }
    try {
      const conn = await sol.connect();
      const addr = String(conn?.publicKey?.toString?.() || sol.publicKey?.toString?.() || '');
      let proofSigned = false;
      try {
        if (typeof sol.signMessage === 'function') {
          const msg = new TextEncoder().encode(`Bind solana:${addr} to Concordium Owner ${launcherState.ownerDid || 'pending'}`);
          const sig = await sol.signMessage(msg, 'utf8');
          proofSigned = Boolean(sig);
        }
      } catch {}
      launcherState.wallets.push({ family: 'solana', chain: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', address: addr, label: 'Solana Wallet', primary: false, proofSigned });
      renderWallets();
      logLine(`Bound Solana wallet ${addr.slice(0, 10)}… to your Concordium Agent ID.`);
    } catch (err) {
      logLine(`Solana wallet cancelled: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  document.querySelectorAll('[data-cap-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.getAttribute('data-cap-preset') || 'standard';
      const p = CAP_PRESETS[key] || CAP_PRESETS.standard;
      if ($('cap-per-tx')) $('cap-per-tx').value = String(p.maxTx);
      if ($('cap-per-day')) $('cap-per-day').value = String(p.maxDay);
      if ($('cap-auto-max')) $('cap-auto-max').value = String(p.autoMax);
      if ($('pill-step-2')) $('pill-step-2').textContent = p.label;
      document.querySelectorAll('[data-cap-preset]').forEach((b) => b.classList.toggle('active', b === btn));
    });
  });

  $('model-provider')?.addEventListener('change', (ev) => {
    const provider = ev.target?.value || 'openai';
    if ($('model-id')) $('model-id').value = MODEL_DEFAULTS[provider] || 'gpt-4o-mini';
    if ($('fetched-models-select')) $('fetched-models-select').hidden = true;
    updateAgentDid();
  });

  $('fetched-models-select')?.addEventListener('change', (ev) => {
    const chosen = ev.target?.value;
    if (chosen && $('model-id')) $('model-id').value = chosen;
  });

  $('btn-fetch-models')?.addEventListener('click', async () => {
    const provider = $('model-provider')?.value || 'openai';
    const key = $('byok-temp-key')?.value?.trim() || '';
    const status = $('models-fetch-status');
    const selectEl = $('fetched-models-select');
    const datalistEl = $('fetched-models-list');
    const populateModels = (ids) => {
      const unique = [...new Set(ids.filter(Boolean))].slice(0, 80);
      if (datalistEl) {
        datalistEl.textContent = '';
        for (const id of unique) {
          const opt = document.createElement('option');
          opt.value = id;
          datalistEl.appendChild(opt);
        }
      }
      if (selectEl && unique.length > 0) {
        selectEl.textContent = '';
        for (const id of unique) {
          const opt = document.createElement('option');
          opt.value = id;
          opt.textContent = id;
          selectEl.appendChild(opt);
        }
        selectEl.hidden = false;
        const preferred = unique.find((m) => /^(gpt-4o|gpt-5|claude-3-7|claude-sonnet|gemini-2\.5|llama3)/i.test(m)) || unique[0];
        selectEl.value = preferred;
        if ($('model-id')) $('model-id').value = preferred;
      }
      return unique.length;
    };

    if (provider === 'ollama') {
      if (status) status.textContent = 'Querying local Ollama (http://localhost:11434/api/tags)…';
      try {
        const res = await fetch('http://localhost:11434/api/tags');
        const data = await res.json();
        const count = populateModels((data?.models || []).map((m) => m?.name));
        if (status) status.textContent = count ? `Loaded ${count} local Ollama model(s) — no API key needed.` : 'Ollama reachable, no models pulled yet (run: ollama pull llama3.2).';
      } catch {
        if (status) status.textContent = 'Using local Ollama (http://localhost:11434) — start Ollama locally to list installed models.';
      }
      return;
    }
    if (!key) {
      if (status) status.textContent = 'Paste your API key above to fetch live models and enable Step 4 AI answers.';
      return;
    }
    if (status) status.textContent = 'Fetching live models…';
    try {
      let url = 'https://api.openai.com/v1/models';
      let headers = { Authorization: `Bearer ${key}` };
      if (provider === 'anthropic') {
        url = 'https://api.anthropic.com/v1/models';
        headers = { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' };
      } else if (provider === 'gemini') {
        url = 'https://generativelanguage.googleapis.com/v1beta/models';
        headers = { 'x-goog-api-key': key };
      }
      const res = await fetch(url, { headers });
      const data = await res.json();
      const ids = Array.isArray(data?.data)
        ? data.data.map((m) => m?.id).sort()
        : Array.isArray(data?.models)
          ? data.models.map((m) => String(m?.name || '').replace(/^models\//, '')).sort()
          : [];
      const count = populateModels(ids);
      if (status) status.textContent = count ? `Loaded ${count} live model(s) — pick one from the dropdown.` : `HTTP ${res.status} — check key permissions.`;
    } catch (err) {
      if (status) status.textContent = `Could not fetch models from browser (CORS/network): ${err instanceof Error ? err.message : String(err)}`;
    }
  });

  async function runLiveBrowserAgentTask() {
    const prompt = $('live-agent-task')?.value?.trim();
    if (!prompt) {
      logLine('Enter a task prompt above first.');
      return;
    }
    const cfg = readConfigFromForm();
    const apiKey = $('byok-temp-key')?.value?.trim() || '';
    const btn = $('btn-run-live-task');
    if (btn) btn.disabled = true;
    logLine(`▶ Running live task as ${cfg.agentName} (${cfg.agentDid}): "${prompt}"`);
    try {
      // 1. Real live web search via Wikipedia OpenSearch API (CORS-enabled, zero API key required)
      let searchHits = [];
      if (cfg.enableWebSearch) {
        try {
          const cleanQuery = prompt.replace(/^search(\s+the\s+web)?(\s+for)?\s+/i, '').trim() || prompt;
          const wikiRes = await fetch(
            `https://en.wikipedia.org/w/api.php?action=opensearch&origin=*&limit=4&format=json&search=${encodeURIComponent(cleanQuery)}`,
          );
          if (wikiRes.ok) {
            const [, titles = [], descs = [], urls = []] = await wikiRes.json();
            searchHits = titles.map((t, i) => ({ title: t, snippet: descs[i] || '', url: urls[i] || '' }));
          }
        } catch {}
        logLine(
          searchHits.length
            ? `1) web_search (live): found ${searchHits.length} result(s) — ${searchHits.map((h) => `${h.title} (${h.url})`).join(' | ')}`
            : '1) web_search (live): completed (no direct Wikipedia OpenSearch titles — pass a Tavily/Brave/Serper key in the downloaded runner for full web index).',
        );
      }

      // 2. If user provided a BYOK model key or Ollama, run a real live LLM completion
      if (cfg.modelProvider === 'openai' && apiKey) {
        logLine(`2) Calling live OpenAI model ${cfg.modelId}…`);
        const res = await fetch('https://api.openai.com/v1/chat/completions', {
          method: 'POST',
          headers: { 'content-type': 'application/json', Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({
            model: cfg.modelId,
            messages: [
              { role: 'system', content: `${cfg.instructions}\nSpend caps: max $${cfg.maxPerPaymentUsd}/tx, $${cfg.maxPerDayUsd}/day, auto-approve <= $${cfg.autoApproveMaxUsd}.` },
              { role: 'user', content: `${prompt}\n\nLive web search results:\n${JSON.stringify(searchHits, null, 2)}` },
            ],
          }),
        });
        const data = await res.json();
        const reply = data?.choices?.[0]?.message?.content || data?.error?.message || `HTTP ${res.status}`;
        logLine(`3) Live Agent Reply (${cfg.modelId}):\n${reply}`);
      } else if (cfg.modelProvider === 'gemini' && apiKey) {
        logLine(`2) Calling live Gemini model ${cfg.modelId}…`);
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.modelId)}:generateContent`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
            body: JSON.stringify({
              contents: [{ parts: [{ text: `${cfg.instructions}\n\nTask: ${prompt}\n\nLive web results:\n${JSON.stringify(searchHits)}` }] }],
            }),
          },
        );
        const data = await res.json();
        const reply = data?.candidates?.[0]?.content?.parts?.[0]?.text || data?.error?.message || `HTTP ${res.status}`;
        logLine(`3) Live Agent Reply (${cfg.modelId}):\n${reply}`);
      } else if (cfg.modelProvider === 'ollama') {
        logLine(`2) Calling local Ollama (${cfg.modelId} @ http://localhost:11434)…`);
        const res = await fetch('http://localhost:11434/api/generate', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: cfg.modelId, prompt: `${cfg.instructions}\n\nTask: ${prompt}\n\nLive web results:\n${JSON.stringify(searchHits)}`, stream: false }),
        });
        const data = await res.json();
        logLine(`3) Live Ollama Reply:\n${data?.response || JSON.stringify(data)}`);
      } else {
        const receipt = await signWebCryptoReceipt({
          version: 1,
          agent_id: cfg.agentDid,
          owner_did: cfg.ownerDid || 'did:ccd:mainnet:preview',
          action: 'live_web_search',
          prompt,
          hits: searchHits.length,
          decided_at: new Date().toISOString(),
        });
        logLine(`2) Signed live task receipt (digest=${receipt.termsDigest.slice(0, 16)}…). Tip: paste an OpenAI/Gemini key in Step 3 (session-only, never stored) or choose Ollama to get a full live LLM answer here, or download the 1-file .mjs runner for full Anthropic/OpenAI/Gemini + Chromium checkout + CAIP-397 wallet execution.`);
      }
    } catch (err) {
      logLine(`Live task error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  $('btn-run-live-task')?.addEventListener('click', () => { void runLiveBrowserAgentTask(); });
  $('btn-sim-under-cap')?.addEventListener('click', () => { void simulateCommerceFlow(1.5, 'checkout.fizzl.eu'); });
  $('btn-sim-escalate')?.addEventListener('click', () => { void simulateCommerceFlow(4.0, 'shop.nordicgear.example'); });
  $('btn-sim-over-cap')?.addEventListener('click', () => { void simulateCommerceFlow(12.0, 'luxury.example.com'); });

  $('btn-approve-live')?.addEventListener('click', async () => {
    const apr = launcherState.pendingApproval;
    if (!apr) return;
    const cfg = readConfigFromForm();
    launcherState.spentTodayUsd += apr.amountUsd;
    const receipt = await signWebCryptoReceipt({
      version: 1,
      request_id: apr.approvalId,
      agent_id: cfg.agentDid,
      owner_did: cfg.ownerDid,
      merchant: apr.merchant,
      amount_usd: apr.amountUsd,
      decision: 'approved',
      mode: 'human_async_approval',
      decided_at: new Date().toISOString(),
    });
    launcherState.pendingApproval = null;
    if ($('async-approval-card')) $('async-approval-card').style.display = 'none';
    logLine(`✓ Human approved ${apr.approvalId} ($${apr.amountUsd.toFixed(2)} at ${apr.merchant})! Signed DecisionReceipt digest=${receipt.termsDigest.slice(0, 16)}…, spent today=$${launcherState.spentTodayUsd.toFixed(2)}/$${cfg.maxPerDayUsd}.`);
  });

  $('btn-reject-live')?.addEventListener('click', () => {
    const apr = launcherState.pendingApproval;
    launcherState.pendingApproval = null;
    if ($('async-approval-card')) $('async-approval-card').style.display = 'none';
    if (apr) logLine(`✗ Human rejected ${apr.approvalId} ($${apr.amountUsd.toFixed(2)} at ${apr.merchant}) — zero funds spent.`);
  });

  $('btn-download-runner')?.addEventListener('click', () => {
    const cfg = readConfigFromForm();
    const src = generatePersonalAgentRunnerSource(cfg);
    downloadTextFile(`${cfg.agentSlug}-runner.mjs`, src, 'text/javascript;charset=utf-8');
    logLine(`Downloaded zero-npm 1-file runner "${cfg.agentSlug}-runner.mjs" (zero hardcoded API keys — run with: node ${cfg.agentSlug}-runner.mjs).`);
  });

  $('btn-download-blueprint')?.addEventListener('click', () => {
    const cfg = readConfigFromForm();
    const bp = buildLauncherBlueprint(cfg);
    downloadTextFile(`${cfg.agentSlug}.agent-os-launcher.json`, JSON.stringify(bp, null, 2), 'application/json;charset=utf-8');
    logLine(`Downloaded secret-free launcher blueprint "${cfg.agentSlug}.agent-os-launcher.json".`);
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initLauncher);
} else {
  initLauncher();
}
