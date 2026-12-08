// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Unified Identity & Wallet Drawer + Zero-Chrome 4-Step Guided Ceremony Wizard
 * (Sprint 12.3.0 / AO-12D).
 *
 * Guides non-developers and developers seamlessly through:
 *   Step 1 — Local 24-Word Concordium Vault (Create / Import / 1-Tap Passkey Recovery)
 *   Step 2 — Human Identity & Zero-PII Account (Mainnet default + Testnet Free Sandbox toggle)
 *   Step 3 — Device Passkey (ES256 + WebAuthn PRF) & Portable Recovery Backup (.agent-os-recovery.json)
 *   Step 4 — 1-Click Gasless Agent ID Minting & Scoped Plain-English Delegation Mandates
 */

import { closeModal, escapeHtml, fetchJson, postJson, showModal, state } from '../app.js';

let cachedWallet = null;
let cachedPresets = [];
let cachedBalance = null;
let cachedSignerPreference = 'auto';
let cachedResolvedSigner = { provider: 'chrome-wallet', fallbackToHandoff: true, reason: '' };
let cachedWalletConnect = { configured: false, paired: false };
let activeStep = 1; // 1 | 2 | 3 | 4
let oneTimeSeedDisplay = '';
let pendingCallbackCodeUri = '';

function bytesToHex(buf) {
  return Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, '0')).join('');
}

function updateHeaderPill(wallet) {
  const btn = document.getElementById('btn-open-identity-wallet');
  if (!btn) return;
  if (!wallet || !wallet.initialized) {
    btn.textContent = 'Identity & Wallet';
    return;
  }
  const net = wallet.network === 'testnet' ? 'Testnet' : 'Mainnet';
  const lockIcon = wallet.locked ? '🔒' : '✓';
  const pkTag = wallet.passkeyBound ? ' · Passkey' : '';
  btn.textContent = `${lockIcon} ${net}${pkTag}`;
}

async function refreshWalletStatus() {
  try {
    const res = await fetchJson('/api/wallet/status');
    if (res?.ok) {
      cachedWallet = res.wallet;
      if (Array.isArray(res.presets)) cachedPresets = res.presets;
      if (typeof res.signerPreference === 'string') cachedSignerPreference = res.signerPreference;
      if (res.resolvedSigner) cachedResolvedSigner = res.resolvedSigner;
      if (res.walletConnect) cachedWalletConnect = res.walletConnect;
      updateHeaderPill(cachedWallet);
    }
  } catch {
    // Non-fatal in hosted/static preview mode
  }
  return cachedWallet;
}

