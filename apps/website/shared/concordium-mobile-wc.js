// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Shared Concordium Mobile Wallet (WalletConnect v2) helper for `/services/`, `/marketplace/`,
 * and `/shared/x402-wallet-pay.js`.
 *
 * Behavior:
 *  - If the Concordium Browser Wallet extension (`window.concordium`) is available, uses it directly.
 *  - Otherwise (mobile browsers such as iOS Safari / Android Chrome, or desktop without the extension),
 *    restores an existing Concordium WalletConnect v2 session or opens an accessible pairing modal with
 *    a `concordiumwallet://wc?uri=...` deep link, QR code SVG (parsed via DOMParser, zero innerHTML),
 *    and Copy URI fallback.
 *  - Uses the exact same `/api/public-config.json` `walletConnectProjectId`, `@walletconnect/sign-client`,
 *    and `@concordium/wallet-connectors` packages as `/launch/`.
 */

const WC_SIGN_CLIENT_URL = 'https://esm.sh/@walletconnect/sign-client@2.20.2';
const CCD_SDK_VERSION = '12.0.2';
const CCD_CONNECTORS_URL = `https://esm.sh/@concordium/wallet-connectors@0.9.0-alpha.0?deps=@concordium/web-sdk@${CCD_SDK_VERSION}`;
const QR_CODE_URL = 'https://esm.sh/qrcode@1.5.4';

let _publicConfigPromise = null;
let _wcSignClientModulePromise = null;
let _ccdConnectorsPromise = null;
let _qrModulePromise = null;

let _wcClient = null;
let _wcProjectId = '';
let _activeConnector = null;
let _activeAccount = '';
let _activeSession = null;
let _activeChain = 'ccd:mainnet';

function normalizeCcdAccount(raw) {
  const s = typeof raw === 'string' ? raw.trim() : String(raw?.address || '').trim();
  if (!s) return '';
  return s.includes(':') ? s.split(':').pop().trim() : s;
}

function loadPublicConfig() {
  if (!_publicConfigPromise) {
    _publicConfigPromise = fetch('/api/public-config.json', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : {}))
      .catch(() => ({}));
  }
  return _publicConfigPromise;
}

function loadWalletConnectSignClientModule() {
  if (!_wcSignClientModulePromise) {
    _wcSignClientModulePromise = import(/* @vite-ignore */ WC_SIGN_CLIENT_URL).catch((err) => {
      _wcSignClientModulePromise = null;
      throw new Error(`Could not load @walletconnect/sign-client: ${err?.message || err}`);
    });
  }
  return _wcSignClientModulePromise;
}

function loadConcordiumConnectors() {
  if (!_ccdConnectorsPromise) {
    _ccdConnectorsPromise = import(/* @vite-ignore */ CCD_CONNECTORS_URL).catch((err) => {
      _ccdConnectorsPromise = null;
      throw new Error(`Could not load @concordium/wallet-connectors: ${err?.message || err}`);
    });
  }
  return _ccdConnectorsPromise;
}

function loadQrCodeModule() {
  if (!_qrModulePromise) {
    _qrModulePromise = import(/* @vite-ignore */ QR_CODE_URL).catch(() => null);
  }
  return _qrModulePromise;
}

async function getOrInitWcSignClient(projectId) {
  const mod = await loadWalletConnectSignClientModule();
  const SignClient = mod?.SignClient || mod?.default;
  if (!SignClient || typeof SignClient.init !== 'function') {
    throw new Error('SignClient.init not available in @walletconnect/sign-client');
  }
  if (!_wcClient || _wcProjectId !== projectId) {
    _wcClient = await SignClient.init({
      projectId,
      metadata: {
        name: 'Agent OS Protocol',
        description: 'Pay and manage verified Concordium x402 AI services & marketplace packs.',
        url: typeof window !== 'undefined' ? window.location.origin : 'https://agent-os-protocol.com',
        icons: ['https://agent-os-protocol.com/favicon.svg'],
      },
    });
    _wcProjectId = projectId;
  }
  return _wcClient;
}

