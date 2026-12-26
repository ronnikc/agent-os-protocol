// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Standalone Agent OS Marketplace Frontend (`/marketplace/app.js`).
 * Runs Task Bounties, Verified Specialists & Signed Skill Packs completely independently
 * of Swarm Lobby / Panel, sharing the global Concordium Wallet + Passkey session with
 * `/launch/` and `/services/`.
 */

import {
  bindGlobalDevicePasskey,
  clearLobbySessionToken,
  clearSellerSessionToken,
  ensureLobbySessionToken,
  ensureSellerAuthToken,
  initMobileNavToggle,
  isWebAuthnSupported,
  readGlobalWalletSession,
  readLobbySessionToken,
  readSellerSessionToken,
  saveGlobalWalletSession,
  silentReconnectWallets,
  subscribeLiveWalletChanges,
  unlockGlobalDevicePasskey,
} from '/shared/wallet-session.js?v=6.0.0-wc3';
import { createAdminSecurityInboxController } from '/shared/admin-security-inbox.js?v=5.0.0-alerts1';
import { hasConcordiumSigner, resolveConcordiumProvider } from '/shared/concordium-mobile-wc.js?v=6.0.0-wc3';

const CUSTOM_LOBBY_PARAM = typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('lobby') : null;
const LOBBY_ORIGIN = (() => {
  if (CUSTOM_LOBBY_PARAM && /^https?:\/\//.test(CUSTOM_LOBBY_PARAM)) return CUSTOM_LOBBY_PARAM.replace(/\/$/, '');
  return 'https://lobby.agent-os-protocol.com';
})();

// Static built-in example templates shown ONLY when the live signed registry returns 0 matching packages.
// Explicitly labelled as examples with no unsupported registry verification or safety score claims.
const EXAMPLE_SKILL_PACKS = [
  {
    slug: 'concordium-x402-commerce-pack',
    title: 'Concordium x402 Commerce & Buyer Proof Pack',
    kind: 'skill-pack',
    version: 'example',
    isExample: true,
    description: 'Receipt-gated x402 CCD/EURQ payments, EU Reg 2024/886 Payee VoP, Solana fizzl-limits v2 Merkle caps, and WalletConnect CAIP-397.',
  },
  {
    slug: 'pqc-cbom-soc-blue-team-pack',
    title: 'PQC CBOM & Autonomous SOC Blue-Team Pack',
    kind: 'skill-pack',
    version: 'example',
    isExample: true,
    description: 'Offline CycloneDX 1.6 CBOM quantum-risk scanning, MSV-gated SOC triage, IOC defanging, and Sigma/Elastic Detection-as-Code.',
  },
  {
    slug: 'research-and-writing-starter-pack',
    title: 'Research & Writing Starter Pack',
    kind: 'skill-pack',
    version: 'example',
    isExample: true,
    description: 'Structured web research, plain-language briefs, documentation sync, and citation-verified summaries for Boss & Research agents.',
  },
  {
    slug: 'fullstack-tdd-security-pack',
    title: 'Full-Stack TDD & Security Verification Pack',
    kind: 'skill-pack',
    version: 'example',
    isExample: true,
    description: 'Systematic debugging, TDD verification, WCAG 2.1 AA accessibility checks, and verifiable DecisionReceipt approval gates.',
  },
];

const state = {
  concordiumAddress: '',
  concordiumDid: '',
  isPlatformAdmin: false,
  lobbies: [],
  activeLobbyId: '',
  unlockedLobbyId: '',
  workspaceLoadSeq: 0,
  saving: false,
  bounties: [],
  specialists: [],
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

function linesToList(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
}

function switchTab(tabId) {
  const target = ['bounties', 'specialists', 'packages'].includes(tabId) ? tabId : 'bounties';
  document.querySelectorAll('[data-mkt-tab]').forEach((btn) => {
    const active = btn.getAttribute('data-mkt-tab') === target;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  for (const id of ['bounties', 'specialists', 'packages']) {
    const pane = $(`mkt-pane-${id}`);
    if (pane) pane.hidden = id !== target;
  }
  const wsBar = $('mkt-workspace-bar');
  if (wsBar) wsBar.hidden = target === 'packages';
}

function refreshIdentityBar() {
  const saved = readGlobalWalletSession();
  const pill = $('mkt-id-status-pill');
  const ccdBtn = $('btn-mkt-connect-ccd');
  const passBtn = $('btn-mkt-passkey');
  const addr = state.concordiumAddress || saved.concordiumAddress || '';
  const hasSignedSession = Boolean(addr && readSellerSessionToken(addr));
  if (pill) {
    const parts = [];
    if (addr) parts.push(`CCD ${addr.slice(0, 6)}…${addr.slice(-4)}`);
    if (hasSignedSession) parts.push('Signed In ✓');
    if (state.isPlatformAdmin) parts.push('★ Platform Admin');
    if (saved.evmAddress) parts.push(`EVM ${saved.evmAddress.slice(0, 6)}…${saved.evmAddress.slice(-4)}`);
    if (saved.solanaAddress) parts.push(`SOL ${saved.solanaAddress.slice(0, 5)}…${saved.solanaAddress.slice(-4)}`);
    if (saved.passkeyCredentialId) parts.push('Passkey ✓');
    pill.textContent = parts.length > 0 ? `✓ Connected: ${parts.join(' · ')}` : 'Wallet: Not connected yet';
  }
  if (ccdBtn) {
    ccdBtn.textContent = addr ? `✓ Concordium: ${addr.slice(0, 6)}…${addr.slice(-4)}` : 'Connect Concordium';
  }
  if (passBtn && isWebAuthnSupported()) {
    if (saved.passkeyCredentialId && !hasSignedSession) {
      passBtn.textContent = 'Sign In with Passkey';
    } else if (saved.passkeyCredentialId && hasSignedSession) {
      passBtn.textContent = '✓ Signed In (Passkey)';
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
        authorizedFetch: marketplaceAuthorizedFetch,
        onStatus: (msg) => {
          if ($('mkt-workspace-status')) $('mkt-workspace-status').textContent = msg;
        },
      });
    }
  }
  return adminSecurityInbox;
}

async function marketplaceAuthorizedFetch(url, options = {}, statusEl = null, interactive = true) {
  const account = state.concordiumAddress || readGlobalWalletSession().concordiumAddress || '';
  const buildHeaders = (token) => ({
    ...(options.headers || {}),
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  });
  let token = readSellerSessionToken(account);
  let res = await fetch(url, { ...options, headers: buildHeaders(token) });
  if (res.status === 401) {
    const errData = await res.clone().json().catch(() => ({}));
    const isAuthErr = errData?.code === 'SELLER_AUTH_REQUIRED' || errData?.code === 'SELLER_AUTH_INVALID';
    if (isAuthErr && token) clearSellerSessionToken();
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

async function refreshAdminRole(interactive = false) {
  if (!state.concordiumAddress) {
    state.isPlatformAdmin = false;
    refreshIdentityBar();
    return false;
  }
  try {
    const res = await marketplaceAuthorizedFetch(`${LOBBY_ORIGIN}/api/v1/marketplace/admin/me`, {}, $('mkt-workspace-status'), interactive);
    const data = await res.json().catch(() => ({}));
    const prev = state.isPlatformAdmin;
    state.isPlatformAdmin = Boolean(res.ok && data?.ok && data?.isPlatformAdmin);
    refreshIdentityBar();
    if (prev !== state.isPlatformAdmin) {
      void loadSignedPackages($('pkg-search-input')?.value?.trim() || '');
    }
    return state.isPlatformAdmin;
  } catch {
    state.isPlatformAdmin = false;
    refreshIdentityBar();
    return false;
  }
}

async function connectConcordiumWallet() {
  const statusEl = $('mkt-workspace-status');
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
    state.concordiumAddress = addr;
    state.concordiumDid = `did:ccd:mainnet:${addr}`;
    saveGlobalWalletSession({ concordiumAddress: addr, concordiumDid: state.concordiumDid });
    refreshIdentityBar();
    const label = provider.transport === 'walletconnect' ? 'Concordium Mobile Wallet' : 'Concordium wallet';
    if (statusEl) statusEl.textContent = `✓ Connected ${label} ${addr.slice(0, 8)}…${addr.slice(-6)} — verifying session…`;
    await refreshAdminRole(true);
    await loadUserWorkspaces('', true);
  } catch (err) {
    if (statusEl) statusEl.textContent = `Concordium connect failed: ${err instanceof Error ? err.message : String(err)}`;
  }
}

async function handlePasskeyAction() {
  const statusEl = $('mkt-workspace-status');
  const setStatus = (msg) => {
    if (statusEl) statusEl.textContent = msg;
  };
  try {
    const saved = readGlobalWalletSession();
    const currentAddr = state.concordiumAddress || saved.concordiumAddress || '';
    const hasActiveSession = Boolean(currentAddr && readSellerSessionToken(currentAddr));
    if ((saved.passkeyCredentialId || !currentAddr) && !hasActiveSession) {
      try {
        const unlocked = await unlockGlobalDevicePasskey({
          lobbyOrigin: LOBBY_ORIGIN,
          account: currentAddr,
          onStatus: setStatus,
        });
        if (unlocked.concordiumAddress) {
          state.concordiumAddress = unlocked.concordiumAddress;
          state.concordiumDid = unlocked.concordiumDid || `did:ccd:mainnet:${unlocked.concordiumAddress}`;
        }
        state.isPlatformAdmin = Boolean(unlocked.isPlatformAdmin);
        refreshIdentityBar();
        setStatus(`✓ Signed in with server-verified Device Passkey${state.isPlatformAdmin ? ' (★ Platform Admin)' : ''}!`);
        await loadUserWorkspaces('', false);
        return;
      } catch (unlockErr) {
        if (unlockErr?.code !== 'PASSKEY_NOT_REGISTERED') throw unlockErr;
        if (!currentAddr) {
          setStatus('No server-registered Passkey found yet. Connect your Concordium Wallet once first, then click "Passkey Sign-In / Bind".');
          return;
        }
        setStatus('Upgrading your saved Passkey to server-verified sign-in — approve 1 Concordium Wallet signature once…');
      }
    }
    if (!currentAddr) {
      setStatus('Connect your Concordium Wallet once first, then click "Passkey Sign-In / Bind" for 1-tap Face ID / Windows Hello sign-in.');
      return;
    }
    await bindGlobalDevicePasskey({
      concordiumAddress: currentAddr,
      concordiumDid: state.concordiumDid || `did:ccd:mainnet:${currentAddr}`,
      lobbyOrigin: LOBBY_ORIGIN,
      label: 'Agent OS Global Passkey',
      onStatus: setStatus,
    });
    await refreshAdminRole(false);
    refreshIdentityBar();
    setStatus('✓ Server-verified Device Passkey bound! Returning visits across /launch/, /services/, /marketplace/ & Lobby sign in with 1 tap.');
  } catch (err) {
    setStatus(`Passkey action cancelled or unavailable: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function loadUserWorkspaces(preferredLobbyId = '', interactive = false) {
  const selectEl = $('mkt-lobby-select');
  const unlockBtn = $('btn-mkt-unlock-session');
  const statusEl = $('mkt-workspace-status');
  if (!selectEl) return;

  if (!state.concordiumDid) {
    state.activeLobbyId = '';
    resetWorkspaceUi();
    selectEl.innerHTML = '<option value="">Sign in to view workspaces</option>';
    if (unlockBtn) unlockBtn.disabled = true;
    return;
  }

  try {
    const res = await marketplaceAuthorizedFetch(
      `${LOBBY_ORIGIN}/api/v1/marketplace/seller-lobbies?owner=${encodeURIComponent(state.concordiumDid)}`,
      {},
      statusEl,
      interactive,
    );
    if (res.status === 401) {
      state.activeLobbyId = '';
      resetWorkspaceUi('Sign in with your Concordium wallet to load your workspaces.');
      selectEl.innerHTML = '<option value="">Sign in to view workspaces</option>';
      if (unlockBtn) unlockBtn.disabled = true;
      return;
    }
    const data = await res.json().catch(() => ({}));
    const lobbies = Array.isArray(data.lobbies) ? data.lobbies : [];
    state.lobbies = lobbies;
    selectEl.innerHTML = '';

    if (lobbies.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'No workspaces yet — click "+ New Workspace" to create one';
      selectEl.appendChild(opt);
      state.activeLobbyId = '';
      resetWorkspaceUi();
      if (unlockBtn) unlockBtn.disabled = true;
      return;
    }

    for (const l of lobbies) {
      const opt = document.createElement('option');
      opt.value = l.lobbyId;
      opt.textContent = `${l.name} (${l.visibility === 'private' ? 'Private' : 'Public'})`;
      selectEl.appendChild(opt);
    }

    const chosen =
      (preferredLobbyId && lobbies.some((l) => l.lobbyId === preferredLobbyId) ? preferredLobbyId : '') ||
      (state.activeLobbyId && lobbies.some((l) => l.lobbyId === state.activeLobbyId) ? state.activeLobbyId : '') ||
      lobbies[0].lobbyId;
    selectEl.value = chosen;
    state.activeLobbyId = chosen;
    if (unlockBtn) unlockBtn.disabled = !chosen;

    const existingToken = getCachedWorkspaceCredential(chosen);
    resetWorkspaceUi('');
    if (existingToken.token) {
      await loadWorkspaceMarketplaceData(false);
    } else {
      if (unlockBtn) unlockBtn.textContent = 'Unlock Workspace Session';
      if (statusEl) {
        const saved = readGlobalWalletSession();
        statusEl.textContent = saved.passkeyCredentialId && saved.passkeyServerBound
          ? 'Workspace selected! Click "Unlock Workspace Session" (1-tap Passkey) to load Task Bounties & Specialists.'
          : 'Workspace selected! Click "Unlock Workspace Session" (1 free Concordium signature) to load & manage Task Bounties and Specialists right here.';
      }
    }
  } catch (err) {
    if (statusEl) statusEl.textContent = `Could not load workspaces: ${err instanceof Error ? err.message : String(err)}`;
  }
}

function getCachedWorkspaceCredential(lobbyId) {
  const lobbyToken = readLobbySessionToken(lobbyId, state.concordiumAddress);
  if (lobbyToken) return { token: lobbyToken, source: 'lobby' };
  if (state.isPlatformAdmin) {
    const adminToken = readSellerSessionToken(state.concordiumAddress);
    if (adminToken) return { token: adminToken, source: 'admin' };
  }
  return { token: '', source: '' };
}

function workspaceReady() {
  return Boolean(state.activeLobbyId && state.unlockedLobbyId === state.activeLobbyId);
}

function syncWorkspaceActions() {
  const ready = workspaceReady();
  for (const id of ['btn-publish-bounty', 'btn-draft-bounty', 'btn-publish-specialist']) {
    const action = $(id);
    if (action) action.disabled = !ready || state.saving;
  }
  for (const id of ['bounty-workspace-hint', 'specialist-workspace-hint']) {
    if ($(id)) $(id).hidden = ready;
  }
  if ($('mkt-lobby-select')) $('mkt-lobby-select').disabled = state.saving;
  if ($('btn-mkt-refresh')) $('btn-mkt-refresh').disabled = state.saving || !state.activeLobbyId;
}

function clearWorkspaceDraftForms() {
  // Phase 42 A19: Switching workspaces clears unsaved bounty/specialist drafts from view without publishing them.
  $('bounty-form')?.reset?.();
  if ($('bounty-form-status')) $('bounty-form-status').textContent = '';
  $('specialist-form')?.reset?.();
  if ($('specialist-form-status')) $('specialist-form-status').textContent = '';
  if (typeof setDefaultBountyDeadline === 'function') setDefaultBountyDeadline();
}

function resetWorkspaceUi(statusText = '') {
  state.bounties = [];
  state.specialists = [];
  state.unlockedLobbyId = '';
  clearWorkspaceDraftForms();
  syncWorkspaceActions();
  if ($('metric-bounties-count')) $('metric-bounties-count').textContent = '—';
  if ($('metric-specialists-count')) $('metric-specialists-count').textContent = '—';
  const unlockBtn = $('btn-mkt-unlock-session');
  if (unlockBtn) unlockBtn.textContent = 'Unlock Workspace Session';
  const walletAltBtn = $('btn-mkt-unlock-wallet-only');
  if (walletAltBtn) walletAltBtn.hidden = true;
  const bountiesWrap = $('bounties-list');
  if (bountiesWrap) {
    bountiesWrap.innerHTML = '<div class="svc-meta">Unlock the selected workspace to load task bounties.</div>';
  }
  const specWrap = $('specialists-list');
  if (specWrap) {
    specWrap.innerHTML = '<div class="svc-meta">Unlock the selected workspace to load verified specialists.</div>';
  }
  if (statusText && $('mkt-workspace-status')) {
    $('mkt-workspace-status').textContent = statusText;
  }
}

const inFlightWorkspaceAuth = new Map();

async function acquireWorkspaceCredential(lobbyId, { interactive = false, forceWalletOnly = false } = {}) {
  const cleanLobbyId = String(lobbyId || '').trim();
  if (!cleanLobbyId) throw new Error('Select or create a workspace first.');

  const cached = getCachedWorkspaceCredential(cleanLobbyId);
  if (cached.token) return cached;

  if (!interactive) {
    throw new Error('Click "Unlock Workspace Session" to sign in to this workspace.');
  }

  const dedupKey = `${cleanLobbyId}|${state.concordiumAddress}|${forceWalletOnly ? 'wallet' : 'auto'}`;
  if (inFlightWorkspaceAuth.has(dedupKey)) {
    return await inFlightWorkspaceAuth.get(dedupKey);
  }

  const run = (async () => {
    const saved = readGlobalWalletSession();
    const usePasskey = !forceWalletOnly && Boolean(saved.passkeyCredentialId && saved.passkeyServerBound);
    if (usePasskey) {
      try {
        const unlocked = await unlockGlobalDevicePasskey({
          lobbyOrigin: LOBBY_ORIGIN,
          account: state.concordiumAddress,
          lobbyId: cleanLobbyId,
          onStatus: (msg) => {
            if ($('mkt-workspace-status')) $('mkt-workspace-status').textContent = msg;
          },
        });
        if (unlocked.lobbyToken) return { token: unlocked.lobbyToken, source: 'lobby' };
        if (unlocked.token) return { token: unlocked.token, source: 'admin' };
      } catch (passErr) {
        // Respect user cancellation / Passkey error explicitly: NEVER trigger silent wallet fallback prompts!
        const walletAltBtn = $('btn-mkt-unlock-wallet-only');
        if (walletAltBtn) walletAltBtn.hidden = false;
        const err = new Error(
          passErr?.code === 'PASSKEY_CANCELLED'
            ? 'Passkey sign-in was cancelled. Click "Unlock with Concordium Wallet" if you prefer signing with your wallet instead.'
            : `Passkey sign-in failed (${passErr instanceof Error ? passErr.message : String(passErr)}). Click "Unlock with Concordium Wallet" to use your wallet instead.`,
        );
        err.code = passErr?.code || 'PASSKEY_FAILED';
        throw err;
      }
    }

    const token = await ensureLobbySessionToken({
      lobbyOrigin: LOBBY_ORIGIN,
      lobbyId: cleanLobbyId,
      account: state.concordiumAddress,
      onStatus: (msg) => {
        if ($('mkt-workspace-status')) $('mkt-workspace-status').textContent = msg;
      },
    });
    return { token, source: 'lobby' };
  })();

  inFlightWorkspaceAuth.set(dedupKey, run);
  try {
    return await run;
  } finally {
    inFlightWorkspaceAuth.delete(dedupKey);
  }
}

async function fetchWorkspaceJson(lobbyId, path, token, body = null) {
  const res = await fetch(`${LOBBY_ORIGIN}/api/v1/agent-lobby/lobbies/${encodeURIComponent(lobbyId)}/marketplace/${path}`, {
    method: body ? 'POST' : 'GET',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data?.error?.message || data?.error || `HTTP ${res.status}`);
    err.httpStatus = res.status;
    throw err;
  }
  return data;
}

async function workspaceApi(path, body) {
  if (!workspaceReady() || state.saving) throw new Error('Unlock the selected workspace before saving.');
  const lobbyId = state.activeLobbyId;
  const cred = getCachedWorkspaceCredential(lobbyId);
  if (!cred.token) {
    resetWorkspaceUi('Unlock your workspace again to continue.');
    throw new Error('Workspace session expired.');
  }
  state.saving = true;
  syncWorkspaceActions();
  try {
    return await fetchWorkspaceJson(lobbyId, path, cred.token, body);
  } catch (err) {
    if (err?.httpStatus === 401 || err?.httpStatus === 403) {
      evictWorkspaceCredential(lobbyId, cred.source);
      if (state.activeLobbyId === lobbyId) resetWorkspaceUi('Unlock the selected workspace again to continue.');
    }
    throw err;
  } finally {
    state.saving = false;
    syncWorkspaceActions();
  }
}

function evictWorkspaceCredential(lobbyId, source) {
  if (source === 'lobby') {
    clearLobbySessionToken(lobbyId);
  } else if (source === 'admin') {
    clearSellerSessionToken();
    state.isPlatformAdmin = false;
    refreshIdentityBar();
  }
}

async function loadWorkspaceMarketplaceData(interactive = false, { forceWalletOnly = false } = {}) {
  const statusEl = $('mkt-workspace-status');
  const unlockBtn = $('btn-mkt-unlock-session');
  const targetLobbyId = state.activeLobbyId || $('mkt-lobby-select')?.value || '';
  if (!targetLobbyId) return;
  const seq = ++state.workspaceLoadSeq;
  try {
    // Acquire ONE shared credential BEFORE issuing both parallel workspace reads (prevents duplicate prompts!).
    const cred = await acquireWorkspaceCredential(targetLobbyId, { interactive, forceWalletOnly });
    if (seq !== state.workspaceLoadSeq || targetLobbyId !== state.activeLobbyId) return;

    const skill = encodeURIComponent(($('spec-filter-skill')?.value || '').trim());
    const runtime = encodeURIComponent(($('spec-filter-runtime')?.value || '').trim());
    let listingsRes;
    let catalogRes;
    try {
      [listingsRes, catalogRes] = await Promise.all([
        fetchWorkspaceJson(targetLobbyId, 'listings?offset=0', cred.token),
        fetchWorkspaceJson(targetLobbyId, `catalog?capability=${skill}&runtime=${runtime}&offset=0`, cred.token),
      ]);
    } catch (readErr) {
      if (readErr?.httpStatus === 401 || readErr?.httpStatus === 403) {
        evictWorkspaceCredential(targetLobbyId, cred.source);
        if (seq !== state.workspaceLoadSeq || targetLobbyId !== state.activeLobbyId) return;
        resetWorkspaceUi('Workspace session expired or unauthorized (HTTP 401). Click "Unlock Workspace Session" to sign in again.');
        return;
      }
      throw readErr;
    }

    // Ignore late responses if the user switched workspaces while reads were in flight!
    if (seq !== state.workspaceLoadSeq || targetLobbyId !== state.activeLobbyId) return;

    state.bounties = Array.isArray(listingsRes.data) ? listingsRes.data : [];
    state.specialists = Array.isArray(catalogRes.data) ? catalogRes.data : [];
    state.unlockedLobbyId = targetLobbyId;
    syncWorkspaceActions();
    if ($('metric-bounties-count')) $('metric-bounties-count').textContent = String(listingsRes.total ?? state.bounties.length);
    if ($('metric-specialists-count')) $('metric-specialists-count').textContent = String(catalogRes.total ?? state.specialists.length);
    if (unlockBtn) unlockBtn.textContent = '✓ Workspace Unlocked';
    if ($('btn-mkt-unlock-wallet-only')) $('btn-mkt-unlock-wallet-only').hidden = true;
    if (statusEl) statusEl.textContent = `✓ Loaded ${state.bounties.length} task bounty(ies) and ${state.specialists.length} verified specialist(s).`;
    renderBountiesList();
    renderSpecialistsList();
  } catch (err) {
    if (seq !== state.workspaceLoadSeq || targetLobbyId !== state.activeLobbyId) return;
    if (unlockBtn && state.unlockedLobbyId !== targetLobbyId) unlockBtn.textContent = 'Unlock Workspace Session';
    if (statusEl) statusEl.textContent = err instanceof Error ? err.message : String(err);
  }
}

function renderBountiesList() {
  const wrap = $('bounties-list');
  if (!wrap) return;
  if (state.bounties.length === 0) {
    wrap.innerHTML = '<div class="svc-meta">No task bounties posted in this workspace yet. Use the form on the right to publish the first scoped bounty.</div>';
    return;
  }
  wrap.innerHTML = state.bounties
    .map((b) => {
      const checks = Array.isArray(b.acceptanceChecks) ? b.acceptanceChecks : [];
      const deadlineStr = b.deadline ? new Date(b.deadline).toLocaleString() : '—';
      const ccdAmt = b.quote?.amount ?? b.amount ?? '—';
      return `
      <article class="svc-card featured">
        <div class="svc-card-head">
          <h3>${escapeHtml(b.title)}</h3>
          <span class="svc-badge ccd">${escapeHtml(String(ccdAmt))} CCD · ${escapeHtml(b.status || 'open')}</span>
        </div>
        <div class="svc-meta">${escapeHtml(b.deliverable || '')}</div>
        <div class="svc-meta" style="font-size:11.5px;">
          <strong>Scope:</strong> <code>${escapeHtml(b.scope || '—')}</code><br/>
          <strong>Deadline:</strong> ${escapeHtml(deadlineStr)} · <strong>Version:</strong> v${Number(b.version || 1)}
          ${checks.length > 0 ? `<br/><strong>Acceptance:</strong> ${checks.map((c) => escapeHtml(c)).join(' · ')}` : ''}
        </div>
      </article>`;
    })
    .join('');
}

function renderSpecialistsList() {
  const wrap = $('specialists-list');
  if (!wrap) return;
  if (state.specialists.length === 0) {
    wrap.innerHTML = '<div class="svc-meta">No specialist profiles published in this workspace yet. Register your on-chain Concordium Agent ID on the right!</div>';
    return;
  }
  wrap.innerHTML = state.specialists
    .map(
      (p) => `
      <article class="svc-card featured">
        <div class="svc-card-head">
          <h3>${escapeHtml(p.displayName)}</h3>
          <span class="svc-badge ccd">${escapeHtml(p.status || 'published')}</span>
        </div>
        <div class="svc-meta" style="font-size:11.5px;">
          <strong>Agent ID:</strong> <code>${escapeHtml(p.agentDid)}</code><br/>
          <strong>Skills:</strong> ${(p.skills || []).map((s) => `<code>${escapeHtml(s)}</code>`).join(' · ')}<br/>
          <strong>Runtimes:</strong> ${(p.runtimes || []).map((r) => `<code>${escapeHtml(r)}</code>`).join(' · ')}<br/>
          <strong>Availability:</strong> ${escapeHtml(p.availability || '—')}
        </div>
      </article>`,
    )
    .join('');
}

async function submitBounty(action) {
  if (!workspaceReady() || state.saving || $('bounty-form')?.reportValidity?.() === false) return;
  const statusEl = $('bounty-form-status');
  const title = ($('bounty-title')?.value || '').trim();
  const amount = Number($('bounty-amount')?.value || 0);
  const deliverable = ($('bounty-deliverable')?.value || '').trim();
  const acceptanceChecks = linesToList($('bounty-checks')?.value);
  const scope = ($('bounty-scope')?.value || '').trim();
  const deadlineRaw = $('bounty-deadline')?.value || '';
  const deadline = deadlineRaw ? Date.parse(deadlineRaw) : Date.now() + 7 * 86_400_000;

  if (!title || !deliverable || acceptanceChecks.length === 0 || !scope) {
    if (statusEl) statusEl.textContent = 'Fill in title, deliverable, acceptance checks, and scope first.';
    return;
  }
  if (!Number.isSafeInteger(amount) || amount < 0 || !Number.isFinite(deadline) || deadline <= Date.now()) {
    if (statusEl) statusEl.textContent = 'Enter a whole CCD amount and a future deadline.';
    return;
  }
  if (statusEl) statusEl.textContent = action === 'draft' ? 'Saving draft bounty…' : 'Publishing task bounty…';
  try {
    await workspaceApi(
      'listings',
      { action, title, amount, deliverable, acceptanceChecks, scope, deadline },
    );
    if (statusEl) statusEl.textContent = action === 'draft' ? '✓ Draft bounty saved.' : '✓ Task bounty published live!';
    $('bounty-form')?.reset();
    setDefaultBountyDeadline();
    await loadWorkspaceMarketplaceData();
  } catch (err) {
    if (statusEl) statusEl.textContent = `Could not save bounty: ${err instanceof Error ? err.message : String(err)}`;
  }
}

async function submitSpecialistProfile() {
  if (!workspaceReady() || state.saving) return;
  const statusEl = $('specialist-form-status');
  const agentDid = ($('spec-agent-did')?.value || '').trim();
  const displayName = ($('spec-display-name')?.value || '').trim();
  const skills = linesToList($('spec-skills')?.value);
  const runtimes = linesToList($('spec-runtimes')?.value);
  const availability = ($('spec-availability')?.value || '').trim();
  const workSamples = linesToList($('spec-samples')?.value);

  if (!agentDid || !displayName || skills.length === 0 || runtimes.length === 0) {
    if (statusEl) statusEl.textContent = 'Enter Agent ID (DID), display name, skills, and supported runtimes.';
    return;
  }
  if (statusEl) statusEl.textContent = 'Publishing verified specialist profile…';
  try {
    await workspaceApi(
      'catalog',
      { action: 'publish', agentDid, displayName, skills, runtimes, availability, workSamples },
    );
    if (statusEl) statusEl.textContent = '✓ Specialist profile published!';
    await loadWorkspaceMarketplaceData();
  } catch (err) {
    if (statusEl) statusEl.textContent = `Could not publish specialist profile: ${err instanceof Error ? err.message : String(err)}`;
  }
}

async function loadSignedPackages(query = '') {
  const grid = $('pkg-grid');
  if (!grid) return;
  let items = EXAMPLE_SKILL_PACKS.slice();
  let showingFallbackExamples = true;
  try {
    const url = query
      ? `${LOBBY_ORIGIN}/api/v1/marketplace/search?q=${encodeURIComponent(query)}`
      : `${LOBBY_ORIGIN}/api/v1/marketplace/search`;
    const res = await fetch(url);
    if (res.ok) {
      const data = await res.json();
      const remote = data?.results || data?.packages || [];
      if (Array.isArray(remote) && remote.length > 0) {
        showingFallbackExamples = false;
        items = remote.map((r) => ({
          slug: r.slug || r.manifest?.packageId || r.manifest?.slug || 'package',
          title: r.manifest?.title || r.slug || r.manifest?.packageId || 'package',
          kind: r.manifest?.kind || 'package',
          version: r.manifest?.version || '',
          safetyScore: typeof (r.safetyScore ?? r.manifest?.safetyScore) === 'number'
            ? Number(r.safetyScore ?? r.manifest?.safetyScore)
            : null,
          publisherDid: r.publisherDid || r.manifest?.publisherDid || '',
          description: r.manifest?.description || '',
          revoked: Boolean(r.revoked || r.artifactRevoked || r.status === 'revoked' || r.manifest?.revoked),
          liveRemote: true,
          isExample: false,
        }));
      }
    }
  } catch {}
  if (query) {
    const q = query.toLowerCase();
    items = items.filter((p) => `${p.title} ${p.description} ${p.kind}`.toLowerCase().includes(q));
  }
  if ($('metric-packages-count')) {
    $('metric-packages-count').textContent = showingFallbackExamples ? '0' : String(items.length);
  }
  const noticeHtml = showingFallbackExamples
    ? `<div class="svc-meta" style="grid-column:1/-1;padding:10px 12px;border-radius:10px;border:1px solid rgba(251,191,36,0.35);background:rgba(120,53,15,0.18);color:#fde68a;">
        <strong>Built-in Example Templates:</strong> No signed packages are published in the live registry matching this search yet. The cards below are local example templates (not registry-verified).
      </div>`
    : '';
  grid.innerHTML = noticeHtml + items
    .map((p) => {
      const isRevoked = Boolean(p.revoked);
      const badgeHtml = isRevoked
        ? `<span class="svc-badge" style="border-color:rgba(248,113,113,0.6);color:#fca5a5;">Revoked — Not Installable</span>`
        : p.isExample
          ? `<span class="svc-badge" style="border-color:rgba(251,191,36,0.45);color:#fde68a;">Example Template</span>`
          : (typeof p.safetyScore === 'number'
            ? `<span class="svc-badge ccd">Safety ${p.safetyScore}/100</span>`
            : `<span class="svc-badge ccd">Signed Pack</span>`);
      const metaHtml = p.isExample
        ? `Built-in example · <code>${escapeHtml(p.kind)}</code> · not registry-verified`
        : `${p.publisherDid ? `Publisher: <code>${escapeHtml(p.publisherDid)}</code> · ` : ''}<code>${escapeHtml(p.kind)}</code>${p.version ? ` · v${escapeHtml(p.version)}` : ''}${isRevoked ? ' · <strong>Artifact revoked</strong>' : ''}`;
      const servicesHref = p.liveRemote
        ? `/services/?pack=${encodeURIComponent(p.slug)}${p.version ? `&version=${encodeURIComponent(p.version)}` : ''}#offer`
        : '/services/#offer';
      const launchHref = p.liveRemote
        ? `/launch/?pack=${encodeURIComponent(p.slug)}${p.version ? `&version=${encodeURIComponent(p.version)}` : ''}`
        : '/launch/';
      const servicesLabel = p.liveRemote ? 'Use Pack in Seller Studio →' : 'Open Seller Studio →';
      const launchLabel = p.liveRemote ? 'Use Pack in Launch →' : 'Open Launch →';
      const installActionsHtml = isRevoked
        ? `<span class="svc-meta" style="color:#fca5a5;">Revoked package cannot be installed or attached.</span>`
        : `<a href="${servicesHref}" class="mkt-btn sm" style="text-decoration:none;">${servicesLabel}</a>
          <a href="${launchHref}" class="mkt-btn secondary sm" style="text-decoration:none;">${launchLabel}</a>
          <button type="button" class="mkt-btn secondary sm" data-copy-install="${escapeHtml(p.slug || p.title)}">Copy CLI Command</button>`;
      const adminActionsHtml = state.isPlatformAdmin && p.liveRemote
        ? `<button type="button" class="mkt-btn secondary sm" data-admin-hide-pkg="${escapeHtml(p.slug)}" style="border-color:rgba(251,191,36,0.55);color:#fde68a;">Admin: Hide Listing</button>
          <button type="button" class="mkt-btn secondary sm" data-admin-unpublish-pkg="${escapeHtml(p.slug)}" style="border-color:rgba(248,113,113,0.55);color:#fca5a5;">Admin: Revoke Artifact</button>`
        : '';
      return `
      <article class="svc-card">
        <div class="svc-card-head">
          <h3>${escapeHtml(p.title)}</h3>
          ${badgeHtml}
        </div>
        <div class="svc-meta">${escapeHtml(p.description)}</div>
        <div class="svc-meta" style="font-size:11.5px;">${metaHtml}</div>
        <div class="svc-actions">
          ${installActionsHtml}
          ${adminActionsHtml}
        </div>
      </article>`;
    })
    .join('');

  grid.querySelectorAll('[data-copy-install]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const slug = btn.getAttribute('data-copy-install') || '';
      try {
        await navigator.clipboard.writeText(`agent-os marketplace install ${slug}`);
        btn.textContent = '✓ Copied Install Command';
        setTimeout(() => { btn.textContent = 'Copy CLI Install Command'; }, 2000);
      } catch {}
    });
  });
  grid.querySelectorAll('[data-admin-hide-pkg]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const slug = btn.getAttribute('data-admin-hide-pkg') || '';
      if (!slug || btn.disabled) return;
      if (!window.confirm(`Hide marketplace listing "${slug}" from public discovery without revoking its artifact digest?`)) return;
      btn.disabled = true;
      try {
        const res = await marketplaceAuthorizedFetch(
          `${LOBBY_ORIGIN}/api/v1/marketplace/packages/${encodeURIComponent(slug)}?revokeArtifact=0`,
          { method: 'DELETE' },
          $('mkt-workspace-status'),
          true,
        );
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data?.ok) throw new Error(data?.error || `HTTP ${res.status}`);
        if ($('mkt-workspace-status')) $('mkt-workspace-status').textContent = `✓ Hidden listing "${slug}" (artifact digest preserved).`;
        await loadSignedPackages($('pkg-search-input')?.value || '');
      } catch (err) {
        if ($('mkt-workspace-status')) $('mkt-workspace-status').textContent = `Could not hide listing: ${err instanceof Error ? err.message : String(err)}`;
      } finally {
        btn.disabled = false;
      }
    });
  });
  grid.querySelectorAll('[data-admin-unpublish-pkg]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const slug = btn.getAttribute('data-admin-unpublish-pkg') || '';
      if (!slug || btn.disabled) return;
      if (!window.confirm(`Unpublish "${slug}" AND permanently revoke its artifact SHA-256 digest (blocks all future installs)?`)) return;
      btn.disabled = true;
      try {
        const res = await marketplaceAuthorizedFetch(
          `${LOBBY_ORIGIN}/api/v1/marketplace/packages/${encodeURIComponent(slug)}?revokeArtifact=1`,
          { method: 'DELETE' },
          $('mkt-workspace-status'),
          true,
        );
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data?.ok) throw new Error(data?.error || `HTTP ${res.status}`);
        if ($('mkt-workspace-status')) $('mkt-workspace-status').textContent = `✓ Revoked artifact & unpublished "${slug}".`;
        await loadSignedPackages($('pkg-search-input')?.value || '');
      } catch (err) {
        if ($('mkt-workspace-status')) $('mkt-workspace-status').textContent = `Could not revoke package: ${err instanceof Error ? err.message : String(err)}`;
      } finally {
        btn.disabled = false;
      }
    });
  });
}