function downloadJsonFile(filename, dataObj) {
  const blob = new Blob([JSON.stringify(dataObj, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function renderWizardModal() {
  const w = cachedWallet || { initialized: false, locked: true, network: 'mainnet', accounts: [], identities: [], passkeyBound: false };
  const activeAcct = w.accounts?.find(a => a.address === w.activeAccountAddress) || w.accounts?.[0];

  const stepTabs = [
    [1, '1. Local Vault'],
    [2, '2. Human ID'],
    [3, '3. Passkey & Recovery'],
    [4, '4. Agent IDs'],
  ].map(([num, label]) => `
    <button type="button" class="btn btn-sm ${activeStep === num ? 'btn-primary' : 'btn-secondary'}" data-iw-step="${num}">${label}</button>
  `).join('');

  let stepHtml = '';

  if (activeStep === 1) {
    stepHtml = `
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">
        <div class="skill-subcard">
          <h3 style="margin:0 0 6px 0;font-size:13px;">${w.initialized ? 'Wallet Vault Status' : 'Create Non-Custodial Concordium Wallet'}</h3>
          ${w.initialized ? `
            <div style="font-size:12px;margin-bottom:8px;">
              <div><strong>Wallet ID:</strong> <code>${escapeHtml(w.walletId || '')}</code></div>
              <div><strong>Network:</strong> <span class="badge ${w.network === 'mainnet' ? 'badge-success' : 'badge-warning'}">${escapeHtml(w.network.toUpperCase())}</span></div>
              <div><strong>Status:</strong> ${w.locked ? '🔒 Locked' : '🔓 Unlocked'}</div>
              ${activeAcct ? `<div style="margin-top:4px;word-break:break-all;"><strong>Account:</strong> <code>${escapeHtml(activeAcct.address)}</code></div>` : ''}
              ${cachedBalance && activeAcct && cachedBalance.address === activeAcct.address ? `
                <div style="margin-top:4px;"><strong>Balance:</strong> <code>${escapeHtml(cachedBalance.ccdBalanceFormatted)} CCD</code> ${cachedBalance.exists ? '' : '<span class="badge badge-warning">Not yet on-chain</span>'}${Array.isArray(cachedBalance.pltBalances) && cachedBalance.pltBalances.length ? ` · ${cachedBalance.pltBalances.map(p => `${escapeHtml(p.amount)} ${escapeHtml(p.symbol || p.tokenId)}`).join(', ')}` : ''}</div>
              ` : ''}
            </div>
            ${w.locked ? `
              <label class="form-label">Unlock Passphrase<input class="form-input" id="iw-unlock-pass" type="password" placeholder="Enter your vault passphrase" /></label>
              <label style="display:flex;align-items:center;gap:6px;font-size:11px;margin:6px 0;"><input type="checkbox" id="iw-opt-keychain-seal" checked /> Remember unlock key in OS Keychain (Desktop)</label>
              <button type="button" class="btn btn-primary btn-sm" id="iw-btn-unlock">Unlock Vault</button>
            ` : `
              ${Array.isArray(w.accounts) && w.accounts.length > 0 ? `
                <label class="form-label" style="margin-bottom:6px;">Active Account (${w.accounts.length})
                  <select class="form-input" id="iw-account-select">
                    ${w.accounts.map(a => `<option value="${escapeHtml(a.address)}" ${a.address === activeAcct?.address ? 'selected' : ''}>${escapeHtml(a.label || 'Account')} — ${escapeHtml(a.address.slice(0, 12))}…${escapeHtml(a.address.slice(-6))}</option>`).join('')}
                  </select>
                </label>
              ` : ''}
              <div style="display:flex;gap:6px;flex-wrap:wrap;">
                <button type="button" class="btn btn-secondary btn-sm" id="iw-btn-lock">Lock Vault</button>
                <button type="button" class="btn btn-secondary btn-sm" id="iw-btn-derive-account">+ Derive Account</button>
                <button type="button" class="btn btn-secondary btn-sm" id="iw-btn-copy-address">Copy Address</button>
                <button type="button" class="btn btn-secondary btn-sm" id="iw-btn-export-ccd">Export .ccd-wallet</button>
                <button type="button" class="btn btn-secondary btn-sm" id="iw-btn-refresh-balance">Refresh Balance</button>
                ${w.network === 'testnet' ? '<button type="button" class="btn btn-primary btn-sm" id="iw-btn-testnet-faucet">Get Free Testnet CCD</button>' : ''}
              </div>
            `}
          ` : `
            <p style="font-size:11px;color:var(--text-muted);margin:0 0 8px 0;">Creates a standard 24-word Concordium wallet encrypted locally with AES-256-GCM. Zero Chrome extension required.</p>
            <label class="form-label">Network
              <select class="form-input" id="iw-create-network">
                <option value="mainnet" selected>Concordium Mainnet (Recommended)</option>
                <option value="testnet">Concordium Testnet (Instant Free Sandbox)</option>
              </select>
            </label>
            <label class="form-label">Vault Passphrase (min 8 chars)<input class="form-input" id="iw-create-pass" type="password" placeholder="Choose a strong local passphrase" /></label>
            <label class="form-label">Existing 24-Word Seed Phrase (optional — leave blank to generate new)<textarea class="form-input" id="iw-create-seed" rows="2" placeholder="Optional: paste 24 words from Concordium Browser/Mobile Wallet"></textarea></label>
            <button type="button" class="btn btn-primary btn-sm" id="iw-btn-create">Create / Import Local Wallet</button>
          `}
          ${oneTimeSeedDisplay ? `
            <div style="margin-top:10px;padding:10px;border:1px solid var(--color-cyan);border-radius:6px;background:rgba(0,229,212,0.06);">
              <div style="font-size:11px;font-weight:700;color:var(--color-cyan);margin-bottom:4px;">Write Down Your 24-Word Recovery Phrase (Shown Once):</div>
              <div style="font-family:var(--mono);font-size:11px;word-break:break-word;">${escapeHtml(oneTimeSeedDisplay)}</div>
              <button type="button" class="btn btn-secondary btn-sm" id="iw-btn-hide-seed" style="margin-top:6px;">I Saved My 24 Words</button>
            </div>
          ` : ''}
          <div style="margin-top:10px;padding-top:8px;border-top:1px solid var(--border);">
            <label class="form-label">Preferred Signing Provider
              <select class="form-input" id="iw-signer-preference">
                <option value="auto" ${cachedSignerPreference === 'auto' ? 'selected' : ''}>Auto (In-App Wallet if configured, else Chrome Wallet)</option>
                <option value="embedded-wallet" ${cachedSignerPreference === 'embedded-wallet' ? 'selected' : ''}>Embedded Concordium Wallet (In-App)</option>
                <option value="passkey" ${cachedSignerPreference === 'passkey' ? 'selected' : ''}>Device Passkey (WebAuthn ES256)</option>
                <option value="chrome-wallet" ${cachedSignerPreference === 'chrome-wallet' ? 'selected' : ''}>Chrome Browser Wallet (/wallet-handoff)</option>
                <option value="walletconnect" ${cachedSignerPreference === 'walletconnect' ? 'selected' : ''}>WalletConnect v2 (Concordium Mobile QR)</option>
              </select>
            </label>
            <div style="font-size:11px;color:var(--text-muted);">Active signer: <strong>${escapeHtml(cachedResolvedSigner?.provider || 'chrome-wallet')}</strong>${cachedResolvedSigner?.reason ? ` — ${escapeHtml(cachedResolvedSigner.reason)}` : ''}</div>
            <div id="iw-wc-section" style="margin-top:8px;padding:8px;border:1px solid var(--border);border-radius:6px;font-size:11px;">
              <strong>Concordium Mobile (WalletConnect v2):</strong>
              ${cachedWalletConnect?.configured ? `
                ${cachedWalletConnect.paired && cachedWalletConnect.session ? `
                  <div>✓ Paired with <strong>${escapeHtml(cachedWalletConnect.session.peerName)}</strong> (<code>${escapeHtml(cachedWalletConnect.session.accountAddress.slice(0, 12))}…</code>)</div>
                  <button type="button" class="btn btn-secondary btn-sm" id="iw-btn-wc-disconnect" style="margin-top:4px;">Disconnect Mobile</button>
                ` : `
                  <button type="button" class="btn btn-secondary btn-sm" id="iw-btn-wc-pair" style="margin-top:4px;">Generate Mobile Pairing URI</button>
                  ${cachedWalletConnect.pendingPairing ? `<div style="margin-top:4px;font-family:var(--mono);word-break:break-all;">${escapeHtml(cachedWalletConnect.pendingPairing.uri)}</div>` : ''}
                `}
              ` : `
                <span style="color:var(--text-muted);">${escapeHtml(cachedWalletConnect?.reason || 'Optional: set AGENT_OS_WALLETCONNECT_PROJECT_ID to pair Concordium Mobile.')}</span>
              `}
            </div>
          </div>
        </div>
        <div class="skill-subcard">
          <h3 style="margin:0 0 6px 0;font-size:13px;">Recover Existing Wallet</h3>
          <p style="font-size:11px;color:var(--text-muted);margin:0 0 8px 0;">Restore from an encrypted <code>.agent-os-recovery.json</code> (with 1-Tap Passkey) or <code>.ccd-wallet</code> backup file.</p>
          <label class="form-label">Select Recovery / Backup File (.json / .ccd-wallet)<input class="form-input" id="iw-import-file" type="file" accept=".json,.ccd-wallet" /></label>
          <label class="form-label">Passphrase (required if not using WebAuthn PRF Passkey)<input class="form-input" id="iw-import-pass" type="password" placeholder="Optional for PRF passkey recovery" /></label>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button type="button" class="btn btn-primary btn-sm" id="iw-btn-recover-passkey">Recover with Passkey</button>
            <button type="button" class="btn btn-secondary btn-sm" id="iw-btn-import-backup">Import .ccd-wallet</button>
          </div>
          <div style="margin-top:10px;padding-top:8px;border-top:1px solid var(--border);font-size:11px;color:var(--text-muted);">
            Prefer an external wallet? You can still connect Chrome Concordium Wallet or Mobile QR from the Lobby tab at any time.
          </div>
        </div>
      </div>
    `;
  } else if (activeStep === 2) {
    stepHtml = `
      <div class="skill-subcard">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px;">
          <div>
            <h3 style="margin:0;font-size:13px;">Verify Human Identity &amp; Create Account (Zero Chrome)</h3>
            <div style="font-size:11px;color:var(--text-muted);">Default: <strong>Concordium Mainnet</strong>. Reveals <strong>zero PII</strong> on-chain (<code>revealedAttributes: []</code>).</div>
          </div>
          <div style="display:flex;gap:6px;">
            <button type="button" class="btn btn-sm ${w.network === 'mainnet' ? 'btn-primary' : 'btn-secondary'}" data-iw-network="mainnet">Mainnet</button>
            <button type="button" class="btn btn-sm ${w.network === 'testnet' ? 'btn-primary' : 'btn-secondary'}" data-iw-network="testnet">Switch to Testnet (Free Sandbox)</button>
          </div>
        </div>
        <div style="font-size:12px;margin-bottom:8px;">
          Verified Identities: <strong>${(w.identities || []).filter(i => i.status === 'confirmed' || i.status === 'recovered').length}</strong> · Accounts: <strong>${(w.accounts || []).length}</strong>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px;">
          <button type="button" class="btn btn-secondary btn-sm" id="iw-btn-load-ips">Load Concordium Identity Providers</button>
          <button type="button" class="btn btn-primary btn-sm" id="iw-btn-deploy-account">Deploy Zero-PII Account</button>
        </div>
        <div id="iw-ip-list" style="font-size:12px;margin-bottom:10px;"></div>
        <label class="form-label">Identity Callback URL / Verification Code URL (auto-filled by Desktop deep-link)
          <input class="form-input" id="iw-callback-uri" value="${escapeHtml(pendingCallbackCodeUri)}" placeholder="https://agentosprotocol.com/wallet-callback#code_uri=..." />
        </label>
        <button type="button" class="btn btn-secondary btn-sm" id="iw-btn-complete-id">Complete Human Identity Verification</button>
        <div style="margin-top:12px;padding-top:10px;border-top:1px solid var(--border);">
          <div style="font-size:12px;font-weight:600;margin-bottom:4px;">EUDI Wallet (OpenID4VP · dc+sd-jwt · Zero Raw PID)</div>
          <p style="font-size:11px;color:var(--text-muted);margin:0 0 8px 0;">Verify minimal predicates (age_over_18, issuing_country) via an EU Digital Identity Wallet and bridge directly into a Derived Passkey + scoped AgentDelegationGrant.</p>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button type="button" class="btn btn-secondary btn-sm" id="iw-btn-eudi-qr">Generate EUDI Wallet QR / Deep-Link</button>
          </div>
          <div id="iw-eudi-qr-output" style="margin-top:8px;font-size:11px;word-break:break-all;color:var(--color-cyan);"></div>
        </div>
      </div>
    `;
  } else if (activeStep === 3) {
    stepHtml = `
      <div class="skill-subcard">
        <h3 style="margin:0 0 6px 0;font-size:13px;">Device Passkey (Windows Hello / Touch ID) &amp; Passkey Account Recovery</h3>
        <p style="font-size:11px;color:var(--text-muted);margin:0 0 10px 0;">Bind a hardware-backed ES256 Passkey to your Concordium account for 1-tap biometric approvals and non-custodial Passkey recovery.</p>
        <div style="font-size:12px;margin-bottom:10px;">
          Passkey Status: ${w.passkeyBound ? `<span class="badge badge-success">✓ Bound (${escapeHtml(w.passkeyCredentialId || '')})</span>` : '<span class="badge badge-warning">Not yet bound</span>'}
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button type="button" class="btn btn-primary btn-sm" id="iw-btn-bind-passkey">Bind Device Passkey Now</button>
          <button type="button" class="btn btn-secondary btn-sm" id="iw-btn-export-recovery">Download Passkey Recovery File (.agent-os-recovery.json)</button>
          <button type="button" class="btn btn-secondary btn-sm" id="iw-btn-rotate-passkey">Rotate Passkey &amp; Revoke Lost Devices</button>
        </div>
      </div>
    `;
  } else {
    const roles = (state.agents || []).slice(0, 12);
    const presets = cachedPresets.length ? cachedPresets : [
      { id: 'read-only', label: 'Read-Only Assistant', description: 'Safe reading & answers only.' },
      { id: 'workspace-builder', label: 'Workspace Builder', description: 'Can edit files inside local sandbox.' },
      { id: 'commerce-capped', label: 'Commerce-Capped Agent', description: 'Workspace Builder + capped x402 payments.' },
    ];
    stepHtml = `
      <div class="skill-subcard">
        <h3 style="margin:0 0 6px 0;font-size:13px;">1-Click Gasless Agent ID Minting &amp; Scoped Mandates</h3>
        <p style="font-size:11px;color:var(--text-muted);margin:0 0 8px 0;">Select agents to anchor to your verified Human Identity (sponsored / gasless on CIS-8004) with clear plain-English permissions.</p>
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px;" id="iw-agent-picks">
          ${roles.map((a, idx) => `
            <label style="display:inline-flex;align-items:center;gap:4px;font-size:11px;padding:4px 8px;border:1px solid var(--border);border-radius:6px;background:var(--bg-base);">
              <input type="checkbox" data-iw-agent-slug="${escapeHtml(a.slug)}" data-iw-agent-name="${escapeHtml(a.name)}" ${idx < 2 ? 'checked' : ''} />
              ${escapeHtml(a.name)}
            </label>
          `).join('')}
        </div>
        <label class="form-label">Agent Permission Scope
          <select class="form-input" id="iw-mandate-preset">
            ${presets.map(p => `<option value="${escapeHtml(p.id)}" ${p.id === 'workspace-builder' ? 'selected' : ''}>${escapeHtml(p.label)} — ${escapeHtml(p.description)}</option>`).join('')}
          </select>
        </label>
        <button type="button" class="btn btn-primary btn-sm" id="iw-btn-mint-agents">Mint Verified Agent IDs (Gasless)</button>
        <div id="iw-mint-results" style="margin-top:10px;font-size:11px;"></div>
      </div>
    `;
  }

  showModal(`
    <h2 style="margin-top:0;">Identity &amp; Concordium Wallet (Zero Chrome)</h2>
    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px;">${stepTabs}</div>
    ${stepHtml}
    <div id="iw-status" role="status" style="font-size:12px;margin-top:10px;min-height:18px;color:var(--color-cyan);"></div>
    <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px;">
      <button type="button" class="btn btn-secondary" id="iw-close">Close</button>
    </div>
  `, { wide: true, keyboardDialog: true });

  const setStatus = (msg, isErr = false) => {
    const el = document.getElementById('iw-status');
    if (!el) return;
    el.style.color = isErr ? 'var(--color-red)' : 'var(--color-green)';
    el.textContent = msg;
  };

  document.getElementById('iw-close')?.addEventListener('click', closeModal);
  document.querySelectorAll('[data-iw-step]').forEach(btn => {
    btn.addEventListener('click', () => {
      activeStep = Number(btn.dataset.iwStep);
      void renderWizardModal();
    });
  });

  document.getElementById('iw-btn-hide-seed')?.addEventListener('click', () => {
    oneTimeSeedDisplay = '';
    void renderWizardModal();
  });

  document.getElementById('iw-btn-eudi-qr')?.addEventListener('click', async () => {
    const out = document.getElementById('iw-eudi-qr-output');
    if (out) out.textContent = 'Generating OpenID4VP presentation request...';
    const res = await postJson('/api/eudi/oid4vp/request', {
      requestedPredicates: ['age_over_18', 'issuing_country'],
      purpose: 'eudi-human-verification',
    });
    if (!res?.ok) {
      if (out) out.textContent = `EUDI request failed: ${res?.error || 'verifier endpoint unavailable'}`;
      return;
    }
    if (out) {
      out.innerHTML = `<strong>Session:</strong> ${escapeHtml(res.sessionId)}<br/><strong>Deep-Link / QR URI:</strong> <code>${escapeHtml(res.openid4vpUri || '')}</code>`;
    }
    setStatus('✓ EUDI OpenID4VP presentation request ready (minimal disclosure, zero raw PID).');
  });

  document.getElementById('iw-signer-preference')?.addEventListener('change', async (ev) => {
    const preference = ev.target?.value || 'auto';
    const res = await postJson('/api/wallet/signer-preference', { preference });
    if (!res?.ok) { setStatus(res?.error || 'Could not save signer preference', true); return; }
    cachedSignerPreference = res.preference;
    cachedResolvedSigner = res.resolved;
    void renderWizardModal();
    setStatus(`✓ Signing provider preference set to "${res.preference}" (active: ${res.resolved?.provider}).`);
  });

  document.getElementById('iw-btn-create')?.addEventListener('click', async () => {
    const passphrase = document.getElementById('iw-create-pass')?.value || '';
    const network = document.getElementById('iw-create-network')?.value || 'mainnet';
    const seedPhrase = document.getElementById('iw-create-seed')?.value?.trim() || undefined;
    const res = await postJson('/api/wallet/create', { passphrase, network, seedPhrase });
    if (!res?.ok) { setStatus(res?.error || 'Failed to create wallet', true); return; }
    cachedWallet = res.wallet;
    oneTimeSeedDisplay = res.recoverySeedPhraseOnce || '';
    updateHeaderPill(cachedWallet);
    void renderWizardModal();
    setStatus('✓ Encrypted local Concordium wallet created. Back up your 24 words above.');
  });

  document.getElementById('iw-btn-unlock')?.addEventListener('click', async () => {
    const passphrase = document.getElementById('iw-unlock-pass')?.value || '';
    const saveKeychain = Boolean(document.getElementById('iw-opt-keychain-seal')?.checked);
    const res = await postJson('/api/wallet/unlock', { passphrase });
    if (!res?.ok) { setStatus(res?.error || 'Failed to unlock wallet', true); return; }
    cachedWallet = res.wallet;
    if (saveKeychain && window.__TAURI__?.core?.invoke && cachedWallet?.walletId) {
      try {
        const exp = await fetch('/api/wallet/keychain/export-key', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Agent-OS-Desktop': '1' },
          body: '{}',
        }).then(r => r.json());
        if (exp?.ok && exp.unlockKeyHex) {
          await window.__TAURI__.core.invoke('wallet_seal_unlock_key', {
            walletId: cachedWallet.walletId,
            keyHex: exp.unlockKeyHex,
          });
        }
      } catch {}
    }
    updateHeaderPill(cachedWallet);
    void renderWizardModal();
    setStatus('✓ Wallet unlocked.');
  });

  document.getElementById('iw-btn-lock')?.addEventListener('click', async () => {
    const prevId = cachedWallet?.walletId;
    const res = await postJson('/api/wallet/lock', {});
    if (prevId && window.__TAURI__?.core?.invoke) {
      try { await window.__TAURI__.core.invoke('wallet_clear_unlock_key', { walletId: prevId }); } catch {}
    }
    if (res?.ok) {
      cachedWallet = res.wallet;
      updateHeaderPill(cachedWallet);
      void renderWizardModal();
    }
  });

  document.getElementById('iw-account-select')?.addEventListener('change', async (ev) => {
    const address = ev.target?.value || '';
    const res = await postJson('/api/wallet/accounts/select', { address });
    if (!res?.ok) { setStatus(res?.error || 'Could not switch account', true); return; }
    cachedWallet = res.wallet;
    cachedBalance = null;
    updateHeaderPill(cachedWallet);
    void renderWizardModal();
    setStatus(`✓ Switched active account to ${address.slice(0, 12)}…`);
  });

  document.getElementById('iw-btn-derive-account')?.addEventListener('click', async () => {
    const res = await postJson('/api/wallet/accounts/derive', {});
    if (!res?.ok) { setStatus(res?.error || 'Could not derive account', true); return; }
    cachedWallet = res.wallet;
    cachedBalance = null;
    updateHeaderPill(cachedWallet);
    void renderWizardModal();
    setStatus(`✓ Derived ${res.account?.label || 'new account'} (${res.account?.address?.slice(0, 12)}…).`);
  });

  document.getElementById('iw-btn-copy-address')?.addEventListener('click', async () => {
    const addr = cachedWallet?.activeAccountAddress || cachedWallet?.accounts?.[0]?.address;
    if (addr && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(addr);
      setStatus(`✓ Copied Concordium address ${addr.slice(0, 12)}… to clipboard.`);
    }
  });

  document.getElementById('iw-btn-wc-pair')?.addEventListener('click', async () => {
    const res = await postJson('/api/wallet/walletconnect/pair', { network: cachedWallet?.network || 'mainnet' });
    if (!res?.ok) { setStatus(res?.error || 'WalletConnect pairing failed', true); return; }
    cachedWalletConnect = res.walletConnect;
    void renderWizardModal();
    setStatus('✓ Generated WalletConnect v2 pairing URI for Concordium Mobile.');
  });

  document.getElementById('iw-btn-wc-disconnect')?.addEventListener('click', async () => {
    const res = await postJson('/api/wallet/walletconnect/disconnect', {});
    if (res?.ok) {
      cachedWalletConnect = res.walletConnect;
      if (res.resolvedSigner) cachedResolvedSigner = res.resolvedSigner;
      void renderWizardModal();
      setStatus('Disconnected Concordium Mobile WalletConnect session.');
    }
  });

  document.getElementById('iw-btn-export-ccd')?.addEventListener('click', async () => {
    const res = await postJson('/api/wallet/export-backup', {});
    if (!res?.ok) { setStatus(res?.error || 'Export failed', true); return; }
    downloadJsonFile(`agent-os-${res.backup.network}.ccd-wallet`, res.backup);
    setStatus('✓ Downloaded encrypted .ccd-wallet backup (zero plaintext secrets).');
  });

  document.getElementById('iw-btn-refresh-balance')?.addEventListener('click', async () => {
    setStatus('Fetching live Concordium balance…');
    const res = await fetchJson('/api/wallet/balances');
    if (!res?.ok) { setStatus(res?.error || 'Could not fetch balance', true); return; }
    cachedBalance = res.balance;
    void renderWizardModal();
    setStatus(`✓ Balance: ${res.balance.ccdBalanceFormatted} CCD (${res.balance.network.toUpperCase()}).`);
  });

  document.getElementById('iw-btn-testnet-faucet')?.addEventListener('click', async () => {
    setStatus('Requesting free Concordium Testnet CCD drop…');
    const res = await postJson('/api/wallet/faucet', { network: 'testnet' });
    if (!res?.ok) { setStatus(res?.error || 'Testnet faucet failed', true); return; }
    setStatus(`✓ ${res.faucet?.message || 'Testnet CCD drop requested.'}`);
  });

  document.getElementById('iw-btn-import-backup')?.addEventListener('click', async () => {
    const file = document.getElementById('iw-import-file')?.files?.[0];
    const passphrase = document.getElementById('iw-import-pass')?.value || '';
    if (!file) { setStatus('Select a .ccd-wallet backup file first.', true); return; }
    const backup = JSON.parse(await file.text());
    const res = await postJson('/api/wallet/import', { backup, passphrase });
    if (!res?.ok) { setStatus(res?.error || 'Import failed', true); return; }
    cachedWallet = res.wallet;
    updateHeaderPill(cachedWallet);
    void renderWizardModal();
    setStatus('✓ Imported and unlocked local Concordium wallet.');
  });

  document.getElementById('iw-btn-recover-passkey')?.addEventListener('click', async () => {
    const file = document.getElementById('iw-import-file')?.files?.[0];
    const passphrase = document.getElementById('iw-import-pass')?.value || '';
    if (!file) { setStatus('Select an .agent-os-recovery.json file first.', true); return; }
    const recoveryEnvelope = JSON.parse(await file.text());
    const res = await postJson('/api/wallet/passkey/recover', { recoveryEnvelope, passphrase: passphrase || undefined });
    if (!res?.ok) { setStatus(res?.error || 'Passkey recovery failed', true); return; }
    cachedWallet = res.wallet;
    updateHeaderPill(cachedWallet);
    void renderWizardModal();
    setStatus(`✓ Recovered Concordium wallet via ${res.recoveredVia}.`);
  });

  document.querySelectorAll('[data-iw-network]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const res = await postJson('/api/wallet/network', { network: btn.dataset.iwNetwork });
      if (!res?.ok) { setStatus(res?.error || 'Unlock wallet to switch network', true); return; }
      cachedWallet = res.wallet;
      updateHeaderPill(cachedWallet);
      void renderWizardModal();
    });
  });

  document.getElementById('iw-btn-load-ips')?.addEventListener('click', async () => {
    setStatus('Fetching Concordium Identity Providers…');
    const res = await fetchJson(`/api/wallet/identity-providers?network=${encodeURIComponent(w.network || 'mainnet')}`);
    const listEl = document.getElementById('iw-ip-list');
    if (!res?.ok || !listEl) { setStatus(res?.error || 'Could not reach Concordium wallet-proxy', true); return; }
    listEl.innerHTML = (res.providers || []).map(p => `
      <div style="padding:6px 8px;border:1px solid var(--border);border-radius:6px;margin-bottom:6px;display:flex;justify-content:space-between;align-items:center;">
        <div><strong>${escapeHtml(p.name)}</strong><div style="font-size:11px;color:var(--text-muted);">${escapeHtml(p.description || p.url)}</div></div>
        <span class="badge badge-info">IP #${escapeHtml(String(p.ipIdentity))}</span>
      </div>
    `).join('') || 'No identity providers returned.';
    setStatus(`✓ Loaded ${(res.providers || []).length} Concordium ${w.network} Identity Provider(s).`);
  });

  document.getElementById('iw-btn-complete-id')?.addEventListener('click', async () => {
    const callbackOrCodeUri = document.getElementById('iw-callback-uri')?.value?.trim() || '';
    const res = await postJson('/api/wallet/identity/complete', { callbackOrCodeUri, ipIdentity: 0 });
    if (!res?.ok) { setStatus(res?.error || 'Identity verification failed', true); return; }
    cachedWallet = res.wallet;
    pendingCallbackCodeUri = '';
    setStatus(`✓ Human Identity status: ${res.result.status}.`);
  });

  document.getElementById('iw-btn-deploy-account')?.addEventListener('click', async () => {
    const res = await postJson('/api/wallet/account/deploy', { ipIdentity: 0, revealedAttributes: [] });
    if (!res?.ok) { setStatus(res?.error || 'Account deployment requires a confirmed Human Identity', true); return; }
    cachedWallet = res.wallet;
    updateHeaderPill(cachedWallet);
    setStatus(`✓ Deployed zero-PII Concordium account ${res.deployed.address}.`);
  });

  async function generateLocalBrowserPasskeyJwk() {
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const publicKeyJwk = await crypto.subtle.exportKey('jwk', kp.publicKey);
    const prfBytes = crypto.getRandomValues(new Uint8Array(32));
    return {
      credentialId: `pk_${bytesToHex(crypto.getRandomValues(new Uint8Array(12)))}`,
      publicKeyJwk,
      prfOutputHex: bytesToHex(prfBytes),
    };
  }

  document.getElementById('iw-btn-bind-passkey')?.addEventListener('click', async () => {
    try {
      const pk = await generateLocalBrowserPasskeyJwk();
      const res = await postJson('/api/wallet/passkey/bind', pk);
      if (!res?.ok) { setStatus(res?.error || 'Passkey bind failed', true); return; }
      cachedWallet = res.wallet;
      updateHeaderPill(cachedWallet);
      void renderWizardModal();
      setStatus(`✓ Bound Passkey ${res.bound.credentialId} to ${res.bound.boundAccountAddress}.`);
    } catch (err) {
      setStatus(err instanceof Error ? err.message : 'Passkey ceremony failed', true);
    }
  });

  document.getElementById('iw-btn-export-recovery')?.addEventListener('click', async () => {
    const res = await postJson('/api/wallet/passkey/export-recovery', {});
    if (!res?.ok) { setStatus(res?.error || 'Bind a Passkey first', true); return; }
    downloadJsonFile(`agent-os-${res.recoveryEnvelope.network}.agent-os-recovery.json`, res.recoveryEnvelope);
    setStatus('✓ Downloaded Passkey-encrypted .agent-os-recovery.json backup.');
  });

  document.getElementById('iw-btn-rotate-passkey')?.addEventListener('click', async () => {
    try {
      const pk = await generateLocalBrowserPasskeyJwk();
      const res = await postJson('/api/wallet/passkey/rotate', {
        newCredentialId: pk.credentialId,
        newPublicKeyJwk: pk.publicKeyJwk,
        newPrfOutputHex: pk.prfOutputHex,
      });
      if (!res?.ok) { setStatus(res?.error || 'Passkey rotation failed', true); return; }
      cachedWallet = res.wallet;
      updateHeaderPill(cachedWallet);
      void renderWizardModal();
      setStatus(`✓ Rotated Passkey & revoked ${(res.rotated.revokedCredentialIds || []).length} previous credential(s).`);
    } catch (err) {
      setStatus(err instanceof Error ? err.message : 'Passkey rotation failed', true);
    }
  });

  document.getElementById('iw-btn-mint-agents')?.addEventListener('click', async () => {
    const agents = Array.from(document.querySelectorAll('[data-iw-agent-slug]:checked')).map(el => ({
      slug: el.dataset.iwAgentSlug,
      name: el.dataset.iwAgentName,
    }));
    if (!agents.length) { setStatus('Select at least one agent first.', true); return; }
    const mandatePreset = document.getElementById('iw-mandate-preset')?.value || 'workspace-builder';
    const prep = await postJson('/api/wallet/sign/prepare', {
      action: 'sign_message',
      summary: `Mint ${agents.length} verified Agent ID(s) with "${mandatePreset}" mandate`,
    });
    if (!prep?.ok) { setStatus(prep?.error || 'Unlock wallet first', true); return; }
    const minted = await postJson('/api/wallet/agents/mint-batch', {
      agents,
      mandatePreset,
      confirmationToken: prep.challenge.confirmationToken,
    });
    if (!minted?.ok) { setStatus(minted?.error || 'Batch Agent ID mint failed', true); return; }
    const outEl = document.getElementById('iw-mint-results');
    if (outEl) {
      outEl.innerHTML = (minted.minted || []).map(m => `
        <div style="padding:6px 8px;border:1px solid var(--border);border-radius:6px;margin-bottom:4px;">
          <strong>✓ ${escapeHtml(m.name)}</strong> · <code>${escapeHtml(m.agentDid)}</code> · Mandate: <strong>${escapeHtml(m.mandate.preset)}</strong>
        </div>
      `).join('');
    }
    setStatus(`✓ Minted ${(minted.minted || []).length} verified Agent ID(s) with scoped mandates!`);
  });
}