function buildConnectorAdapter(signClient, session, chainId, WalletConnectConnection) {
  const rawFallback = {
    signMessage: (acc, message) => signClient.request({
      topic: session.topic,
      chainId,
      request: {
        method: 'sign_message',
        params: {
          message: typeof message === 'string' ? message : (message?.data || ''),
          account: acc,
        },
      },
    }),
    signAndSendTransaction: (acc, type, payload) => signClient.request({
      topic: session.topic,
      chainId,
      request: {
        method: 'sign_and_send_transaction',
        params: { type, sender: acc, payload },
      },
    }),
  };

  if (WalletConnectConnection) {
    try {
      const shimConnector = {
        client: signClient,
        chainId,
        onDisconnect: () => {
          _activeConnector = null;
          _activeSession = null;
          _activeAccount = '';
        },
      };
      const wrapped = new WalletConnectConnection(shimConnector, session);
      return {
        signMessage: (acc, msg) =>
          typeof wrapped.signMessage === 'function'
            ? wrapped.signMessage(acc, msg)
            : rawFallback.signMessage(acc, msg),
        signAndSendTransaction: (acc, type, payload) =>
          typeof wrapped.signAndSendTransaction === 'function'
            ? wrapped.signAndSendTransaction(acc, type, payload)
            : rawFallback.signAndSendTransaction(acc, type, payload),
      };
    } catch {
      return rawFallback;
    }
  }
  return rawFallback;
}

async function renderQrSvgSafe(container, uri) {
  if (!container || !uri) return;
  container.textContent = 'Generating QR code…';
  try {
    const mod = await loadQrCodeModule();
    const toStringFn = mod?.toString || mod?.default?.toString;
    if (typeof toStringFn !== 'function') {
      container.textContent = 'Tap "Open Concordium Mobile / CryptoX" or copy URI below.';
      return;
    }
    const svgText = await toStringFn(uri, {
      type: 'svg',
      margin: 1,
      width: 184,
      color: { dark: '#040914', light: '#ffffff' },
    });
    const parsed = new DOMParser().parseFromString(svgText, 'image/svg+xml');
    const svgEl = parsed.documentElement;
    if (svgEl && svgEl.tagName.toLowerCase() === 'svg') {
      container.textContent = '';
      container.appendChild(document.importNode(svgEl, true));
    } else {
      container.textContent = 'Tap "Open Concordium Mobile / CryptoX" or copy URI below.';
    }
  } catch {
    container.textContent = 'Tap "Open Concordium Mobile / CryptoX" or copy URI below.';
  }
}

function openPairingModal({ uri, network, onCancel }) {
  const opener = document.activeElement;
  const backdrop = document.createElement('div');
  backdrop.setAttribute('role', 'presentation');
  backdrop.style.cssText = [
    'position:fixed',
    'inset:0',
    'z-index:1200',
    'background:rgba(2,6,16,0.82)',
    'backdrop-filter:blur(6px)',
    'display:flex',
    'align-items:center',
    'justify-content:center',
    'padding:max(16px, env(safe-area-inset-top, 0px)) 16px max(16px, env(safe-area-inset-bottom, 0px))',
  ].join(';');

  const dialog = document.createElement('div');
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-label', 'Connect Concordium Mobile Wallet');
  dialog.style.cssText = [
    'width:100%',
    'max-width:420px',
    'background:#0b1222',
    'border:1px solid rgba(0,229,212,0.5)',
    'border-radius:16px',
    'padding:20px',
    'color:#e2e8f0',
    'box-shadow:0 24px 64px rgba(0,0,0,0.6)',
    'display:flex',
    'flex-direction:column',
    'gap:12px',
  ].join(';');

  const heading = document.createElement('h3');
  heading.textContent = `Connect Concordium Mobile (${network === 'ccd:testnet' ? 'Testnet' : 'Mainnet'})`;
  heading.style.cssText = 'margin:0;font-size:17px;color:#f8fafc;';

  const desc = document.createElement('p');
  desc.textContent = 'Tap below to open Concordium Mobile / CryptoX on this device, or scan the QR code from another phone.';
  desc.style.cssText = 'margin:0;font-size:13px;line-height:1.45;color:#cbd5e1;';

  const deepLink = document.createElement('a');
  deepLink.href = `concordiumwallet://wc?uri=${encodeURIComponent(uri)}`;
  deepLink.textContent = 'Open Concordium Mobile / CryptoX ↗';
  deepLink.style.cssText = [
    'display:inline-flex',
    'align-items:center',
    'justify-content:center',
    'padding:11px 14px',
    'border-radius:10px',
    'background:linear-gradient(90deg,#00e5d4,#318cff)',
    'color:#040914',
    'font-weight:700',
    'font-size:14px',
    'text-decoration:none',
  ].join(';');

  const qrBox = document.createElement('div');
  qrBox.style.cssText = [
    'display:flex',
    'align-items:center',
    'justify-content:center',
    'background:#ffffff',
    'color:#040914',
    'border-radius:12px',
    'padding:10px',
    'min-height:160px',
    'align-self:center',
    'font-size:12px',
    'text-align:center',
  ].join(';');
  void renderQrSvgSafe(qrBox, uri);

  const actions = document.createElement('div');
  actions.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;';

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.textContent = 'Copy WalletConnect URI';
  copyBtn.style.cssText = 'flex:1;padding:9px 12px;border-radius:8px;border:1px solid #334155;background:#1e293b;color:#f1f5f9;cursor:pointer;font-size:13px;';
  copyBtn.addEventListener('click', () => {
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(uri).then(() => {
        copyBtn.textContent = '✓ Copied URI';
      }).catch(() => {
        copyBtn.textContent = 'Copy failed';
      });
    }
  });

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.textContent = 'Cancel';
  cancelBtn.style.cssText = 'padding:9px 14px;border-radius:8px;border:1px solid #334155;background:transparent;color:#cbd5e1;cursor:pointer;font-size:13px;';

  const cleanup = () => {
    window.removeEventListener('keydown', onKeyDown);
    backdrop.remove();
    if (opener instanceof HTMLElement) opener.focus();
  };

  const handleCancel = () => {
    cleanup();
    onCancel?.();
  };

  const onKeyDown = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      handleCancel();
    }
  };

  cancelBtn.addEventListener('click', handleCancel);
  backdrop.addEventListener('mousedown', (e) => {
    if (e.target === backdrop) handleCancel();
  });
  window.addEventListener('keydown', onKeyDown);

  actions.append(copyBtn, cancelBtn);
  dialog.append(heading, desc, deepLink, qrBox, actions);
  backdrop.appendChild(dialog);
  document.body.appendChild(backdrop);
  deepLink.focus();

  return cleanup;
}