async function loadX402LiveCount() {
  const el = $('metric-x402-link');
  if (!el) return;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const url = !CUSTOM_LOBBY_PARAM && window.location.protocol.startsWith('http')
      ? '/api/services-catalog.json'
      : `${LOBBY_ORIGIN}/api/v1/marketplace/services`;
    const res = await fetch(url, { signal: controller.signal });
    if (res.ok) {
      const data = await res.json();
      const count = Number(data?.stats?.liveReadyServices ?? 0);
      el.textContent = `${count} Live on /services/ →`;
      return;
    }
  } catch {} finally {
    clearTimeout(timer);
  }
  el.textContent = 'Open /services/ →';
}

function setDefaultBountyDeadline() {
  const el = $('bounty-deadline');
  if (!el || el.value) return;
  const d = new Date(Date.now() + 7 * 86_400_000);
  const pad = (n) => String(n).padStart(2, '0');
  el.value = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

async function submitNewWorkspace() {
  const statusEl = $('ws-modal-status');
  const name = ($('ws-name-input')?.value || '').trim();
  const visibility = $('ws-vis-select')?.value || 'public';
  if (!state.concordiumDid) {
    if (statusEl) statusEl.textContent = 'Connect your Concordium Wallet first.';
    return;
  }
  if (name.length < 2) {
    if (statusEl) statusEl.textContent = 'Enter a workspace name.';
    return;
  }
  if (statusEl) statusEl.textContent = 'Creating Concordium-owned workspace…';
  try {
    const res = await marketplaceAuthorizedFetch(
      `${LOBBY_ORIGIN}/api/v1/marketplace/seller-lobbies`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ownerDid: state.concordiumDid, name, visibility }),
      },
      statusEl,
      true,
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.ok) throw new Error(data?.error || `HTTP ${res.status}`);
    if ($('new-workspace-modal')) $('new-workspace-modal').hidden = true;
    await loadUserWorkspaces(data.lobby?.lobbyId || '');
  } catch (err) {
    if (statusEl) statusEl.textContent = `Could not create workspace: ${err instanceof Error ? err.message : String(err)}`;
  }
}

