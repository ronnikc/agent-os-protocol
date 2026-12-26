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
let active = null;
let pairing = null;
let initializing = null;
const monitored = new WeakSet();
const retired = new Set();

const networks = {
  'ccd:mainnet': '9dd9ca4d19e9393877d2c44b70f89acbfc0883c2243e5eeaecc0d1cd0503f478',
  'ccd:testnet': '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796',
};

const TRANSACTION_KIND_STRINGS = {
  0: 'deployModule',
  1: 'initContract',
  2: 'update',
  3: 'transfer',
  4: 'addBaker',
  5: 'removeBaker',
  6: 'updateBakerStake',
  7: 'updateBakerRestakeEarnings',
  8: 'updateBakerKeys',
  13: 'updateCredentialKeys',
  16: 'encryptedAmountTransfer',
  17: 'transferToEncrypted',
  18: 'transferToPublic',
  19: 'transferWithSchedule',
  20: 'updateCredentials',
  21: 'registerData',
  22: 'transferWithMemo',
  23: 'encryptedAmountTransferWithMemo',
  24: 'transferWithScheduleAndMemo',
  25: 'configureBaker',
  26: 'configureDelegation',
  27: 'tokenUpdate',
};

export function concordiumTransactionKindString(type) {
  const kind = TRANSACTION_KIND_STRINGS[Number(type)];
  if (!kind) {
    throw new Error(`Unsupported Concordium account transaction type: ${type}`);
  }
  return kind;
}

function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += (bytes[i] & 0xff).toString(16).padStart(2, '0');
  }
  return out;
}

/**
 * Pure zero-dependency replacement for `@concordium/web-sdk`'s `jsonUnwrapStringify(payload, 0, bufferReplacer)`.
 * Avoids `esm.sh/json-bigint@1.0.0`, whose CJS interop returns the namespace object instead of `BigNumber`,
 * causing `TypeError: E is not a function (evaluating 'u instanceof E')` in browsers.
 */
export function serializeConcordiumWcPayload(value) {
  function encode(v) {
    if (v && typeof v === 'object') {
      if (typeof v.toJSON === 'function') {
        v = v.toJSON();
      } else if (v.__type === 'ccd_contract_address' && 'index' in v && 'subindex' in v) {
        v = { index: v.index, subindex: v.subindex };
      }
    }
    if (v === null) return 'null';
    const t = typeof v;
    if (t === 'bigint') return v.toString(10);
    if (t === 'number') return Number.isFinite(v) ? String(v) : 'null';
    if (t === 'boolean') return v ? 'true' : 'false';
    if (t === 'string') return JSON.stringify(v);
    if (t === 'undefined' || t === 'function' || t === 'symbol') return undefined;
    if (v instanceof Uint8Array) return JSON.stringify(bytesToHex(v));
    if (Array.isArray(v)) {
      const items = [];
      for (let i = 0; i < v.length; i++) {
        const enc = encode(v[i]);
        items.push(enc === undefined ? 'null' : enc);
      }
      return '[' + items.join(',') + ']';
    }
    if (v.type === 'Buffer' && Array.isArray(v.data)) {
      return JSON.stringify(bytesToHex(v.data));
    }
    const keys = Object.keys(v);
    const pairs = [];
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const enc = encode(v[k]);
      if (enc !== undefined) {
        pairs.push(JSON.stringify(k) + ':' + enc);
      }
    }
    return '{' + pairs.join(',') + '}';
  }
  const result = encode(value);
  return result === undefined ? undefined : result;
}

export function concordiumChainId(network) {
  const name = String(network).toLowerCase();
  for (const [chain, hash] of Object.entries(networks)) {
    if ([chain, chain.slice(4), hash, 'ccd:' + hash.slice(0, 32)].includes(name)) return chain;
  }
  throw new Error('Unsupported Concordium network.');
}

function normalizeCcdAccount(raw) {
  const s = typeof raw === 'string' ? raw.trim() : String(raw?.address || '').trim();
  if (!s) return '';
  return s.includes(':') ? s.split(':').pop().trim() : s;
}

function loadPublicConfig() {
  if (!_publicConfigPromise) {
    _publicConfigPromise = fetch('/api/public-config.json', { cache: 'no-store' })
      .then(async (res) => {
        const config = res.ok ? await res.json() : {};
        if (!config.walletConnectProjectId) _publicConfigPromise = null;
        return config;
      })
      .catch(() => { _publicConfigPromise = null; return {}; });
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
    initializing ??= SignClient.init({
      projectId,
      metadata: {
        name: 'Agent OS Protocol',
        description: 'Pay and manage verified Concordium x402 AI services & marketplace packs.',
        url: typeof window !== 'undefined' ? window.location.origin : 'https://agent-os-protocol.com',
        icons: ['https://agent-os-protocol.com/favicon.svg'],
      },
    });
    try {
      _wcClient = await initializing;
      _wcProjectId = projectId;
    } finally {
      initializing = null;
    }
  }
  return _wcClient;
}

