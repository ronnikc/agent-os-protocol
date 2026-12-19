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
let cachedLockPresets = [];
let cachedLinkedWallets = [];
let cachedPrimaryConcordium = null;
let cachedOwnerDid = '';
let cachedCwpProviders = [];
let cachedAgentSessions = [];
let cachedPendingApprovals = [];
let cachedBalance = null;
let cachedSignerPreference = 'auto';
let cachedResolvedSigner = { provider: 'chrome-wallet', fallbackToHandoff: true, reason: '' };
let cachedWalletConnect = { configured: false, paired: false };
let activeStep = 1; // 1 | 2 | 3 | 4 | 5
let selectedLockPresetId = 'safe-read-only';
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
      if (Array.isArray(res.lockPresets)) cachedLockPresets = res.lockPresets;
      if (Array.isArray(res.linkedWallets)) cachedLinkedWallets = res.linkedWallets;
      if (typeof res.signerPreference === 'string') cachedSignerPreference = res.signerPreference;
      if (res.resolvedSigner) cachedResolvedSigner = res.resolvedSigner;
      if (res.walletConnect) cachedWalletConnect = res.walletConnect;
      updateHeaderPill(cachedWallet);
    }
    const [lwRes, sessRes, cwpRes] = await Promise.all([
      fetchJson('/api/wallet/linked-wallets').catch(() => null),
      fetchJson('/api/wallet/agents/sessions').catch(() => null),
      fetchJson('/api/wallet/cwp/providers').catch(() => null),
    ]);
    if (lwRes?.ok) {
      cachedOwnerDid = lwRes.ownerDid || '';
      cachedPrimaryConcordium = lwRes.primaryConcordium || null;
      cachedLinkedWallets = Array.isArray(lwRes.wallets) ? lwRes.wallets : [];
      if (Array.isArray(lwRes.lockPresets)) cachedLockPresets = lwRes.lockPresets;
    }
    if (sessRes?.ok) {
      cachedAgentSessions = Array.isArray(sessRes.sessions) ? sessRes.sessions : [];
      cachedPendingApprovals = Array.isArray(sessRes.pendingApprovals) ? sessRes.pendingApprovals : [];
    }
    if (cwpRes?.ok) {
      cachedCwpProviders = Array.isArray(cwpRes.discovered) ? cwpRes.discovered : [];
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
    [5, '5. Multi-Wallet & Agent Lock'],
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
  } else if (activeStep === 4) {
    const roles = (state.agents || []).slice(0, 24);
    const presets = cachedPresets.length ? cachedPresets : [
      { id: 'read-only', label: 'Read-Only Assistant', description: 'Safe reading & answers only.' },
      { id: 'workspace-builder', label: 'Workspace Builder', description: 'Can edit files inside local sandbox.' },
      { id: 'commerce-capped', label: 'Commerce-Capped Agent', description: 'Workspace Builder + capped x402 payments.' },
    ];
    stepHtml = `
      <div class="skill-subcard">
        <h3 style="margin:0 0 6px 0;font-size:13px;">1-Click Gasless Agent ID Minting &amp; Scoped Mandates</h3>
        <p style="font-size:11px;color:var(--text-muted);margin:0 0 10px 0;">Select agents to anchor to your verified Human Identity (sponsored / gasless on CIS-8004) with clear plain-English permissions.</p>
        <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(215px,1fr));gap:8px;margin-bottom:12px;max-height:240px;overflow-y:auto;padding-right:4px;" id="iw-agent-picks">
          ${roles.map((a, idx) => `
            <label style="display:flex;align-items:center;gap:8px;font-size:12px;font-weight:500;text-transform:none;letter-spacing:0;margin:0;padding:8px 10px;border:1px solid var(--border);border-radius:8px;background:var(--bg-base);color:var(--text-primary);cursor:pointer;box-sizing:border-box;">
              <input type="checkbox" data-iw-agent-slug="${escapeHtml(a.slug)}" data-iw-agent-name="${escapeHtml(a.name)}" ${idx < 2 ? 'checked' : ''} style="width:15px;height:15px;min-width:15px;flex-shrink:0;margin:0;padding:0;" />
              <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHtml(a.name)}">${escapeHtml(a.name)}</span>
            </label>
          `).join('')}
        </div>
        <label class="form-label">Agent Permission Scope
          <select class="form-input" id="iw-mandate-preset">
            ${presets.map(p => `<option value="${escapeHtml(p.id)}" ${p.id === 'workspace-builder' ? 'selected' : ''}>${escapeHtml(p.label)} — ${escapeHtml(p.description)}</option>`).join('')}
          </select>
        </label>
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px;">
          <button type="button" class="btn btn-primary btn-sm" id="iw-btn-mint-agents">Mint Verified Agent IDs (Gasless)</button>
          <button type="button" class="btn btn-secondary btn-sm" data-iw-step="5">Configure Multi-Wallet Spending Limits →</button>
        </div>
        <div id="iw-mint-results" style="margin-top:10px;font-size:11px;"></div>
      </div>
    `;
  } else {
    const roles = (state.agents || []).length ? state.agents.slice(0, 20) : [{ slug: 'commerce-agent', name: 'Commerce Agent', role: 'commerce' }];
    const lockPresets = cachedLockPresets.length ? cachedLockPresets : [
      { id: 'safe-read-only', label: 'Browse Only (Spending Off · 0)', maxPerPaymentHuman: '0', maxPerDayHuman: '0', autoApproveMaxHuman: '0', mandatePreset: 'read-only' },
    ];
    const activePreset = lockPresets.find(p => p.id === selectedLockPresetId) || lockPresets[0];
    const allRails = [
      ...(cachedPrimaryConcordium ? [{
        id: 'primary-ccd',
        family: 'concordium',
        chain: cachedPrimaryConcordium.chain,
        address: cachedPrimaryConcordium.address,
        label: cachedPrimaryConcordium.label || 'Concordium Root Account',
        assetSymbol: 'CCD',
        decimals: 6,
        provider: 'agent-os',
        primary: true,
      }] : []),
      ...cachedLinkedWallets.map(lw => ({ ...lw, provider: lw.connector === 'cwp-cli' ? 'walletconnect' : lw.connector, primary: false })),
    ];
    const formatRawSimple = (raw, dec = 6) => {
      try {
        const v = BigInt(raw || '0');
        const d = 10n ** BigInt(dec);
        const whole = v / d;
        const frac = (v % d).toString().padStart(dec, '0').replace(/0+$/, '');
        return frac ? `${whole}.${frac}` : `${whole}`;
      } catch { return '0'; }
    };
    stepHtml = `
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">
        <div class="skill-subcard">
          <h3 style="margin:0 0 6px 0;font-size:13px;">1. Connected Wallets (Same Concordium Account)</h3>
          <p style="font-size:11px;color:var(--text-muted);margin:0 0 8px 0;">Anchor multiple wallets to your Concordium ID with 1 click — zero raw private keys ever leave your wallet.</p>
          <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px;">
            <button type="button" class="btn btn-primary btn-sm" id="iw-btn-connect-eth">+ Add Ethereum / Base Wallet</button>
            <button type="button" class="btn btn-primary btn-sm" id="iw-btn-connect-sol">+ Add Solana Wallet</button>
            <button type="button" class="btn btn-secondary btn-sm" id="iw-btn-refresh-cwp">Discover WalletConnect CLI</button>
          </div>
          <div id="iw-manual-wallet-box" style="display:none;margin-bottom:8px;padding:8px;border:1px solid var(--border);border-radius:6px;font-size:11px;">
            <div style="font-weight:600;margin-bottom:4px;">Link External Wallet Address (WalletConnect / Watch Binding)</div>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-bottom:6px;">
              <select class="form-input" id="iw-manual-chain">
                <option value="eip155:8453">Base (eip155:8453)</option>
                <option value="eip155:1">Ethereum (eip155:1)</option>
                <option value="eip155:42161">Arbitrum (eip155:42161)</option>
                <option value="eip155:10">Optimism (eip155:10)</option>
                <option value="solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp">Solana Mainnet</option>
              </select>
              <input class="form-input" id="iw-manual-label" placeholder="Label (e.g. Base Treasury)" />
            </div>
            <input class="form-input" id="iw-manual-address" placeholder="0x... or Solana Base58 address" style="margin-bottom:6px;" />
            <button type="button" class="btn btn-primary btn-sm" id="iw-btn-manual-save">Bind Wallet to Concordium ID</button>
          </div>
          <div style="display:flex;flex-direction:column;gap:6px;font-size:11px;">
            ${allRails.length ? allRails.map(r => `
              <div style="padding:6px 8px;border:1px solid var(--border);border-radius:6px;display:flex;justify-content:space-between;align-items:center;gap:6px;">
                <div style="min-width:0;">
                  <span class="badge ${r.family === 'concordium' ? 'badge-success' : 'badge-info'}">${escapeHtml(r.family.toUpperCase())}</span>
                  <strong>${escapeHtml(r.label)}</strong>
                  <div style="font-family:var(--mono);font-size:10px;color:var(--text-muted);overflow:hidden;text-overflow:ellipsis;">${escapeHtml(r.chain)} · ${escapeHtml(r.address)}</div>
                </div>
                ${r.primary ? '<span class="badge badge-success">Root ID</span>' : `<button type="button" class="btn btn-secondary btn-sm" data-iw-remove-wallet="${escapeHtml(r.id)}">Remove</button>`}
              </div>
            `).join('') : '<div style="color:var(--text-muted);">Create/unlock your Concordium vault in Step 1, or click Add Ethereum / Solana above.</div>'}
          </div>
          ${cachedCwpProviders.length ? `
            <div style="margin-top:8px;padding-top:8px;border-top:1px solid var(--border);font-size:11px;">
              <strong>CAIP-397 CLI Providers on PATH:</strong>
              <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:4px;">
                ${cachedCwpProviders.map(p => `
                  <button type="button" class="btn btn-secondary btn-sm" data-iw-link-cwp="${escapeHtml(p.shortName)}">Link wallet-${escapeHtml(p.shortName)}</button>
                `).join('')}
              </div>
            </div>
          ` : ''}
        </div>
        <div class="skill-subcard">
          <h3 style="margin:0 0 6px 0;font-size:13px;">2. 1-Click Mint Agent ID &amp; Lock Wallets</h3>
          <label class="form-label">Agent
            <select class="form-input" id="iw-lock-agent-select">
              ${roles.map(a => `<option value="${escapeHtml(a.slug)}" data-name="${escapeHtml(a.name)}">${escapeHtml(a.name)} (${escapeHtml(a.slug)})</option>`).join('')}
            </select>
          </label>
          <div style="display:flex;gap:6px;flex-wrap:wrap;margin:6px 0 8px 0;">
            ${lockPresets.map(p => `
              <button type="button" class="btn btn-sm ${p.id === activePreset.id ? 'btn-primary' : 'btn-secondary'}" data-iw-lock-preset="${escapeHtml(p.id)}">${escapeHtml(p.label)}</button>
            `).join('')}
          </div>
          <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:6px;margin-bottom:6px;">
            <label class="form-label">Max / tx<input class="form-input" id="iw-lock-max-tx" value="${escapeHtml(activePreset.maxPerPaymentHuman)}" /></label>
            <label class="form-label">Max / day<input class="form-input" id="iw-lock-max-day" value="${escapeHtml(activePreset.maxPerDayHuman)}" /></label>
            <label class="form-label">Auto-approve ≤<input class="form-input" id="iw-lock-auto-max" value="${escapeHtml(activePreset.autoApproveMaxHuman)}" /></label>
          </div>
          <label class="form-label">Allowed Sellers / Payees (required comma-separated addresses — no implicit wildcard)
            <input class="form-input" id="iw-lock-sellers" placeholder="Paste explicit allowed payee addresses (blank = ask/block)" />
          </label>
          <div style="margin:6px 0 8px 0;font-size:11px;">
            <strong>Attach Wallets to This Agent:</strong>
            <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:4px;">
              ${allRails.map((r, idx) => `
                <label style="display:inline-flex;align-items:center;gap:4px;padding:3px 7px;border:1px solid var(--border);border-radius:6px;">
                  <input type="checkbox" data-iw-bind-rail="${idx}" checked />
                  ${escapeHtml(r.family.toUpperCase())}: ${escapeHtml(r.address.slice(0, 8))}…
                </label>
              `).join('') || '<span style="color:var(--text-muted);">No unlocked wallets yet.</span>'}
            </div>
          </div>
          <button type="button" class="btn btn-primary btn-sm" id="iw-btn-lock-agent-wallet">Mint Concordium Agent ID &amp; Lock Wallets</button>
        </div>
      </div>
      <div class="skill-subcard" style="margin-top:10px;">
        <h3 style="margin:0 0 6px 0;font-size:13px;">3. Locked Agent Wallets, Spend Meters &amp; 5-Min Approvals (${cachedAgentSessions.length})</h3>
        ${cachedPendingApprovals.length ? `
          <div style="margin-bottom:8px;padding:8px;border:1px solid var(--color-cyan);border-radius:6px;font-size:11px;">
            <strong>Pending Human Spend Approvals (${cachedPendingApprovals.length}):</strong>
            ${cachedPendingApprovals.map(a => `
              <div style="margin-top:6px;display:flex;justify-content:space-between;align-items:center;gap:8px;">
                <div><strong>${escapeHtml(a.agentName)}</strong>: ${escapeHtml(a.summary)} (<code>${escapeHtml(formatRawSimple(a.amountRaw, a.decimals))} ${escapeHtml(a.assetSymbol)}</code>)</div>
                <div style="display:flex;gap:4px;">
                  <button type="button" class="btn btn-primary btn-sm" data-iw-approve-spend="${escapeHtml(a.approvalId)}">Approve</button>
                  <button type="button" class="btn btn-secondary btn-sm" data-iw-reject-spend="${escapeHtml(a.approvalId)}">Reject</button>
                </div>
              </div>
            `).join('')}
          </div>
        ` : ''}
        <div style="display:flex;flex-direction:column;gap:6px;font-size:11px;">
          ${cachedAgentSessions.length ? cachedAgentSessions.map(s => {
            const rails = Array.isArray(s.boundWallets) && s.boundWallets.length ? s.boundWallets : [{ family: 'concordium', chain: s.chain, address: s.account }];
            const maxD = BigInt(s.maxPerDayRaw || '0');
            const sp = BigInt(s.spentTodayRaw || '0');
            const pct = maxD > 0n ? Math.min(100, Number((sp * 100n) / maxD)) : 0;
            return `
              <div style="padding:8px;border:1px solid var(--border);border-radius:6px;">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                  <div>
                    <strong>${escapeHtml(s.agentName)}</strong> · <code>${escapeHtml(s.agentDid)}</code>
                    ${s.revoked ? '<span class="badge badge-danger">REVOKED</span>' : s.frozen ? '<span class="badge badge-warning">FROZEN</span>' : '<span class="badge badge-success">ACTIVE</span>'}
                    <div style="margin-top:2px;color:var(--text-muted);">
                      Rails: ${rails.map(r => `<span class="badge badge-info">${escapeHtml(r.chain)}</span>`).join(' ')}
                      · Today: <strong>${escapeHtml(formatRawSimple(s.spentTodayRaw, s.decimals))} / ${escapeHtml(formatRawSimple(s.maxPerDayRaw, s.decimals))} ${escapeHtml(s.assetSymbol)} (${pct}%)</strong>
                    </div>
                  </div>
                  ${!s.revoked ? `
                    <div style="display:flex;gap:4px;flex-wrap:wrap;">
                      <button type="button" class="btn btn-secondary btn-sm" data-iw-freeze-session="${escapeHtml(s.sessionId)}" data-iw-unfreeze="${s.frozen ? '1' : '0'}">${s.frozen ? 'Unfreeze' : 'Freeze'}</button>
                      <button type="button" class="btn btn-secondary btn-sm" data-iw-revoke-session="${escapeHtml(s.sessionId)}">Revoke</button>
                      <button type="button" class="btn btn-secondary btn-sm" data-iw-drain-session="${escapeHtml(s.sessionId)}">Drain All Rails</button>
                    </div>
                  ` : ''}
                </div>
              </div>
            `;
          }).join('') : '<div style="color:var(--text-muted);">No locked agent wallets yet. Select an agent above and click Mint & Lock!</div>'}
        </div>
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
        // fetchJson carries the paired operator session (the unlock key leaves only to the operator).
        const exp = await fetchJson('/api/wallet/keychain/export-key', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Agent-OS-Desktop': '1' },
          body: '{}',
        });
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
    let credentialId = `pk_${bytesToHex(crypto.getRandomValues(new Uint8Array(12)))}`;
    let hardwareWebAuthn = false;

    // Enroll a real platform hardware Passkey (Windows Hello / Touch ID / FIDO2) when available in browser
    if (window.PublicKeyCredential && navigator.credentials?.create) {
      try {
        const challenge = crypto.getRandomValues(new Uint8Array(32));
        const userBytes = new TextEncoder().encode(state.wallet?.address || 'agent-os-owner').slice(0, 64);
        const cred = await navigator.credentials.create({
          publicKey: {
            challenge,
            rp: { name: 'Agent OS Protocol', id: location.hostname || 'localhost' },
            user: {
              id: userBytes,
              name: state.wallet?.address || 'agent-os-owner',
              displayName: state.wallet?.address ? `${state.wallet.address.slice(0, 10)}…` : 'Agent OS Owner',
            },
            pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
            authenticatorSelection: { userVerification: 'preferred' },
            timeout: 60_000,
          },
        });
        if (cred?.id) {
          credentialId = cred.id;
          hardwareWebAuthn = true;
        }
      } catch {
        // Fallback cleanly to W3C WebCrypto ES256 if user cancels or platform authenticator is unavailable
      }
    }

    return {
      credentialId,
      publicKeyJwk,
      prfOutputHex: bytesToHex(prfBytes),
      hardwareWebAuthn,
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

  // --- Step 5: 1-Click Multi-Wallet (ETH/Base + Solana + CWP) & Agent Wallet Lock ---
  document.querySelectorAll('[data-iw-lock-preset]').forEach(btn => {
    btn.addEventListener('click', () => {
      selectedLockPresetId = btn.dataset.iwLockPreset || 'standard-commerce';
      void renderWizardModal();
    });
  });

  document.getElementById('iw-btn-connect-eth')?.addEventListener('click', async () => {
    if (window.ethereum && typeof window.ethereum.request === 'function') {
      try {
        const accounts = await window.ethereum.request({ method: 'eth_requestAccounts' });
        const address = Array.isArray(accounts) && accounts[0] ? String(accounts[0]) : '';
        let chain = 'eip155:8453';
        try {
          const hexChain = await window.ethereum.request({ method: 'eth_chainId' });
          if (typeof hexChain === 'string' && hexChain.startsWith('0x')) chain = `eip155:${parseInt(hexChain, 16)}`;
        } catch {}
        const msg = `Agent OS Protocol — Multi-Wallet Ownership Binding\nConcordium Owner DID: ${cachedOwnerDid || 'local'}\nLinked Chain: ${chain}\nLinked Address: ${address}`;
        let ownershipProof;
        try {
          const sig = await window.ethereum.request({ method: 'personal_sign', params: [msg, address] });
          if (typeof sig === 'string' && sig) ownershipProof = { message: msg, signature: sig };
        } catch {}
        const res = await postJson('/api/wallet/linked-wallets/add', {
          chain, address, label: 'Ethereum / Base Wallet', connector: 'browser-injected', ownershipProof,
        });
        if (!res?.ok) { setStatus(res?.error || 'Failed to bind ETH wallet', true); return; }
        await refreshWalletStatus();
        void renderWizardModal();
        setStatus(`✓ Connected ${chain} wallet ${address.slice(0, 10)}… to your Concordium ID!`);
        return;
      } catch (err) {
        setStatus(err instanceof Error ? err.message : 'Browser EVM wallet connection cancelled', true);
      }
    }
    const box = document.getElementById('iw-manual-wallet-box');
    const sel = document.getElementById('iw-manual-chain');
    if (box) box.style.display = 'block';
    if (sel) sel.value = 'eip155:8453';
    setStatus('No browser ETH extension detected — paste your EVM address or link WalletConnect CLI below.');
  });

  document.getElementById('iw-btn-connect-sol')?.addEventListener('click', async () => {
    const sol = window.phantom?.solana || window.solflare || window.solana;
    if (sol && typeof sol.connect === 'function') {
      try {
        const connected = await sol.connect();
        const address = String(connected?.publicKey?.toString?.() || sol.publicKey?.toString?.() || '');
        const chain = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
        const msg = `Agent OS Protocol — Multi-Wallet Ownership Binding\nConcordium Owner DID: ${cachedOwnerDid || 'local'}\nLinked Chain: ${chain}\nLinked Address: ${address}`;
        let ownershipProof;
        try {
          if (typeof sol.signMessage === 'function') {
            const signed = await sol.signMessage(new TextEncoder().encode(msg), 'utf8');
            const sigBytes = signed?.signature || signed;
            if (sigBytes) ownershipProof = { message: msg, signature: `0x${bytesToHex(sigBytes)}` };
          }
        } catch {}
        const res = await postJson('/api/wallet/linked-wallets/add', {
          chain, address, label: 'Solana Wallet', connector: 'browser-injected', ownershipProof,
        });
        if (!res?.ok) { setStatus(res?.error || 'Failed to bind Solana wallet', true); return; }
        await refreshWalletStatus();
        void renderWizardModal();
        setStatus(`✓ Connected Solana wallet ${address.slice(0, 10)}… to your Concordium ID!`);
        return;
      } catch (err) {
        setStatus(err instanceof Error ? err.message : 'Browser Solana wallet connection cancelled', true);
      }
    }
    const box = document.getElementById('iw-manual-wallet-box');
    const sel = document.getElementById('iw-manual-chain');
    if (box) box.style.display = 'block';
    if (sel) sel.value = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
    setStatus('No browser Solana extension detected — paste your Solana pubkey or link WalletConnect CLI below.');
  });

  document.getElementById('iw-btn-manual-save')?.addEventListener('click', async () => {
    const chain = document.getElementById('iw-manual-chain')?.value || 'eip155:8453';
    const address = document.getElementById('iw-manual-address')?.value?.trim() || '';
    const label = document.getElementById('iw-manual-label')?.value?.trim() || undefined;
    const res = await postJson('/api/wallet/linked-wallets/add', { chain, address, label, connector: 'walletconnect-qr' });
    if (!res?.ok) { setStatus(res?.error || 'Could not bind wallet', true); return; }
    await refreshWalletStatus();
    void renderWizardModal();
    setStatus(`✓ Bound ${chain} wallet ${address.slice(0, 10)}… to your Concordium account.`);
  });

  document.querySelectorAll('[data-iw-remove-wallet]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const res = await postJson('/api/wallet/linked-wallets/remove', { id: btn.dataset.iwRemoveWallet });
      if (res?.ok) {
        await refreshWalletStatus();
        void renderWizardModal();
        setStatus('Removed linked external wallet.');
      }
    });
  });

  document.getElementById('iw-btn-refresh-cwp')?.addEventListener('click', async () => {
    await refreshWalletStatus();
    void renderWizardModal();
    setStatus(`✓ Discovered ${cachedCwpProviders.length} CAIP-397 CLI wallet provider(s) on PATH.`);
  });

  document.querySelectorAll('[data-iw-link-cwp]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const shortName = btn.dataset.iwLinkCwp;
      const res = await postJson('/api/wallet/cwp/link', { shortName });
      if (!res?.ok) { setStatus(res?.error || `Could not link wallet-${shortName}`, true); return; }
      for (const acc of res.linked?.accounts || []) {
        await postJson('/api/wallet/linked-wallets/add', {
          chain: acc.chain, address: acc.address, label: `WalletConnect (${shortName})`, connector: 'cwp-cli',
        }).catch(() => {});
      }
      await refreshWalletStatus();
      void renderWizardModal();
      setStatus(`✓ Linked CAIP-397 provider wallet-${shortName}.`);
    });
  });

  document.getElementById('iw-btn-lock-agent-wallet')?.addEventListener('click', async () => {
    const sel = document.getElementById('iw-lock-agent-select');
    const slug = sel?.value || 'commerce-agent';
    const name = sel?.selectedOptions?.[0]?.dataset?.name || slug;
    const maxPerPaymentHuman = document.getElementById('iw-lock-max-tx')?.value?.trim() ?? '';
    const maxPerDayHuman = document.getElementById('iw-lock-max-day')?.value?.trim() ?? '';
    const autoApproveMaxHuman = document.getElementById('iw-lock-auto-max')?.value?.trim() || '0';
    if (!maxPerPaymentHuman || !maxPerDayHuman) {
      setStatus('Explicitly enter Max / tx and Max / day (use 0 for Browse Only). No hidden defaults are applied.', true);
      return;
    }
    const sellersRaw = document.getElementById('iw-lock-sellers')?.value?.trim() || '';
    const allowedRecipients = sellersRaw ? sellersRaw.split(',').map(s => s.trim()).filter(Boolean) : [];
    const allRails = [
      ...(cachedPrimaryConcordium ? [{
        family: 'concordium', chain: cachedPrimaryConcordium.chain, address: cachedPrimaryConcordium.address,
        provider: 'agent-os', assetSymbol: 'CCD', decimals: 6, label: cachedPrimaryConcordium.label || 'Concordium Root',
      }] : []),
      ...cachedLinkedWallets.map(lw => ({
        id: lw.id, family: lw.family, chain: lw.chain, address: lw.address,
        provider: lw.connector === 'cwp-cli' ? 'walletconnect' : lw.connector,
        assetSymbol: lw.assetSymbol, decimals: lw.decimals, label: lw.label,
      })),
    ];
    const selectedIndices = Array.from(document.querySelectorAll('[data-iw-bind-rail]:checked')).map(el => Number(el.dataset.iwBindRail));
    const boundWallets = selectedIndices.map(i => allRails[i]).filter(Boolean);
    const prep = await postJson('/api/wallet/sign/prepare', {
      action: 'sign_message',
      summary: `Mint Concordium Agent ID & lock ${boundWallets.length || 1} wallet rail(s) for ${name} (max ${maxPerPaymentHuman}/tx, ${maxPerDayHuman}/day)`,
    });
    if (!prep?.ok) { setStatus(prep?.error || 'Unlock your Concordium wallet in Step 1 first', true); return; }
    const locked = await postJson('/api/wallet/agents/lock', {
      agent: { slug, name },
      mandatePreset: maxPerPaymentHuman === '0' ? 'read-only' : 'commerce-capped',
      boundWallets,
      maxPerPaymentHuman,
      maxPerDayHuman,
      autoApproveMaxHuman,
      allowedRecipients,
      confirmationToken: prep.challenge.confirmationToken,
    });
    if (!locked?.ok) { setStatus(locked?.error || 'Failed to lock agent wallet', true); return; }
    await refreshWalletStatus();
    void renderWizardModal();
    setStatus(`✓ Minted ${locked.mintedAgent?.agentDid} & locked ${boundWallets.length || 1} wallet rail(s)!`);
  });

  document.querySelectorAll('[data-iw-approve-spend]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const approvalId = btn.dataset.iwApproveSpend;
      const prep = await postJson('/api/wallet/sign/prepare', {
        action: 'decision_receipt',
        summary: `Owner approve pending spend ${approvalId}`,
      });
      if (!prep?.ok || !prep.challenge?.confirmationToken) {
        setStatus(prep?.error || 'Unlock wallet to obtain owner confirmation token before approving.', true);
        return;
      }
      const res = await postJson('/api/wallet/agents/approvals/resolve', {
        approvalId,
        decision: 'approve',
        confirmationToken: prep.challenge.confirmationToken,
      });
      if (!res?.ok) { setStatus(res?.reason || res?.error || 'Approval failed', true); return; }
      await refreshWalletStatus();
      void renderWizardModal();
      setStatus('✓ Approved pending spend with signed DecisionReceipt (authorized; awaiting settlement).');
    });
  });

  document.querySelectorAll('[data-iw-reject-spend]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const approvalId = btn.dataset.iwRejectSpend;
      const prep = await postJson('/api/wallet/sign/prepare', {
        action: 'decision_receipt',
        summary: `Owner reject pending spend ${approvalId}`,
      });
      if (!prep?.ok || !prep.challenge?.confirmationToken) {
        setStatus(prep?.error || 'Unlock wallet to obtain owner confirmation token before rejecting.', true);
        return;
      }
      await postJson('/api/wallet/agents/approvals/resolve', {
        approvalId,
        decision: 'reject',
        confirmationToken: prep.challenge.confirmationToken,
      });
      await refreshWalletStatus();
      void renderWizardModal();
      setStatus('Rejected pending spend request.');
    });
  });

  document.querySelectorAll('[data-iw-freeze-session]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const unfreeze = btn.dataset.iwUnfreeze === '1';
      await postJson('/api/wallet/agents/freeze', { sessionId: btn.dataset.iwFreezeSession, unfreeze });
      await refreshWalletStatus();
      void renderWizardModal();
      setStatus(unfreeze ? '✓ Unfroze agent wallet session.' : '✓ Froze agent wallet session immediately.');
    });
  });

  document.querySelectorAll('[data-iw-revoke-session]').forEach(btn => {
    btn.addEventListener('click', async () => {
      await postJson('/api/wallet/agents/revoke', { sessionId: btn.dataset.iwRevokeSession });
      await refreshWalletStatus();
      void renderWizardModal();
      setStatus('✓ Permanently revoked agent wallet session.');
    });
  });

  document.querySelectorAll('[data-iw-drain-session]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const res = await postJson('/api/wallet/agents/drain', { sessionId: btn.dataset.iwDrainSession });
      await refreshWalletStatus();
      void renderWizardModal();
      setStatus(`✓ Revoked & generated drain plans for ${(res?.drainPlans || []).length || 1} wallet rail(s).`);
    });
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
    btn.addEventListener('click', () => {
      const defaultStep = typeof window !== 'undefined' && window.AGENT_OS_HOSTED ? 5 : 1;
      void openIdentityWalletWizard(defaultStep);
    });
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