export function getActiveConcordiumMobileConnector() {
  return _activeConnector;
}

export function hasConcordiumSigner() {
  return Boolean((typeof window !== 'undefined' && window.concordium) || _activeConnector);
}

/**
 * Restores an existing Concordium WalletConnect v2 session for the requested network if present.
 */
export async function restoreConcordiumMobileSession(network = 'ccd:mainnet') {
  const targetChain = String(network || 'ccd:mainnet').toLowerCase() === 'ccd:testnet' ? 'ccd:testnet' : 'ccd:mainnet';
  if (_activeConnector && _activeAccount && _activeChain === targetChain) {
    return {
      account: _activeAccount,
      connector: _activeConnector,
      session: _activeSession,
      transport: 'walletconnect',
    };
  }
  const cfg = await loadPublicConfig();
  const projectId = String(cfg?.walletConnectProjectId || '').trim();
  if (!projectId) return null;
  try {
    const signClient = await getOrInitWcSignClient(projectId);
    const sessions = signClient.session?.getAll?.() || [];
    const match = sessions.find((s) =>
      Array.isArray(s?.namespaces?.ccd?.accounts) &&
      s.namespaces.ccd.accounts.some((a) => String(a).startsWith(`${targetChain}:`)),
    );
    if (!match) return null;
    const rawAcc = match.namespaces.ccd.accounts.find((a) => String(a).startsWith(`${targetChain}:`)) || '';
    const account = normalizeCcdAccount(rawAcc);
    if (!account) return null;
    const connectors = await loadConcordiumConnectors().catch(() => ({}));
    const adapter = buildConnectorAdapter(signClient, match, targetChain, connectors.WalletConnectConnection);
    _activeConnector = adapter;
    _activeAccount = account;
    _activeSession = match;
    _activeChain = targetChain;
    return { account, connector: adapter, session: match, transport: 'walletconnect' };
  } catch {
    return null;
  }
}

/**
 * Pairs a Concordium Mobile / CryptoX wallet via WalletConnect v2 (deep link + QR modal).
 */