function sessionAccount(session, chain, preferred = '') {
  if (!session?.topic || retired.has(session.topic) || !Number.isFinite(session.expiry) ||
      session.expiry * 1000 <= Date.now()) return '';
  const accounts = session.namespaces?.ccd?.accounts;
  if (!Array.isArray(accounts)) return '';
  const prefix = chain + ':';
  const match = accounts.find(a => typeof a === 'string' && a.startsWith(prefix) &&
    /^[1-9A-HJ-NP-Za-km-z]{50}$/.test(a.slice(prefix.length)) && (!preferred || a === prefix + preferred));
  return match ? match.slice(prefix.length) : '';
}

function retire(topic) {
  if (!topic) return;
  retired.add(topic);
  if (active?.session.topic === topic) active = null;
}

function watchSessions(client) {
  if (monitored.has(client)) return;
  monitored.add(client);
  for (const event of ['session_delete', 'session_expire']) {
    client.on(event, ({ topic }) => retire(topic));
  }
  for (const event of ['session_update', 'session_event']) {
    client.on(event, ({ topic }) => {
      // Account or chain changed inside the live mobile session: drop cached binding so the next
      // call re-reads the updated live account rather than permanently retiring the topic.
      if (active?.session.topic === topic) active = null;
      if (typeof window !== 'undefined') {
        try {
          window.dispatchEvent(new CustomEvent('wallet-account-changed', {
            detail: { family: 'concordium', transport: 'walletconnect', topic },
          }));
        } catch {}
      }
    });
  }
}

// The pinned connector signs with accounts[0]. Scope its view to the selected chain and
// re-check the live session before every request, even if a caller retained the adapter.
export async function bindConcordiumSession(client, session, chain, preferred = '') {
  watchSessions(client);
  const account = sessionAccount(session, chain, preferred);
  if (!account) throw new Error('No active Concordium account for ' + chain + '.');
  const { WalletConnectConnection, stringMessage } = await loadConcordiumConnectors();
  const scoped = { ...session, namespaces: {
    ccd: { ...session.namespaces.ccd, accounts: [chain + ':' + account] },
  }};
  const wrapped = new WalletConnectConnection({
    client, chainId: chain, onDisconnect: () => retire(session.topic),
  }, chain, scoped);
  const current = () => client.session.getAll().find(s => s.topic === session.topic);
  function check(sender, method) {
    const live = current();
    const methods = live?.namespaces?.ccd?.methods;
    if (sender !== account || !sessionAccount(live, chain, account) ||
        !Array.isArray(methods) || !methods.includes(method)) {
      throw new Error('Wallet session, account or signing permission changed. Reconnect your wallet.');
    }
  }
  const connector = {
    async signMessage(sender, message) {
      check(sender, 'sign_message');
      return wrapped.signMessage(sender, typeof message === 'string' ? stringMessage(message) : message);
    },
    async signAndSendTransaction(sender, type, payload, typedParams) {
      check(sender, 'sign_and_send_transaction');
      if (typedParams) {
        return wrapped.signAndSendTransaction(sender, type, payload, typedParams);
      }
      const params = {
        type: concordiumTransactionKindString(type),
        sender,
        payload: serializeConcordiumWcPayload(payload),
        schema: null,
      };
      try {
        const res = await client.request({
          topic: session.topic,
          chainId: chain,
          request: { method: 'sign_and_send_transaction', params },
        });
        return typeof res === 'string' ? res : res?.hash;
      } catch (err) {
        if (err && typeof err === 'object' && 'code' in err && 'message' in err && err.code === 500) {
          throw new Error('transaction rejected in wallet');
        }
        throw err;
      }
    },
    async signAndSendSponsoredTransaction(sender, ...args) {
      check(sender?.address, 'sign_and_send_sponsored_transaction');
      return wrapped.signAndSendSponsoredTransaction(sender, ...args);
    },
  };
  if (!sessionAccount(current(), chain, account)) throw new Error('Wallet session is no longer active.');
  active = { account, connector, session, chain, transport: 'walletconnect' };
  return active;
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
    'padding:20px', 'overflow-y:auto', 'max-height:100%', 'box-sizing:border-box',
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
  const testnet = network === 'ccd:testnet';
  const encoded = encodeURIComponent(uri);
  deepLink.href = (testnet ? 'concordiumwallettest://wc?uri=' : 'concordiumwallet://wc?uri=') + encoded;
  deepLink.textContent = 'Open Concordium Mobile';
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

  const cryptoX = deepLink.cloneNode(false);
  cryptoX.href = (testnet ? 'cryptoxtestnet://wc?uri=' : 'cryptox://wc?uri=') + encoded;
  cryptoX.textContent = 'Open CryptoX';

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
  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(uri);
      copyBtn.textContent = 'Copied URI';
    } catch {
      window.prompt('Copy this private pairing URI into your wallet only', uri);
    }
  });

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.textContent = 'Cancel';
  cancelBtn.style.cssText = 'padding:9px 14px;border-radius:8px;border:1px solid #334155;background:transparent;color:#cbd5e1;cursor:pointer;font-size:13px;';

  const cleanup = () => {
    clearTimeout(timer);
    window.removeEventListener('keydown', onKeyDown);
    backdrop.remove();
    if (opener instanceof HTMLElement) opener.focus();
  };

  const handleCancel = () => {
    onCancel?.();
  };

  const onKeyDown = (e) => {
    if (e.key === 'Tab' && ((e.shiftKey && document.activeElement === deepLink) ||
        (!e.shiftKey && document.activeElement === cancelBtn))) {
      e.preventDefault();
      (e.shiftKey ? cancelBtn : deepLink).focus();
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      handleCancel();
    }
  };

  const timer = setTimeout(handleCancel, 300000);
  cancelBtn.addEventListener('click', handleCancel);
  backdrop.addEventListener('mousedown', (e) => {
    if (e.target === backdrop) handleCancel();
  });
  window.addEventListener('keydown', onKeyDown);

  actions.append(copyBtn, cancelBtn);
  dialog.append(heading, desc, deepLink, cryptoX, qrBox, actions);
  backdrop.appendChild(dialog);
  document.body.appendChild(backdrop);
  deepLink.focus();

  return cleanup;
}