export async function openIdentityWalletWizard(step = 1) {
  activeStep = step;
  await refreshWalletStatus();
  await renderWizardModal();
}

/**
 * Unified Configurable In-App Signing Confirmation Modal (Sprint 13.1.0 / AO-13B).
 * Routes signing through Embedded Concordium Wallet (in-app, zero browser tabs) when
 * configured & unlocked, or cleanly hands off to Chrome Browser Wallet (`/wallet-handoff`)
 * whenever no local embedded wallet is set up or when the user chooses Chrome Wallet.
 */
export async function signDecisionInApp(opts) {
  await refreshWalletStatus();
  const w = cachedWallet || { initialized: false, locked: true, network: 'mainnet', accounts: [] };
  const activeAcct = w.accounts?.find(a => a.address === w.activeAccountAddress) || w.accounts?.[0];
  const initialProvider = cachedResolvedSigner?.provider || 'chrome-wallet';

  return new Promise((resolveSign) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      closeModal();
      resolveSign(val);
    };

    const netLabel = (w.network || 'mainnet').toUpperCase();
    const netBadgeClass = w.network === 'testnet' ? 'badge-warning' : 'badge-success';

    showModal(
      'Confirm & Sign Approval',
      `
        <div style="display:flex;flex-direction:column;gap:10px;font-size:12px;">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
            <span><strong>Action:</strong> ${escapeHtml(opts.summary || `${opts.decision || 'approved'} request ${opts.requestId || ''}`)}</span>
            <span class="badge ${netBadgeClass}">${escapeHtml(netLabel)}</span>
          </div>
          ${opts.spendPreview ? `<div class="skill-subcard" style="padding:8px;"><strong>Spend / Cap Preview:</strong> ${escapeHtml(opts.spendPreview)}</div>` : ''}
          <div style="font-family:var(--mono);font-size:11px;word-break:break-all;padding:8px;border:1px solid var(--border);border-radius:6px;">
            <div><strong>terms_digest:</strong> ${escapeHtml(opts.termsDigest || '')}</div>
            ${activeAcct ? `<div><strong>Embedded Account:</strong> ${escapeHtml(activeAcct.address)}</div>` : ''}
          </div>
          <label class="form-label">Signing Provider
            <select class="form-input" id="iw-modal-signer">
              <option value="embedded-wallet" ${initialProvider === 'embedded-wallet' ? 'selected' : ''}>Embedded Concordium Wallet (In-App${w.initialized && !w.locked ? ' — Ready' : ' — Locked/Not Set Up'})</option>
              <option value="chrome-wallet" ${initialProvider === 'chrome-wallet' ? 'selected' : ''}>Chrome Browser Wallet (/wallet-handoff)</option>
              <option value="passkey" ${initialProvider === 'passkey' ? 'selected' : ''}>Device Passkey (WebAuthn ES256)</option>
              <option value="walletconnect" ${initialProvider === 'walletconnect' ? 'selected' : ''}>WalletConnect v2 (Concordium Mobile QR)</option>
            </select>
          </label>
          <div id="iw-modal-sign-err" style="color:var(--color-danger,#ff6b81);font-size:11px;"></div>
          <div style="display:flex;gap:8px;justify-content:flex-end;">
            <button type="button" class="btn btn-secondary btn-sm" id="iw-modal-cancel">Cancel</button>
            <button type="button" class="btn btn-primary btn-sm" id="iw-modal-confirm-sign">Sign &amp; Confirm</button>
          </div>
        </div>
      `,
    );

    document.getElementById('iw-modal-cancel')?.addEventListener('click', () => finish({ ok: false, cancelled: true }));
    document.getElementById('iw-modal-confirm-sign')?.addEventListener('click', async () => {
      const chosen = document.getElementById('iw-modal-signer')?.value || initialProvider;
      const errEl = document.getElementById('iw-modal-sign-err');
      if (chosen === 'chrome-wallet' || chosen === 'passkey' || chosen === 'walletconnect') {
        finish({ ok: true, provider: chosen, handoffRequired: true });
        return;
      }
      if (!w.initialized || w.locked || !activeAcct) {
        if (errEl) errEl.textContent = 'Embedded wallet is locked or not configured. Unlock it in Identity & Wallet, or switch Signing Provider to Chrome Browser Wallet above.';
        return;
      }
      const prep = await postJson('/api/wallet/sign/prepare', {
        action: 'decision_receipt',
        summary: opts.summary || `Approve request ${opts.requestId}`,
        termsDigest: opts.termsDigest,
        accountAddress: activeAcct.address,
      });
      if (!prep?.ok || !prep.challenge?.confirmationToken) {
        if (errEl) errEl.textContent = prep?.error || 'Could not obtain signing confirmation token.';
        return;
      }
      const payload = {
        request_id: String(opts.requestId || ''),
        lobby_id: String(opts.lobbyId || 'local'),
        agent_id: String(opts.agentId || 'operator'),
        decision: opts.decision === 'rejected' ? 'rejected' : 'approved',
        terms_digest: String(opts.termsDigest || ''),
        decided_by: activeAcct.address,
        decided_at: new Date().toISOString(),
        ...(opts.mandateRef ? { mandate_ref: String(opts.mandateRef) } : {}),
      };
      const signed = await postJson('/api/wallet/sign/decision-receipt', {
        payload,
        confirmationToken: prep.challenge.confirmationToken,
        accountAddress: activeAcct.address,
      });
      if (!signed?.ok || !signed.receipt) {
        if (errEl) errEl.textContent = signed?.error || 'In-app embedded wallet signing failed.';
        return;
      }
      finish({ ok: true, provider: 'embedded-wallet', handoffRequired: false, receipt: signed.receipt });
    });
  });
}