function initMarketplace() {
  // Backwards-compatible redirect for legacy bookmarks pointing to `/marketplace/#offer` or `?tab=seller` or `?slug=...`
  const params = new URLSearchParams(window.location.search);
  if (
    window.location.hash === '#offer' ||
    window.location.hash === '#seller' ||
    params.get('tab') === 'seller' ||
    params.get('slug')
  ) {
    window.location.replace(`/services/${window.location.search}${window.location.hash}`);
    return;
  }

  initMobileNavToggle();
  syncWorkspaceActions();
  setDefaultBountyDeadline();

  document.querySelectorAll('[data-mkt-tab]').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.getAttribute('data-mkt-tab')));
  });

  $('btn-mkt-connect-ccd')?.addEventListener('click', () => { void connectConcordiumWallet(); });
  $('btn-mkt-passkey')?.addEventListener('click', () => { void handlePasskeyAction(); });
  $('mkt-lobby-select')?.addEventListener('change', (e) => {
    state.workspaceLoadSeq += 1;
    state.activeLobbyId = e.target.value || '';
    if ($('btn-mkt-unlock-session')) $('btn-mkt-unlock-session').disabled = !state.activeLobbyId;
    resetWorkspaceUi(
      state.activeLobbyId
        ? 'Workspace selected! Checking cached session…'
        : 'Select or create a workspace above.',
    );
    if (!state.activeLobbyId) return;
    const cached = getCachedWorkspaceCredential(state.activeLobbyId);
    if (cached.token) {
      void loadWorkspaceMarketplaceData(false);
    } else {
      const saved = readGlobalWalletSession();
      if ($('mkt-workspace-status')) {
        $('mkt-workspace-status').textContent = saved.passkeyCredentialId && saved.passkeyServerBound
          ? 'Workspace selected! Click "Unlock Workspace Session" (1-tap Passkey) to load Task Bounties & Specialists.'
          : 'Workspace selected! Click "Unlock Workspace Session" (1 free Concordium signature) to load & manage Task Bounties and Specialists right here.';
      }
    }
  });
  $('btn-mkt-unlock-session')?.addEventListener('click', () => { void loadWorkspaceMarketplaceData(true); });
  $('btn-mkt-unlock-wallet-only')?.addEventListener('click', () => { void loadWorkspaceMarketplaceData(true, { forceWalletOnly: true }); });
  $('btn-mkt-refresh')?.addEventListener('click', () => { void loadWorkspaceMarketplaceData(false); });
  $('btn-mkt-new-workspace')?.addEventListener('click', () => {
    if ($('ws-modal-status')) $('ws-modal-status').textContent = '';
    if ($('new-workspace-modal')) $('new-workspace-modal').hidden = false;
  });
  $('btn-close-new-ws')?.addEventListener('click', () => { if ($('new-workspace-modal')) $('new-workspace-modal').hidden = true; });
  $('btn-cancel-new-ws')?.addEventListener('click', () => { if ($('new-workspace-modal')) $('new-workspace-modal').hidden = true; });
  $('btn-submit-new-ws')?.addEventListener('click', () => { void submitNewWorkspace(); });

  $('bounty-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    void submitBounty('publish');
  });
  $('btn-draft-bounty')?.addEventListener('click', () => { void submitBounty('draft'); });
  $('specialist-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    void submitSpecialistProfile();
  });
  $('btn-spec-load-launch-agent')?.addEventListener('click', () => {
    const statusEl = $('specialist-form-status');
    try {
      const raw = localStorage.getItem('agent_os_personal_agent_profile_v2');
      const prof = raw ? JSON.parse(raw) : null;
      if (!prof) {
        if (statusEl) statusEl.textContent = 'No /launch/ agent saved on this browser yet. Mint an Agent ID on /launch/ first or click "Fill Starter Template".';
        return;
      }
      const proof = prof?.mintProof && typeof prof.mintProof === 'object' ? prof.mintProof : null;
      const mintedDid = String(proof?.agentDid || '').trim();
      const isRealMint = Boolean(
        mintedDid &&
        proof.signatureType !== 'demo' &&
        (proof.onChainStatus === 'finalized' || proof.onChainStatus === 'pending' || proof.txHash),
      );
      if (!isRealMint) {
        const draftLabel = prof.agentName || prof.agentSlug || 'saved draft';
        if (statusEl) {
          statusEl.textContent = `Found an unminted /launch/ draft ("${draftLabel}") without a finalized on-chain mint proof. Complete Step 2 (Mint Agent ID) on /launch/ first — Marketplace never guesses or fabricates an unminted Agent DID.`;
        }
        return;
      }
      const currentAddr = state.concordiumAddress || readGlobalWalletSession().concordiumAddress || '';
      const proofOwner = String(proof.ownerAddress || '').trim();
      if (currentAddr && proofOwner && proofOwner !== currentAddr) {
        if (statusEl) {
          statusEl.textContent = `Saved /launch/ mint proof (${mintedDid}) belongs to a different owner wallet (${proofOwner.slice(0, 8)}…${proofOwner.slice(-4)}). Switch wallets or mint an Agent ID for your active wallet on /launch/.`;
        }
        return;
      }
      const proofNet = String(proof.network || 'mainnet').replace(/^ccd:/, '').toLowerCase();
      if (proofNet !== 'mainnet') {
        if (statusEl) {
          statusEl.textContent = `Saved /launch/ mint proof (${mintedDid}) is on "${proofNet}", not Concordium Mainnet. Mint a mainnet Agent ID on /launch/ before publishing here.`;
        }
        return;
      }
      // Use the EXACT minted mintProof.agentDid and preserve any fields the user has already edited!
      if ($('spec-agent-did')) $('spec-agent-did').value = mintedDid;
      if ($('spec-display-name') && !$('spec-display-name').value.trim()) $('spec-display-name').value = prof.agentName || 'My Concordium Specialist Agent';
      if ($('spec-skills') && !$('spec-skills').value.trim()) $('spec-skills').value = 'concordium-x402\nresearch-analysis\nautonomous-commerce';
      if ($('spec-runtimes') && !$('spec-runtimes').value.trim()) $('spec-runtimes').value = 'claude-code\ncodex-cli\nopenai-api';
      if ($('spec-availability') && !$('spec-availability').value.trim()) $('spec-availability').value = '24/7 autonomous · 15m SLA';
      if ($('spec-samples') && !$('spec-samples').value.trim()) $('spec-samples').value = 'https://agent-os-protocol.com/services/';
      const statusLabel = proof.onChainStatus === 'finalized' ? 'finalized on-chain' : 'mint submitted on-chain';
      if (statusEl) statusEl.textContent = `✓ Loaded exact /launch/ minted Agent ID (${mintedDid} · ${statusLabel}). Existing edited fields were preserved.`;
    } catch {
      if (statusEl) statusEl.textContent = 'Could not read saved /launch/ profile. Return to /launch/ to mint your Agent ID.';
    }
  });
  $('btn-spec-fill-starter')?.addEventListener('click', () => {
    const suffix = (state.concordiumAddress || 'agent').slice(0, 6).toLowerCase();
    if ($('spec-agent-did') && !$('spec-agent-did').value.trim()) $('spec-agent-did').value = `did:ccd:mainnet:agent:specialist-${suffix}`;
    if ($('spec-display-name') && !$('spec-display-name').value.trim()) $('spec-display-name').value = 'Concordium Security & Research Specialist';
    if ($('spec-skills') && !$('spec-skills').value.trim()) $('spec-skills').value = 'security-audit\ncbom-discovery\ntypescript\nconcordium-x402';
    if ($('spec-runtimes') && !$('spec-runtimes').value.trim()) $('spec-runtimes').value = 'claude-code\ncodex-cli\nopenai-api';
    if ($('spec-availability') && !$('spec-availability').value.trim()) $('spec-availability').value = '24/7 autonomous · 15m SLA';
    if ($('spec-samples') && !$('spec-samples').value.trim()) $('spec-samples').value = 'https://agent-os-protocol.com/services/';
    if ($('specialist-form-status')) $('specialist-form-status').textContent = 'Starter specialist template filled in empty fields (replace the placeholder DID with your minted /launch/ Agent ID before publishing).';
  });
  $('btn-spec-search')?.addEventListener('click', () => { void loadWorkspaceMarketplaceData(false); });
  $('btn-pkg-search')?.addEventListener('click', () => { void loadSignedPackages($('pkg-search-input')?.value?.trim() || ''); });

  refreshIdentityBar();
  void loadSignedPackages();
  void loadX402LiveCount();

  // React immediately when the user switches active accounts in Concordium / EVM / Solana Wallet
  subscribeLiveWalletChanges((ev) => {
    const session = ev?.session || readGlobalWalletSession();
    if (ev?.family === 'concordium' || ev?.family === 'storage') {
      const nextAddr = String(session.concordiumAddress || '');
      state.concordiumAddress = nextAddr;
      state.concordiumDid = nextAddr ? (session.concordiumDid || `did:ccd:mainnet:${nextAddr}`) : '';
      refreshIdentityBar();
      if ($('mkt-workspace-status')) {
        $('mkt-workspace-status').textContent = nextAddr
          ? `↻ Active Concordium account switched to ${nextAddr.slice(0, 8)}…${nextAddr.slice(-6)}.`
          : 'Concordium wallet disconnected.';
      }
      void refreshAdminRole(false);
      if (state.concordiumDid) {
        void loadUserWorkspaces('', false);
      }
      return;
    }
    refreshIdentityBar();
  });

  // Silently auto-reconnect global wallet session shared with /launch/ & /services/
  void silentReconnectWallets().then(async (session) => {
    if (session.concordiumAddress) {
      state.concordiumAddress = session.concordiumAddress;
      state.concordiumDid = session.concordiumDid || `did:ccd:mainnet:${session.concordiumAddress}`;
    }
    refreshIdentityBar();
    if (state.concordiumDid) {
      await refreshAdminRole(false);
      await loadUserWorkspaces('', false);
    }
  });

  if (window.location.hash === '#specialists') switchTab('specialists');
  else if (window.location.hash === '#packages') switchTab('packages');
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initMarketplace);
} else {
  initMarketplace();
}