export function getActiveConcordiumMobileConnector(network = 'ccd:mainnet', account = '') {
  return active && active.chain === concordiumChainId(network) &&
    sessionAccount(active.session, active.chain, active.account) && (!account || account === active.account)
    ? active.connector : null;
}

export function hasConcordiumSigner() {
  return Boolean((typeof window !== 'undefined' && window.concordium) || getActiveConcordiumMobileConnector());
}

export async function restoreConcordiumMobileSession(network = 'ccd:mainnet', preferred = '') {
  const chain = concordiumChainId(network);
  if (getActiveConcordiumMobileConnector(chain, preferred)) return active;
  const cfg = await loadPublicConfig();
  const projectId = String(cfg?.walletConnectProjectId || '').trim();
  if (!projectId) return null;
  const client = await getOrInitWcSignClient(projectId);
  const match = client.session.getAll().find(s => sessionAccount(s, chain, preferred));
  return match ? bindConcordiumSession(client, match, chain, preferred) : null;
}

export async function connectConcordiumMobileWallet({ network = 'ccd:mainnet', onStatus } = {}) {
  const chain = concordiumChainId(network);
  if (pairing) {
    if (pairing.chain !== chain) throw new Error('Finish the current wallet pairing first.');
    return pairing.request;
  }
  pairing = { chain, request: pair(chain, onStatus) };
  try {
    return await pairing.request;
  } finally {
    pairing = null;
  }
}

async function pair(targetChain, onStatus) {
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
          'sign_message',
        ],
        events: ['chain_changed', 'accounts_changed'],
      },
    },
  });

  if (!uri) {
    throw new Error('WalletConnect v2 did not return a pairing URI.');
  }

  let cancel;
  const cancelled = new Promise((_, reject) => { cancel = reject; });
  let abandoned = false;
  const close = openPairingModal({
    uri, network: targetChain,
    onCancel() {
      abandoned = true;
      cancel(new Error('Concordium Mobile Wallet pairing cancelled or expired.'));
    },
  });
  try {
    onStatus?.('Open your wallet or scan the QR code to approve the connection…');
    const approved = approval().then(session => {
      if (abandoned || !sessionAccount(session, targetChain)) {
        retire(session?.topic);
        if (session?.topic) void signClient.disconnect({
          topic: session.topic, reason: { code: 6000, message: 'Pairing cancelled or wrong network' },
        }).catch(() => {});
        throw new Error('No approved wallet account for ' + targetChain + '.');
      }
      return session;
    });
    const session = await Promise.race([approved, cancelled]);
    return bindConcordiumSession(signClient, session, targetChain);
  } finally {
    close();
  }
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
  const chain = concordiumChainId(network);
  const ccd = typeof window !== 'undefined' ? window.concordium : null;
  if (ccd) {
    onStatus?.('Connecting Concordium Browser Wallet…');
    const rawConn = interactive
      ? (typeof ccd.connect === 'function' ? await ccd.connect() : (await ccd.requestAccounts?.())?.[0])
      : await ccd.getMostRecentlySelectedAccount?.();
    const account = normalizeCcdAccount(rawConn);
    if (!account && !interactive) return null;
    if (!account) throw new Error('Concordium Wallet connection was cancelled.');
    async function check(sender) {
      if (sender !== account) throw new Error('Concordium account changed.');
      if (typeof ccd.getSelectedChain === 'function' && concordiumChainId(await ccd.getSelectedChain()) !== chain) {
        throw new Error('Select ' + chain + ' in your Concordium wallet.');
      }
    }
    await check(account);
    return {
      account,
      transport: 'browser-extension',
      async sendTransaction(acc, type, payload) {
        await check(acc);
        return ccd.sendTransaction(acc, type, payload);
      },
      async signMessage(acc, message) {
        await check(acc);
        return ccd.signMessage(acc, message);
      },
    };
  }

  const restored = await restoreConcordiumMobileSession(chain, preferredAccount);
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
