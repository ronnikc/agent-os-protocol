// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Seamless 3-Step Agent Wallet Wizard & Spend Control Cockpit
 * (`apps/panel/js/agent-wallet-wizard.js` — Phase 33 / AO-33E).
 *
 * Connects the Agent OS Panel & Desktop UI to loopback `/api/wallet/*` routes for:
 *  Step 1: Connect Concordium Human ID / Vault + link CAIP-397 WalletConnect providers (700+ wallets)
 *  Step 2: 1-Click Mint Concordium Agent ID (DID) & Lock Wallet (caps, auto-approve threshold, allowlist)
 *  Step 3: Live daily spend meter, 5-minute human approval queue, and 1-click Freeze / Revoke / Drain
 */

export async function fetchWalletWizardState(fetchFn = fetch) {
  const [statusRes, providersRes, sessionsRes] = await Promise.all([
    fetchFn('/api/wallet/status').then((r) => r.json()),
    fetchFn('/api/wallet/cwp/providers').then((r) => r.json()),
    fetchFn('/api/wallet/agents/sessions').then((r) => r.json()),
  ]);
  return {
    wallet: statusRes.wallet ?? null,
    walletConnect: statusRes.walletConnect ?? null,
    presets: statusRes.presets ?? [],
    discoveredProviders: providersRes.discovered ?? [],
    linkedProviders: providersRes.linked ?? [],
    sessions: sessionsRes.sessions ?? [],
    pendingApprovals: sessionsRes.pendingApprovals ?? [],
  };
}

export async function linkPanelCwpProvider(shortName, accounts = undefined, fetchFn = fetch) {
  const res = await fetchFn('/api/wallet/cwp/link', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ shortName, ...(accounts ? { accounts } : {}) }),
  });
  return res.json();
}

/**
 * 1-Click Atomic Mint Concordium Agent ID (DID) & Lock Agent Wallet.
 * Requests an explicit human signing confirmation challenge and immediately locks the wallet session.
 */
export async function lockPanelAgentWallet(params, fetchFn = fetch) {
  const prepRes = await fetchFn('/api/wallet/sign/prepare', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      action: 'sign_message',
      summary: `Mint Concordium Agent ID & lock wallet for ${params.agent?.name || params.agent?.slug} (max/tx ${params.maxPerPaymentRaw}, max/day ${params.maxPerDayRaw})`,
    }),
  });
  const prep = await prepRes.json();
  if (!prep.ok || !prep.challenge?.confirmationToken) {
    return { ok: false, error: prep.error || 'Failed to prepare wallet lock confirmation.' };
  }
  const lockRes = await fetchFn('/api/wallet/agents/lock', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ...params,
      confirmationToken: prep.challenge.confirmationToken,
    }),
  });
  return lockRes.json();
}

export async function proposePanelAgentSpend(params, fetchFn = fetch) {
  const res = await fetchFn('/api/wallet/agents/spend', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(params),
  });
  return res.json();
}

export async function resolvePanelSpendApproval(approvalId, decision, fetchFn = fetch) {
  const res = await fetchFn('/api/wallet/agents/approvals/resolve', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ approvalId, decision }),
  });
  return res.json();
}

export async function freezePanelAgentSession(sessionId, unfreeze = false, fetchFn = fetch) {
  const res = await fetchFn('/api/wallet/agents/freeze', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId, unfreeze }),
  });
  return res.json();
}

export async function revokePanelAgentSession(sessionId, reason = 'Revoked from Agent OS Panel', fetchFn = fetch) {
  const res = await fetchFn('/api/wallet/agents/revoke', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId, reason }),
  });
  return res.json();
}

export async function drainPanelAgentSession(sessionId, destinationAddress = undefined, fetchFn = fetch) {
  const res = await fetchFn('/api/wallet/agents/drain', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId, ...(destinationAddress ? { destinationAddress } : {}) }),
  });
  return res.json();
}

export function formatWizardSpendBar(spentRaw, maxDayRaw, decimals = 6, symbol = 'CCD') {
  const spent = BigInt(spentRaw || '0');
  const maxDay = BigInt(maxDayRaw || '0');
  const pct = maxDay > 0n ? Math.min(100, Number((spent * 100n) / maxDay)) : 0;
  const div = 10n ** BigInt(decimals);
  const fmt = (v) => {
    const whole = v / div;
    const frac = (v % div).toString().padStart(decimals, '0').replace(/0+$/, '');
    return frac ? `${whole}.${frac}` : `${whole}`;
  };
  return {
    percent: pct,
    label: `${fmt(spent)} / ${fmt(maxDay)} ${symbol} (${pct}%)`,
  };
}

/**
 * Pure CSP-safe DOM mount helper for rendering the 3-step Agent Wallet Wizard inside any Panel container.
 */
export async function mountAgentWalletWizard(containerEl, options = {}) {
  const fetchFn = options.fetchFn || fetch;
  const doc = containerEl?.ownerDocument || (typeof document !== 'undefined' ? document : null);
  if (!containerEl || !doc) return null;

  const state = await fetchWalletWizardState(fetchFn);
  containerEl.textContent = '';

  const section = doc.createElement('section');
  section.setAttribute('data-agent-wallet-wizard', 'v1');

  const heading = doc.createElement('h3');
  heading.textContent = 'Agent Wallet Lock & WalletConnect CAIP-397 Control Plane';
  section.appendChild(heading);

  const step1 = doc.createElement('div');
  step1.setAttribute('data-wizard-step', '1');
  step1.textContent = `1. Identity & Wallets — Concordium Vault: ${
    state.wallet?.initialized ? (state.wallet.locked ? 'Locked' : state.wallet.activeAccountAddress || 'Ready') : 'Not initialized'
  } | CAIP-397 Providers Discovered: ${state.discoveredProviders.length} (Linked: ${state.linkedProviders.length})`;
  section.appendChild(step1);

  const step2 = doc.createElement('div');
  step2.setAttribute('data-wizard-step', '2');
  step2.textContent = `2. Locked Agent Sessions: ${state.sessions.length}`;
  section.appendChild(step2);

  const step3 = doc.createElement('div');
  step3.setAttribute('data-wizard-step', '3');
  step3.textContent = `3. Pending 5-Min Spend Approvals: ${state.pendingApprovals.length}`;
  section.appendChild(step3);

  containerEl.appendChild(section);
  return state;
}
