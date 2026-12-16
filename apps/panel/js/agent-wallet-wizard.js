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
  const [statusRes, providersRes, sessionsRes, linkedRes] = await Promise.all([
    fetchFn('/api/wallet/status').then((r) => r.json()),
    fetchFn('/api/wallet/cwp/providers').then((r) => r.json()),
    fetchFn('/api/wallet/agents/sessions').then((r) => r.json()),
    fetchFn('/api/wallet/linked-wallets').then((r) => r.json()),
  ]);
  return {
    wallet: statusRes.wallet ?? null,
    walletConnect: statusRes.walletConnect ?? null,
    presets: statusRes.presets ?? [],
    lockPresets: linkedRes.lockPresets ?? statusRes.lockPresets ?? [],
    ownerDid: linkedRes.ownerDid ?? null,
    primaryConcordium: linkedRes.primaryConcordium ?? null,
    linkedWallets: linkedRes.wallets ?? [],
    discoveredProviders: providersRes.discovered ?? [],
    linkedProviders: providersRes.linked ?? [],
    sessions: sessionsRes.sessions ?? [],
    pendingApprovals: sessionsRes.pendingApprovals ?? [],
  };
}

export async function addPanelLinkedWallet(params, fetchFn = fetch) {
  const res = await fetchFn('/api/wallet/linked-wallets/add', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(params),
  });
  return res.json();
}

export async function removePanelLinkedWallet(id, fetchFn = fetch) {
  const res = await fetchFn('/api/wallet/linked-wallets/remove', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id }),
  });
  return res.json();
}

/**
 * 1-Click Browser EVM Wallet connector (MetaMask / Rabby / Coinbase / Brave via `window.ethereum`).
 * Requests account access, optionally signs an ownership binding message to the Concordium Owner DID,
 * and saves the linked ETH/Base wallet immediately.
 */
export async function connectInjectedEvmWallet({ ownerDid, preferredChain = 'eip155:8453', label = 'Ethereum / Base Wallet', ethereum = globalThis.ethereum, fetchFn = fetch } = {}) {
  if (!ethereum || typeof ethereum.request !== 'function') {
    return { ok: false, fallbackRequired: true, reason: 'No browser EVM wallet extension detected (MetaMask/Rabby/Coinbase). Use WalletConnect QR or paste address.' };
  }
  const accounts = await ethereum.request({ method: 'eth_requestAccounts' });
  const address = Array.isArray(accounts) && accounts[0] ? String(accounts[0]) : '';
  if (!address) return { ok: false, reason: 'Wallet returned no Ethereum account.' };
  let chain = preferredChain;
  try {
    const hexChainId = await ethereum.request({ method: 'eth_chainId' });
    if (typeof hexChainId === 'string' && hexChainId.startsWith('0x')) {
      chain = `eip155:${parseInt(hexChainId, 16)}`;
    }
  } catch {
    // keep preferredChain
  }
  const message = `Agent OS Protocol — Multi-Wallet Ownership Binding\nConcordium Owner DID: ${ownerDid || 'local'}\nLinked Chain: ${chain}\nLinked Address: ${address}`;
  let ownershipProof;
  try {
    const signature = await ethereum.request({ method: 'personal_sign', params: [message, address] });
    if (typeof signature === 'string' && signature) ownershipProof = { message, signature };
  } catch {
    // Allow linking without signature if user declined optional attestation
  }
  return addPanelLinkedWallet({ ownerDid, chain, address, label, connector: 'browser-injected', ownershipProof }, fetchFn);
}

/**
 * 1-Click Browser Solana Wallet connector (Phantom / Solflare via `window.phantom?.solana || window.solana`).
 */
export async function connectInjectedSolanaWallet({ ownerDid, chain = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', label = 'Solana Wallet', solana = globalThis.phantom?.solana || globalThis.solana, fetchFn = fetch } = {}) {
  if (!solana || typeof solana.connect !== 'function') {
    return { ok: false, fallbackRequired: true, reason: 'No browser Solana wallet detected (Phantom/Solflare). Use WalletConnect QR or paste address.' };
  }
  const connected = await solana.connect();
  const address = String(connected?.publicKey?.toString?.() || solana.publicKey?.toString?.() || '');
  if (!address) return { ok: false, reason: 'Wallet returned no Solana public key.' };
  const message = `Agent OS Protocol — Multi-Wallet Ownership Binding\nConcordium Owner DID: ${ownerDid || 'local'}\nLinked Chain: ${chain}\nLinked Address: ${address}`;
  let ownershipProof;
  try {
    if (typeof solana.signMessage === 'function') {
      const encoded = new TextEncoder().encode(message);
      const res = await solana.signMessage(encoded, 'utf8');
      const sigBytes = res?.signature || res;
      if (sigBytes) {
        const hex = Array.from(new Uint8Array(sigBytes), (b) => b.toString(16).padStart(2, '0')).join('');
        ownershipProof = { message, signature: `0x${hex}` };
      }
    }
  } catch {
    // Optional attestation
  }
  return addPanelLinkedWallet({ ownerDid, chain, address, label, connector: 'browser-injected', ownershipProof }, fetchFn);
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
      summary: `Mint Concordium Agent ID & lock wallet for ${params.agent?.name || params.agent?.slug} (max/tx ${params.maxPerPaymentHuman ?? params.maxPerPaymentRaw}, max/day ${params.maxPerDayHuman ?? params.maxPerDayRaw})`,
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
  const prepRes = await fetchFn('/api/wallet/sign/prepare', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      action: 'decision_receipt',
      summary: `Owner ${decision} pending spend approval ${approvalId}`,
    }),
  });
  const prep = await prepRes.json();
  if (!prep.ok || !prep.challenge?.confirmationToken) {
    return { ok: false, error: prep.error || 'Failed to prepare owner confirmation token.' };
  }
  const res = await fetchFn('/api/wallet/agents/approvals/resolve', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ approvalId, decision, confirmationToken: prep.challenge.confirmationToken }),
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