export async function connectConcordiumMobileWallet({ network = 'ccd:mainnet', onStatus } = {}) {
  const targetChain = String(network || 'ccd:mainnet').toLowerCase() === 'ccd:testnet' ? 'ccd:testnet' : 'ccd:mainnet';
  const existing = await restoreConcordiumMobileSession(targetChain);
  if (existing) {
    onStatus?.(`Restored Concordium Mobile Wallet session (${existing.account.slice(0, 8)}…${existing.account.slice(-6)}).`);
    return existing;
  }

  const cfg = await loadPublicConfig();
  const projectId = String(cfg?.walletConnectProjectId || '').trim();
  if (!projectId) {
    throw new Error(
      'Concordium Browser Wallet extension not detected, and WalletConnect relay is not configured on this host (missing walletConnectProjectId). Install Concordium Browser Wallet on desktop or configure a Reown Project ID.',
    );
  }

  onStatus?.('Initializing Concordium Mobile Wallet (WalletConnect v2)…');
  const signClient = await getOrInitWcSignClient(projectId);
  const { uri, approval } = await signClient.connect({
    requiredNamespaces: {
      ccd: {
        chains: [targetChain],
        methods: [
          'sign_and_send_transaction',
          'sign_and_send_sponsored_transaction',
          'sign_message',
          'request_verifiable_presentation',
        ],
        events: ['chain_changed', 'accounts_changed'],
      },
    },
  });

  if (!uri) {
    throw new Error('WalletConnect v2 did not return a pairing URI.');
  }

  let closeModal = () => {};
  const session = await new Promise((resolve, reject) => {
    let settled = false;
    closeModal = openPairingModal({
      uri,
      network: targetChain,
      onCancel: () => {
        if (settled) return;
        settled = true;
        reject(new Error('Concordium Mobile Wallet pairing cancelled.'));
      },
    });
    onStatus?.('Open Concordium Mobile / CryptoX or scan the QR code to approve connection…');
    approval()
      .then((approvedSession) => {
        if (settled) return;
        settled = true;
        closeModal();
        resolve(approvedSession);
      })
      .catch((err) => {
        if (settled) return;
        settled = true;
        closeModal();
        reject(err);
      });
  });

  const rawAccount = session?.namespaces?.ccd?.accounts?.[0] || '';
  const account = normalizeCcdAccount(rawAccount);
  if (!account) {
    throw new Error('No Concordium account was returned by your mobile wallet.');
  }

  const connectors = await loadConcordiumConnectors().catch(() => ({}));
  const adapter = buildConnectorAdapter(signClient, session, targetChain, connectors.WalletConnectConnection);
  _activeConnector = adapter;
  _activeAccount = account;
  _activeSession = session;
  _activeChain = targetChain;
  onStatus?.(`✓ Connected Concordium Mobile Wallet (${account.slice(0, 8)}…${account.slice(-6)}) via WalletConnect v2.`);
  return { account, connector: adapter, session, transport: 'walletconnect' };
}

/**
 * Unified Concordium wallet resolver:
 *  - Prefers `window.concordium` (desktop browser extension) when present.
 *  - Falls back seamlessly to Concordium Mobile / CryptoX via WalletConnect v2.
 */
export async function resolveConcordiumProvider({
  network = 'ccd:mainnet',
  preferredAccount = '',
  interactive = true,
  onStatus,
} = {}) {
  const ccd = typeof window !== 'undefined' ? window.concordium : null;
  if (ccd) {
    onStatus?.('Connecting Concordium Browser Wallet…');
    const rawConn = typeof ccd.connect === 'function' ? await ccd.connect() : (await ccd.requestAccounts?.())?.[0];
    const account = normalizeCcdAccount(rawConn) || preferredAccount;
    if (!account) throw new Error('Concordium Wallet connection was cancelled.');
    return {
      account,
      transport: 'browser-extension',
      sendTransaction: (acc, type, payload) => ccd.sendTransaction(acc, type, payload),
      signMessage: (acc, message) => ccd.signMessage(acc, message),
    };
  }

  const restored = await restoreConcordiumMobileSession(network);
  const mobile = restored || (interactive ? await connectConcordiumMobileWallet({ network, onStatus }) : null);
  if (!mobile) return null;

  return {
    account: mobile.account,
    transport: 'walletconnect',
    sendTransaction: (acc, type, payload) => {
      onStatus?.('Approve the transaction in Concordium Mobile / CryptoX on your phone…');
      return mobile.connector.signAndSendTransaction(acc, type, payload);
    },
    signMessage: (acc, message) => {
      onStatus?.('Approve the free sign-in message in Concordium Mobile / CryptoX on your phone…');
      return mobile.connector.signMessage(acc, message);
    },
  };
}