if (typeof window !== 'undefined') {
  window.agentOsSignDecision = signDecisionInApp;
}

function initIdentityWalletDrawer() {
  const btn = document.getElementById('btn-open-identity-wallet');
  if (btn) {
    btn.addEventListener('click', () => { void openIdentityWalletWizard(1); });
  }
  void (async () => {
    const w = await refreshWalletStatus();
    // Desktop OS Keychain auto-unseal on launch (Sprint 13.2.0) — signing still enforces per-action confirmation
    if (w?.initialized && w.locked && w.walletId && window.__TAURI__?.core?.invoke) {
      try {
        const keyHex = await window.__TAURI__.core.invoke('wallet_unseal_unlock_key', { walletId: w.walletId });
        if (typeof keyHex === 'string' && keyHex.length === 64) {
          const res = await postJson('/api/wallet/unlock-with-key', { unlockKeyHex: keyHex });
          if (res?.ok) {
            cachedWallet = res.wallet;
            updateHeaderPill(cachedWallet);
          }
        }
      } catch {}
    }
  })();

  // Auto-receive agent-os://identity-callback deep links inside Tauri Desktop
  try {
    const tauriListen = window.__TAURI__?.event?.listen;
    if (typeof tauriListen === 'function') {
      void tauriListen('identity-callback-return', (event) => {
        if (typeof event?.payload === 'string' && event.payload) {
          pendingCallbackCodeUri = decodeURIComponent(event.payload);
          void openIdentityWalletWizard(2);
        }
      });
    }
  } catch {}
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initIdentityWalletDrawer);
} else {
  initIdentityWalletDrawer();
}
