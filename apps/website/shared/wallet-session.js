// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Shared Global Wallet Session, Silent Auto-Reconnect, WebAuthn Device Passkey Login,
 * and Cryptographic Concordium Seller Session Auth for `/launch/` and `/marketplace/`.
 *
 * Security invariants:
 *  - Only public wallet addresses and WebAuthn credential metadata are saved in `localStorage`.
 *  - Never stores API keys, seed phrases, or private keys.
 *  - Short-lived HMAC seller session tokens are kept strictly in `sessionStorage`.
 */

const GLOBAL_WALLET_STORAGE_KEY = 'agent_os_global_wallet_session_v1';
const SELLER_SESSION_STORAGE_KEY = 'agent_os_seller_session_v1';
import { concordiumChainId, getActiveConcordiumMobileConnector, restoreConcordiumMobileSession } from './concordium-mobile-wc.js?v=6.0.0-wc3';

export function readGlobalWalletSession() {
  try {
    const raw = localStorage.getItem(GLOBAL_WALLET_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function saveGlobalWalletSession(patch) {
  try {
    const current = readGlobalWalletSession();
    const next = {
      ...current,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    localStorage.setItem(GLOBAL_WALLET_STORAGE_KEY, JSON.stringify(next));
    const ccdChanged = (current.concordiumAddress || '') !== (next.concordiumAddress || '');
    const evmChanged = (current.evmAddress || '').toLowerCase() !== (next.evmAddress || '').toLowerCase();
    const solChanged = (current.solanaAddress || '') !== (next.solanaAddress || '');
    if (ccdChanged) {
      const tokAddr = (() => {
        try {
          const raw = sessionStorage.getItem(SELLER_SESSION_STORAGE_KEY);
          return raw ? String(JSON.parse(raw)?.account || '') : '';
        } catch {
          return '';
        }
      })();
      if (tokAddr && tokAddr !== (next.concordiumAddress || '')) {
        try { sessionStorage.removeItem(SELLER_SESSION_STORAGE_KEY); } catch {}
      }
    }
    if (ccdChanged || evmChanged || solChanged) {
      window.dispatchEvent(new Event('buyer-session-changed'));
    }
    return next;
  } catch {
    return patch || {};
  }
}

export function readSellerSessionToken(account) {
  try {
    const raw = sessionStorage.getItem(SELLER_SESSION_STORAGE_KEY);
    if (!raw) return '';
    const data = JSON.parse(raw);
    if (!data?.token || !data?.account) return '';
    if (account && String(data.account) !== String(account)) return '';
    if (typeof data.expiresAt === 'number' && data.expiresAt <= Date.now() + 60_000) return '';
    return String(data.token);
  } catch {
    return '';
  }
}

export function saveSellerSessionToken({ account, token, identityRef }) {
  try {
    sessionStorage.setItem(
      SELLER_SESSION_STORAGE_KEY,
      JSON.stringify({
        account,
        token,
        identityRef,
        expiresAt: Date.now() + 23 * 60 * 60 * 1000,
      }),
    );
    window.dispatchEvent(new Event('buyer-session-changed'));
  } catch {}
}

export function clearSellerSessionToken() {
  try {
    sessionStorage.removeItem(SELLER_SESSION_STORAGE_KEY);
    window.dispatchEvent(new Event('buyer-session-changed'));
  } catch {}
}

function withTimeout(promise, ms = 1500) {
  return Promise.race([
    Promise.resolve(promise),
    new Promise((resolve) => setTimeout(() => resolve(null), ms)),
  ]);
}

function normalizeLiveCcdAddr(raw) {
  const s = typeof raw === 'string' ? raw.trim() : String(raw?.address || '').trim();
  if (!s) return '';
  return s.includes(':') ? s.split(':').pop().trim() : s;
}

function emitWalletAccountChanged(detail) {
  if (typeof window === 'undefined') return;
  try {
    window.dispatchEvent(new CustomEvent('wallet-account-changed', { detail }));
  } catch {}
}

let _liveListenersBound = false;
let _ccdProviderBound = null;
let _ethProviderBound = null;
let _solProviderBound = null;
let _lastFocusSyncAt = 0;

function bindProviderEvents() {
  if (typeof window === 'undefined') return;

  const ccd = window.concordium;
  if (ccd && ccd !== _ccdProviderBound && typeof ccd.on === 'function') {
    _ccdProviderBound = ccd;
    try {
      ccd.on('accountChanged', (rawAcc) => {
        const addr = normalizeLiveCcdAddr(rawAcc);
        const prev = readGlobalWalletSession();
        const prevAddr = String(prev.concordiumAddress || '');
        if (addr === prevAddr) return;
        const next = saveGlobalWalletSession({
          concordiumAddress: addr,
          concordiumDid: addr ? `did:ccd:mainnet:${addr}` : '',
        });
        emitWalletAccountChanged({
          family: 'concordium',
          previousAddress: prevAddr,
          address: addr,
          session: next,
        });
      });
      ccd.on('accountDisconnected', () => {
        const prev = readGlobalWalletSession();
        const prevAddr = String(prev.concordiumAddress || '');
        if (!prevAddr) return;
        const next = saveGlobalWalletSession({
          concordiumAddress: '',
          concordiumDid: '',
        });
        emitWalletAccountChanged({
          family: 'concordium',
          previousAddress: prevAddr,
          address: '',
          disconnected: true,
          session: next,
        });
      });
      ccd.on('chainChanged', () => {
        void syncLiveWalletAccounts();
      });
    } catch {}
  }

  const eth = window.ethereum;
  if (eth && eth !== _ethProviderBound && typeof eth.on === 'function') {
    _ethProviderBound = eth;
    try {
      eth.on('accountsChanged', (accounts) => {
        const addr = Array.isArray(accounts) && accounts[0] ? String(accounts[0]).trim() : '';
        const prev = readGlobalWalletSession();
        const prevAddr = String(prev.evmAddress || '');
        if (addr.toLowerCase() === prevAddr.toLowerCase()) return;
        const next = saveGlobalWalletSession({ evmAddress: addr });
        emitWalletAccountChanged({
          family: 'evm',
          previousAddress: prevAddr,
          address: addr,
          session: next,
        });
      });
      eth.on('chainChanged', (chainId) => {
        if (!chainId) return;
        const next = saveGlobalWalletSession({ evmChainId: String(chainId) });
        emitWalletAccountChanged({
          family: 'evm',
          previousAddress: String(next.evmAddress || ''),
          address: String(next.evmAddress || ''),
          chainId: String(chainId),
          session: next,
        });
      });
    } catch {}
  }

  const sol = window.phantom?.solana || window.solana;
  if (sol && sol !== _solProviderBound && typeof sol.on === 'function') {
    _solProviderBound = sol;
    try {
      sol.on('accountChanged', (pubKey) => {
        const addr = pubKey?.toString?.() ? String(pubKey.toString()).trim() : '';
        const prev = readGlobalWalletSession();
        const prevAddr = String(prev.solanaAddress || '');
        if (addr === prevAddr) return;
        const next = saveGlobalWalletSession({ solanaAddress: addr });
        emitWalletAccountChanged({
          family: 'solana',
          previousAddress: prevAddr,
          address: addr,
          session: next,
        });
      });
      sol.on('disconnect', () => {
        const prev = readGlobalWalletSession();
        const prevAddr = String(prev.solanaAddress || '');
        if (!prevAddr) return;
        const next = saveGlobalWalletSession({ solanaAddress: '' });
        emitWalletAccountChanged({
          family: 'solana',
          previousAddress: prevAddr,
          address: '',
          disconnected: true,
          session: next,
        });
      });
    } catch {}
  }
}

function installLiveWalletListeners() {
  if (typeof window === 'undefined') return;
  bindProviderEvents();
  if (_liveListenersBound) return;
  _liveListenersBound = true;

  const hasWinListen = typeof window.addEventListener === 'function';
  if (hasWinListen) {
    window.addEventListener('concordium#initialized', () => {
      bindProviderEvents();
      void syncLiveWalletAccounts();
    });
  }
  // Some browser wallet extensions inject slightly after DOMContentLoaded.
  setTimeout(() => bindProviderEvents(), 600);
  setTimeout(() => bindProviderEvents(), 2000);

  const onReturnFocus = () => {
    bindProviderEvents();
    const now = Date.now();
    if (now - _lastFocusSyncAt < 1200) return;
    _lastFocusSyncAt = now;
    void syncLiveWalletAccounts();
  };
  if (hasWinListen) {
    window.addEventListener('focus', onReturnFocus);
    window.addEventListener('storage', (ev) => {
      if (ev.key !== GLOBAL_WALLET_STORAGE_KEY) return;
      const next = readGlobalWalletSession();
      emitWalletAccountChanged({
        family: 'storage',
        address: String(next.concordiumAddress || next.evmAddress || next.solanaAddress || ''),
        session: next,
      });
    });
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') onReturnFocus();
    });
  }
}

/**
 * Non-interactive live check of injected Concordium / EVM / Solana wallet extensions.
 * If the user switched accounts in their wallet extension (even in a popup or another tab),
 * updates `localStorage`, clears any stale seller session token for the previous account,
 * and dispatches `wallet-account-changed`.
 */
export async function syncLiveWalletAccounts() {
  installLiveWalletListeners();
  const prev = readGlobalWalletSession();
  const patch = {};
  const changes = [];

  try {
    const ccd = typeof window !== 'undefined' ? window.concordium : null;
    if (ccd && typeof ccd.getMostRecentlySelectedAccount === 'function') {
      const acc = await withTimeout(ccd.getMostRecentlySelectedAccount(), 1200);
      const addr = normalizeLiveCcdAddr(acc);
      const prevAddr = String(prev.concordiumAddress || '');
      if (addr && addr !== prevAddr) {
        patch.concordiumAddress = addr;
        patch.concordiumDid = `did:ccd:mainnet:${addr}`;
        changes.push({ family: 'concordium', previousAddress: prevAddr, address: addr });
      }
    }
  } catch {}

  try {
    const eth = typeof window !== 'undefined' ? window.ethereum : null;
    if (eth?.request) {
      const accounts = await withTimeout(eth.request({ method: 'eth_accounts' }), 1200);
      if (Array.isArray(accounts)) {
        const addr = accounts[0] ? String(accounts[0]).trim() : '';
        const prevAddr = String(prev.evmAddress || '');
        if (addr.toLowerCase() !== prevAddr.toLowerCase()) {
          patch.evmAddress = addr;
          changes.push({ family: 'evm', previousAddress: prevAddr, address: addr });
        }
      }
    }
  } catch {}

  try {
    const sol = typeof window !== 'undefined' ? (window.phantom?.solana || window.solana) : null;
    if (sol?.publicKey) {
      const addr = String(sol.publicKey.toString() || '').trim();
      const prevAddr = String(prev.solanaAddress || '');
      if (addr && addr !== prevAddr) {
        patch.solanaAddress = addr;
        changes.push({ family: 'solana', previousAddress: prevAddr, address: addr });
      }
    }
  } catch {}

  const session = Object.keys(patch).length > 0 ? saveGlobalWalletSession(patch) : prev;
  for (const ch of changes) {
    emitWalletAccountChanged({ ...ch, session });
  }
  return { session, changes };
}

/**
 * Subscribe to real-time wallet account switches across Concordium, EVM, Solana,
 * WalletConnect, and cross-tab storage updates. Returns an unsubscribe function.
 */
export function subscribeLiveWalletChanges(handler) {
  installLiveWalletListeners();
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function' || typeof handler !== 'function') {
    return () => {};
  }
  const listener = (ev) => {
    try {
      handler(ev.detail || { family: 'unknown', session: readGlobalWalletSession() });
    } catch {}
  };
  window.addEventListener('wallet-account-changed', listener);
  return () => {
    if (typeof window.removeEventListener === 'function') {
      window.removeEventListener('wallet-account-changed', listener);
    }
  };
}

/**
 * Silently detects already-authorized browser wallets with ZERO user popups, merged with
 * the shared cross-page Agent OS session (so connecting once on `/launch/`, `/services/`, or `/marketplace/`
 * keeps you connected across all pages automatically).
 *
 * All extension probes run in parallel with a strict 1.5s timeout so a locked or stalled
 * wallet extension never blocks page hydration.
 */
export async function silentReconnectWallets() {
  installLiveWalletListeners();
  const saved = readGlobalWalletSession();
  const result = {
    concordiumAddress: typeof saved.concordiumAddress === 'string' ? saved.concordiumAddress : '',
    concordiumDid: typeof saved.concordiumDid === 'string' ? saved.concordiumDid : '',
    evmAddress: typeof saved.evmAddress === 'string' ? saved.evmAddress : '',
    evmChainId: typeof saved.evmChainId === 'string' ? saved.evmChainId : '',
    solanaAddress: typeof saved.solanaAddress === 'string' ? saved.solanaAddress : '',
    passkeyCredentialId: typeof saved.passkeyCredentialId === 'string' ? saved.passkeyCredentialId : '',
    passkeyLabel: typeof saved.passkeyLabel === 'string' ? saved.passkeyLabel : '',
    autoDetected: [],
  };

  const probeCcd = async () => {
    try {
      const ccd = window.concordium;
      if (!ccd && result.concordiumAddress) {
        const mobile = await withTimeout(restoreConcordiumMobileSession('ccd:mainnet', result.concordiumAddress), 2500);
        if (mobile) result.autoDetected.push('concordium');
      }
      if (ccd && typeof ccd.getMostRecentlySelectedAccount === 'function') {
        const acc = await withTimeout(ccd.getMostRecentlySelectedAccount(), 1500);
        const addr = typeof acc === 'string' ? acc.trim() : String(acc?.address || '').trim();
        if (addr) {
          result.concordiumAddress = addr;
          result.concordiumDid = `did:ccd:mainnet:${addr}`;
          result.autoDetected.push('concordium');
        }
      }
    } catch {}
  };

  const probeEvm = async () => {
    try {
      const eth = window.ethereum;
      if (eth?.request) {
        const accounts = await withTimeout(eth.request({ method: 'eth_accounts' }), 1500);
        if (Array.isArray(accounts) && accounts[0]) {
          result.evmAddress = String(accounts[0]);
          const cid = await withTimeout(eth.request({ method: 'eth_chainId' }).catch(() => '0x1'), 1000);
          result.evmChainId = String(cid || '0x1');
          result.autoDetected.push('evm');
        }
      }
    } catch {}
  };

  const probeSol = async () => {
    try {
      const sol = window.phantom?.solana || window.solana;
      if (sol?.connect) {
        const res = await withTimeout(sol.connect({ onlyIfTrusted: true }), 1500);
        const addr = res?.publicKey?.toString?.() || '';
        if (addr) {
          result.solanaAddress = addr;
          result.autoDetected.push('solana');
        }
      }
    } catch {}
  };

  await Promise.allSettled([probeCcd(), probeEvm(), probeSol()]);

  if (result.concordiumAddress || result.evmAddress || result.solanaAddress) {
    saveGlobalWalletSession({
      concordiumAddress: result.concordiumAddress,
      concordiumDid: result.concordiumDid,
      evmAddress: result.evmAddress,
      evmChainId: result.evmChainId,
      solanaAddress: result.solanaAddress,
    });
  }
  return result;
}

function bytesToBase64Url(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

function base64UrlToBytes(b64u) {
  const padded = String(b64u || '').replaceAll('-', '+').replaceAll('_', '/') + '==='.slice((String(b64u || '').length + 3) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const DEFAULT_LOBBY_ORIGIN = 'https://lobby.agent-os-protocol.com';

export function isWebAuthnSupported() {
  return typeof window !== 'undefined' && Boolean(window.PublicKeyCredential) && Boolean(navigator.credentials?.create);
}

/**
 * Bind a server-verified hardware/platform Device Passkey (Face ID / Touch ID / Windows Hello)
 * to the user's verified Concordium identity so returning visits across `/launch/`, `/services/`,
 * `/marketplace/`, and `lobby.agent-os-protocol.com` mint a real 24h Bearer session in 1 tap.
 */
export async function bindGlobalDevicePasskey({
  concordiumAddress,
  concordiumDid,
  lobbyOrigin = DEFAULT_LOBBY_ORIGIN,
  network = 'mainnet',
  label = 'Agent OS Passkey',
  onStatus,
}) {
  if (!isWebAuthnSupported()) {
    throw new Error('Passkeys (WebAuthn) are not supported in this browser.');
  }
  const cleanAccount = String(concordiumAddress || concordiumDid || '')
    .replace(/^did:ccd:(?:mainnet|testnet):/, '')
    .trim();
  if (!cleanAccount) {
    throw new Error('Connect your Concordium Wallet once before binding a Device Passkey.');
  }
  const cleanOrigin = String(lobbyOrigin || DEFAULT_LOBBY_ORIGIN).replace(/\/+$/, '');
  const cleanNet = network === 'testnet' || String(concordiumDid || '').includes(':testnet:') ? 'testnet' : 'mainnet';
  const canonicalDid = `did:ccd:${cleanNet}:${cleanAccount}`;

  let bearer = readSellerSessionToken(cleanAccount);
  if (!bearer) {
    onStatus?.('Approve 1 free Concordium Wallet signature to verify ownership and bind your Device Passkey…');
    bearer = await ensureSellerAuthToken({
      lobbyOrigin: cleanOrigin,
      account: cleanAccount,
      network: cleanNet,
      purposeLabel: 'Device Passkey Binding',
      onStatus,
    });
  }
  if (!bearer) {
    throw new Error('Concordium Wallet verification is required once before binding a server-verified Passkey.');
  }

  onStatus?.('Requesting server Passkey registration challenge…');
  let chRes = await fetch(`${cleanOrigin}/api/v1/marketplace/passkey/register/challenge`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` },
    body: JSON.stringify({}),
  });
  if (chRes.status === 401) {
    clearSellerSessionToken();
    bearer = await ensureSellerAuthToken({
      lobbyOrigin: cleanOrigin,
      account: cleanAccount,
      network: cleanNet,
      purposeLabel: 'Device Passkey Binding',
      forceRefresh: true,
      onStatus,
    });
    if (!bearer) throw new Error('Concordium Wallet session required to bind Passkey.');
    chRes = await fetch(`${cleanOrigin}/api/v1/marketplace/passkey/register/challenge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` },
      body: JSON.stringify({}),
    });
  }
  const chData = await chRes.json().catch(() => ({}));
  if (!chRes.ok || !chData?.ok || !chData?.challengeId || !chData?.challenge) {
    throw new Error(chData?.error || `Could not start Passkey registration (HTTP ${chRes.status})`);
  }

  onStatus?.('Touch Face ID / Touch ID / Windows Hello to create your Agent OS Passkey…');
  const cred = await navigator.credentials.create({
    publicKey: {
      challenge: base64UrlToBytes(chData.challenge),
      rp: { name: chData.rpName || 'Agent OS Protocol', id: chData.rpId || window.location.hostname },
      user: {
        id: base64UrlToBytes(chData.user.id).slice(0, 64),
        name: chData.user.name || canonicalDid,
        displayName: label || chData.user.displayName || 'Agent OS Passkey',
      },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 },
      ],
      excludeCredentials: Array.isArray(chData.excludeCredentials)
        ? chData.excludeCredentials.map((c) => ({ type: 'public-key', id: base64UrlToBytes(c.id) }))
        : [],
      authenticatorSelection: {
        residentKey: 'preferred',
        userVerification: 'preferred',
      },
      timeout: 60_000,
    },
  });
  if (!cred || !('rawId' in cred) || !cred.response) {
    throw new Error('Passkey registration was cancelled.');
  }
  const attResp = cred.response;
  if (typeof attResp.getPublicKey !== 'function') {
    throw new Error('This browser does not expose WebAuthn SPKI public keys (getPublicKey). Update your browser or use Concordium Wallet.');
  }
  const pubKeyBuf = attResp.getPublicKey();
  if (!pubKeyBuf) {
    throw new Error('Browser did not return a Passkey public key for server verification.');
  }
  const credId = bytesToBase64Url(new Uint8Array(cred.rawId));
  const clientDataJSON = bytesToBase64Url(new Uint8Array(attResp.clientDataJSON));
  const publicKeySpki = bytesToBase64Url(new Uint8Array(pubKeyBuf));
  const authenticatorData = typeof attResp.getAuthenticatorData === 'function'
    ? bytesToBase64Url(new Uint8Array(attResp.getAuthenticatorData()))
    : undefined;

  onStatus?.('Verifying and saving Passkey public key on server…');
  const verRes = await fetch(`${cleanOrigin}/api/v1/marketplace/passkey/register/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` },
    body: JSON.stringify({
      challengeId: chData.challengeId,
      credentialId: credId,
      clientDataJSON,
      publicKeySpki,
      ...(authenticatorData ? { authenticatorData } : {}),
      label,
    }),
  });
  const verData = await verRes.json().catch(() => ({}));
  if (!verRes.ok || !verData?.ok) {
    throw new Error(verData?.error || `Server Passkey verification failed (HTTP ${verRes.status})`);
  }

  saveGlobalWalletSession({
    concordiumAddress: cleanAccount,
    concordiumDid: canonicalDid,
    passkeyCredentialId: credId,
    passkeyLabel: label,
    passkeyRpId: chData.rpId || window.location.hostname,
    passkeyServerBound: true,
    passkeyBoundAt: new Date().toISOString(),
  });
  return {
    credentialId: credId,
    concordiumAddress: cleanAccount,
    concordiumDid: canonicalDid,
    serverBound: true,
  };
}

/**
 * Authenticate with the server using the user's registered Device Passkey and mint a real
 * 24h signed Bearer session token (zero Concordium wallet signature prompt required!).
 */
export async function unlockGlobalDevicePasskey({
  lobbyOrigin = DEFAULT_LOBBY_ORIGIN,
  account = '',
  lobbyId = '',
  onStatus,
} = {}) {
  if (!isWebAuthnSupported()) {
    throw new Error('Passkeys (WebAuthn) are not supported in this browser.');
  }
  const saved = readGlobalWalletSession();
  const cleanAccount = String(account || saved.concordiumAddress || '')
    .replace(/^did:ccd:(?:mainnet|testnet):/, '')
    .trim();
  const cleanOrigin = String(lobbyOrigin || DEFAULT_LOBBY_ORIGIN).replace(/\/+$/, '');

  onStatus?.('Requesting server Passkey sign-in challenge…');
  const chRes = await fetch(`${cleanOrigin}/api/v1/marketplace/passkey/login/challenge`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ...(cleanAccount ? { account: cleanAccount } : {}),
      ...(saved.passkeyCredentialId ? { credentialId: saved.passkeyCredentialId } : {}),
      ...(lobbyId ? { lobbyId } : {}),
    }),
  });
  const chData = await chRes.json().catch(() => ({}));
  if (!chRes.ok || !chData?.ok || !chData?.challengeId || !chData?.challenge) {
    const err = new Error(chData?.error || `Could not start Passkey sign-in (HTTP ${chRes.status})`);
    err.code = chData?.code || `HTTP_${chRes.status}`;
    throw err;
  }

  const allowCredentials = Array.isArray(chData.allowCredentials) && chData.allowCredentials.length > 0
    ? chData.allowCredentials.map((c) => ({ type: 'public-key', id: base64UrlToBytes(c.id) }))
    : (saved.passkeyCredentialId ? [{ type: 'public-key', id: base64UrlToBytes(saved.passkeyCredentialId) }] : []);

  onStatus?.('Confirm with Face ID / Touch ID / Windows Hello to sign in…');
  let assertion;
  try {
    assertion = await navigator.credentials.get({
      publicKey: {
        challenge: base64UrlToBytes(chData.challenge),
        rpId: chData.rpId || saved.passkeyRpId || window.location.hostname,
        ...(allowCredentials.length > 0 ? { allowCredentials } : {}),
        userVerification: 'preferred',
        timeout: 60_000,
      },
    });
  } catch (credErr) {
    const err = new Error(credErr instanceof Error ? credErr.message : 'Passkey verification was cancelled.');
    if (credErr?.name === 'NotAllowedError' || credErr?.name === 'AbortError' || /cancel/i.test(err.message)) {
      err.code = 'PASSKEY_CANCELLED';
    }
    throw err;
  }
  if (!assertion || !('rawId' in assertion) || !assertion.response) {
    const err = new Error('Passkey verification was cancelled.');
    err.code = 'PASSKEY_CANCELLED';
    throw err;
  }
  const resp = assertion.response;
  const credentialId = bytesToBase64Url(new Uint8Array(assertion.rawId));

  onStatus?.('Verifying Passkey signature with server…');
  const verRes = await fetch(`${cleanOrigin}/api/v1/marketplace/passkey/login/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      challengeId: chData.challengeId,
      credentialId,
      clientDataJSON: bytesToBase64Url(new Uint8Array(resp.clientDataJSON)),
      authenticatorData: bytesToBase64Url(new Uint8Array(resp.authenticatorData)),
      signature: bytesToBase64Url(new Uint8Array(resp.signature)),
      ...(lobbyId ? { lobbyId } : {}),
    }),
  });
  const verData = await verRes.json().catch(() => ({}));
  if (!verRes.ok || !verData?.ok || !verData?.token) {
    const err = new Error(verData?.error || `Passkey sign-in rejected (HTTP ${verRes.status})`);
    err.code = verData?.code || `HTTP_${verRes.status}`;
    throw err;
  }

  const verifiedAddr = String(verData.address || cleanAccount || '');
  const verifiedDid = String(verData.canonicalDid || verData.identityRef || (verifiedAddr ? `did:ccd:mainnet:${verifiedAddr}` : ''));
  saveSellerSessionToken({
    account: verifiedAddr,
    token: verData.token,
    identityRef: verifiedDid,
  });
  if (verData.lobbyToken && verData.lobbyId) {
    saveLobbySessionToken({
      lobbyId: verData.lobbyId,
      account: verifiedAddr,
      token: verData.lobbyToken,
      identityRef: verifiedDid,
    });
  }
  const merged = saveGlobalWalletSession({
    concordiumAddress: verifiedAddr,
    concordiumDid: verifiedDid,
    passkeyCredentialId: credentialId,
    passkeyRpId: chData.rpId || window.location.hostname,
    passkeyServerBound: true,
  });
  return {
    ...merged,
    token: verData.token,
    lobbyToken: verData.lobbyToken || '',
    lobbyId: verData.lobbyId || '',
    isPlatformAdmin: Boolean(verData.isPlatformAdmin),
    serverVerified: true,
  };
}

const inFlightSellerAuth = new Map();

/**
 * Ensures the browser has a valid 24h cryptographically signed Concordium Seller Session token
 * (`Authorization: Bearer <token>`), signing a short single-use challenge once via Concordium Wallet.
 * Pass `forceRefresh: true` after a 401 `SELLER_AUTH_INVALID` response (e.g. server restart) so
 * stale `sessionStorage` tokens are evicted and re-signed instead of looping forever.
 */
export async function ensureSellerAuthToken({
  lobbyOrigin,
  account,
  network = 'mainnet',
  purposeLabel = 'Seller Studio & Spend Control',
  forceRefresh = false,
  onStatus,
}) {
  const cleanAccount = String(account || '').replace(/^did:ccd:(?:mainnet|testnet):/, '').trim();
  if (!cleanAccount) throw new Error('Connect your Concordium Wallet first.');
  const cleanNetwork = concordiumChainId(network).slice(4);

  if (forceRefresh) {
    clearSellerSessionToken();
  } else {
    const cached = readSellerSessionToken(cleanAccount);
    if (cached) return cached;
  }

  const ccd = (typeof window !== 'undefined' && window.concordium) ||
    getActiveConcordiumMobileConnector(cleanNetwork, cleanAccount) ||
    (await restoreConcordiumMobileSession(cleanNetwork, cleanAccount))?.connector;
  if (!ccd || typeof ccd.signMessage !== 'function') {
    return '';
  }

  const cleanOrigin = String(lobbyOrigin || 'https://lobby.agent-os-protocol.com').replace(/\/+$/, '');
  const dedupKey = `${cleanOrigin}|${cleanNetwork}|${cleanAccount}`;
  const existing = inFlightSellerAuth.get(dedupKey);
  if (existing) return existing;

  const run = (async () => {
    onStatus?.(`Requesting 1-time Concordium signature challenge for ${purposeLabel} (valid 24h)…`);
    const chRes = await fetch(`${cleanOrigin}/api/v1/marketplace/seller-auth/challenge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ account: cleanAccount, network: cleanNetwork }),
    });
    const chData = await chRes.json().catch(() => ({}));
    if (!chRes.ok || !chData?.ok || !chData?.challenge) {
      throw new Error(chData?.error || `Could not create owner auth challenge (HTTP ${chRes.status})`);
    }

    onStatus?.(`Approve the 1-time free signature in Concordium Wallet to unlock ${purposeLabel} (24h session)…`);
    const signature = await ccd.signMessage(cleanAccount, chData.challenge);
    if (!signature) throw new Error('Concordium wallet signature was cancelled.');

    const verRes = await fetch(`${cleanOrigin}/api/v1/marketplace/seller-auth/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        account: cleanAccount,
        challengeId: chData.challengeId,
        sessionId: chData.sessionId,
        signature,
      }),
    });
    const verData = await verRes.json().catch(() => ({}));
    if (!verRes.ok || !verData?.ok || !verData?.token) {
      throw new Error(verData?.error || 'Concordium wallet signature verification failed.');
    }

    saveSellerSessionToken({
      account: cleanAccount,
      token: verData.token,
      identityRef: verData.identityRef || `did:ccd:${cleanNetwork}:${cleanAccount}`,
    });
    return verData.token;
  })();

  inFlightSellerAuth.set(dedupKey, run);
  try {
    return await run;
  } finally {
    inFlightSellerAuth.delete(dedupKey);
  }
}

const LOBBY_SESSION_STORAGE_PREFIX = 'agent_os_lobby_session_v1:';

export function clearLobbySessionToken(lobbyId) {
  if (!lobbyId) return;
  try {
    sessionStorage.removeItem(`${LOBBY_SESSION_STORAGE_PREFIX}${lobbyId}`);
  } catch {}
}

export function readLobbySessionToken(lobbyId, account) {
  if (!lobbyId) return '';
  try {
    const raw = sessionStorage.getItem(`${LOBBY_SESSION_STORAGE_PREFIX}${lobbyId}`);
    if (!raw) return '';
    const data = JSON.parse(raw);
    if (!data?.token) return '';
    if (account && data.account && String(data.account) !== String(account)) return '';
    if (typeof data.expiresAt === 'number' && data.expiresAt <= Date.now() + 60_000) return '';
    return String(data.token);
  } catch {
    return '';
  }
}

export function saveLobbySessionToken({ lobbyId, account, token, identityRef }) {
  if (!lobbyId || !token) return;
  try {
    sessionStorage.setItem(
      `${LOBBY_SESSION_STORAGE_PREFIX}${lobbyId}`,
      JSON.stringify({
        lobbyId,
        account,
        token,
        identityRef,
        expiresAt: Date.now() + 23 * 60 * 60 * 1000,
      }),
    );
  } catch {}
}

const inFlightLobbyAuth = new Map();

/**
 * Authenticates directly against a specific Swarm Lobby's `/api/v1/agent-lobby/auth/challenge`
 * + `/auth/verify-wallet` endpoints so `/marketplace/` works 100% independently of Lobby/Panel.
 * Deduplicates concurrent requests for the same (origin, lobbyId, account) so only 1 wallet prompt fires.
 */
export async function ensureLobbySessionToken({ lobbyOrigin, lobbyId, account, onStatus, forceRefresh = false }) {
  const cleanAccount = String(account || '').replace(/^did:ccd:(?:mainnet|testnet):/, '').trim();
  const cleanLobbyId = String(lobbyId || '').trim();
  if (!cleanAccount) throw new Error('Connect your Concordium Wallet first.');
  if (!cleanLobbyId) throw new Error('Select or create a Lobby first.');

  if (!forceRefresh) {
    const cached = readLobbySessionToken(cleanLobbyId, cleanAccount);
    if (cached) return cached;
  }

  const cleanOrigin = String(lobbyOrigin || 'https://lobby.agent-os-protocol.com').replace(/\/+$/, '');
  const dedupKey = `${cleanOrigin}|${cleanLobbyId}|${cleanAccount}`;
  if (inFlightLobbyAuth.has(dedupKey)) {
    return await inFlightLobbyAuth.get(dedupKey);
  }

  const run = (async () => {
    const ccd = window.concordium || getActiveConcordiumMobileConnector('mainnet', cleanAccount) ||
      (await restoreConcordiumMobileSession('mainnet', cleanAccount))?.connector;
    if (!ccd || typeof ccd.signMessage !== 'function') {
      throw new Error('Connect a Concordium wallet to sign the free Lobby Marketplace login challenge.');
    }
    // Wake the Concordium browser extension channel cleanly before signMessage,
    // and respect explicit user rejection/cancellation instead of proceeding into a second prompt!
    if (typeof ccd.connect === 'function') {
      let conn;
      try {
        conn = await ccd.connect();
      } catch (connErr) {
        const err = new Error(connErr instanceof Error ? connErr.message : 'Concordium wallet connection was rejected.');
        err.code = 'WALLET_CONNECT_CANCELLED';
        throw err;
      }
      if (!conn || (typeof conn === 'string' ? conn : conn.address) !== cleanAccount) {
        const err = new Error('Concordium wallet connection was cancelled.');
        err.code = 'WALLET_CONNECT_CANCELLED';
        throw err;
      }
    }

    onStatus?.('Requesting Concordium wallet sign-in challenge for this Lobby…');
    const chRes = await fetch(`${cleanOrigin}/api/v1/agent-lobby/auth/challenge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ account: cleanAccount, lobby_id: cleanLobbyId, network: 'mainnet' }),
    });
    const chData = await chRes.json().catch(() => ({}));
    if (!chRes.ok || !chData?.challenge_id || !chData?.challenge) {
      throw new Error(chData?.error || `Could not create Lobby sign-in challenge (HTTP ${chRes.status})`);
    }

    onStatus?.('Approve the free 1-time signature in Concordium Wallet to unlock Task Bounties & Specialists…');
    let signature;
    try {
      signature = await ccd.signMessage(cleanAccount, chData.challenge);
    } catch (sigErr) {
      const err = new Error(sigErr instanceof Error ? sigErr.message : 'Concordium wallet signature was cancelled.');
      err.code = 'WALLET_SIGN_CANCELLED';
      throw err;
    }
    if (!signature) {
      const err = new Error('Concordium wallet signature was cancelled.');
      err.code = 'WALLET_SIGN_CANCELLED';
      throw err;
    }

    const verRes = await fetch(`${cleanOrigin}/api/v1/agent-lobby/auth/verify-wallet`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        challenge_id: chData.challenge_id,
        account: cleanAccount,
        signature,
        session_id: chData.session_id,
      }),
    });
    const verData = await verRes.json().catch(() => ({}));
    if (!verRes.ok || !verData?.token) {
      throw new Error(verData?.error || 'Lobby wallet signature verification failed.');
    }

    saveLobbySessionToken({
      lobbyId: cleanLobbyId,
      account: cleanAccount,
      token: verData.token,
      identityRef: verData.identity_ref || `did:ccd:mainnet:${cleanAccount}`,
    });
    return verData.token;
  })();

  inFlightLobbyAuth.set(dedupKey, run);
  try {
    return await run;
  } finally {
    inFlightLobbyAuth.delete(dedupKey);
  }
}

/**
 * Replaces ugly native browser white-background numeric spin buttons with sleek dark-background,
 * cyan-arrow stepper controls matching the Agent OS dark glassmorphic design system.
 */
export function enhanceDarkNumberInputs(root = document) {
  if (typeof document === 'undefined') return;
  if (!document.getElementById('aos-dark-number-stepper-css')) {
    const style = document.createElement('style');
    style.id = 'aos-dark-number-stepper-css';
    style.textContent = `
      html { color-scheme: dark; }
      input[type="number"]::-webkit-inner-spin-button,
      input[type="number"]::-webkit-outer-spin-button {
        -webkit-appearance: none;
        margin: 0;
      }
      input[type="number"] {
        -moz-appearance: textfield;
        appearance: textfield;
        color-scheme: dark;
      }
      /* Reserve a real column for both controls at every zoom and pointer size.
         A vertical overlay cannot fit two 44px targets into one input row. */
      .aos-num-wrap {
        display: grid;
        grid-template-columns: minmax(0, 1fr) auto;
        align-items: stretch;
        gap: 4px;
        width: 100%;
        min-width: 0;
      }
      .aos-num-wrap > input[type="number"] {
        width: 100%;
        min-height: 44px;
        min-width: 0;
      }
      .aos-num-steppers { display: flex; gap: 4px; }
      .aos-num-step-btn {
        flex: 0 0 44px;
        min-width: 44px;
        min-height: 44px;
        padding: 0;
        margin: 0;
        border: 1px solid #316677;
        border-radius: 8px;
        background: #0b1c30;
        color: #4ce4cd;
        font: 600 20px/1 system-ui, sans-serif;
        cursor: pointer;
      }
      .aos-num-step-btn:hover { background: #123847; border-color: #4ce4cd; }
      .aos-num-step-btn:focus-visible { outline: 3px solid #83d4ff; outline-offset: 1px; }
      .aos-num-wrap > input:is(:disabled, [readonly]) + .aos-num-steppers {
        opacity: .5;
        pointer-events: none;
      }
    `;
    document.head.appendChild(style);
  }
  const inputs = root.querySelectorAll('input[type="number"]');
  inputs.forEach((input) => {
    if (input.dataset.aosNumEnhanced === '1' || input.closest('.aos-num-wrap')) return;
    input.dataset.aosNumEnhanced = '1';
    const wrap = document.createElement('span');
    wrap.className = 'aos-num-wrap';
    input.parentNode?.insertBefore(wrap, input);
    wrap.appendChild(input);

    const steppers = document.createElement('span');
    steppers.className = 'aos-num-steppers';

    const bump = (dir) => {
      if (input.disabled || input.readOnly) return;
      const rawStep = input.getAttribute('step');
      const stepNum = rawStep && rawStep !== 'any' && Number.isFinite(Number(rawStep)) && Number(rawStep) > 0
        ? Number(rawStep)
        : 1;
      const cur = Number.isFinite(Number(input.value)) && input.value !== '' ? Number(input.value) : 0;
      const minVal = input.getAttribute('min') !== null && input.getAttribute('min') !== '' ? Number(input.getAttribute('min')) : -Infinity;
      const maxVal = input.getAttribute('max') !== null && input.getAttribute('max') !== '' ? Number(input.getAttribute('max')) : Infinity;
      let next = cur + dir * stepNum;
      if (next < minVal) next = minVal;
      if (next > maxVal) next = maxVal;
      next = Math.round(next * 1_000_000) / 1_000_000;
      input.value = String(next);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    };

    const up = document.createElement('button');
    up.type = 'button';
    up.className = 'aos-num-step-btn';
    up.setAttribute('aria-label', 'Increase value');
    up.tabIndex = -1;
    up.textContent = '+';
    up.addEventListener('click', () => bump(1));

    const down = document.createElement('button');
    down.type = 'button';
    down.className = 'aos-num-step-btn';
    down.setAttribute('aria-label', 'Decrease value');
    down.tabIndex = -1;
    down.textContent = '−';
    down.addEventListener('click', () => bump(-1));

    steppers.appendChild(down);
    steppers.appendChild(up);
    wrap.appendChild(steppers);
  });
}

/**
 * Wires the responsive hamburger toggle button (`.mobile-menu-toggle`) on standalone pages
 * (`/launch/`, `/services/`, `/marketplace/`) and upgrades native number spinners to dark/cyan steppers.
 */
export function initMobileNavToggle() {
  enhanceDarkNumberInputs();
  const toggle = document.querySelector('.mobile-menu-toggle');
  const nav = document.getElementById('primary-nav');
  if (!toggle || !nav) return;
  const setOpen = (open) => {
    nav.classList.toggle('mobile-active', open);
    toggle.classList.toggle('active', open);
    toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    document.body.classList.toggle('mobile-nav-open', open);
  };
  toggle.addEventListener('click', () => {
    setOpen(!nav.classList.contains('mobile-active'));
  });
  nav.querySelectorAll('a').forEach((link) => {
    link.addEventListener('click', () => setOpen(false));
  });
}

/**
 * Validates `?pack=<slug>&version=<ver>` query parameters from Marketplace signed-pack links,
 * fetches and verifies the live package manifest from the Lobby Registry, and renders an explicit
 * user confirmation banner before applying anything to Seller Studio or Launch.
 */
export async function initSelectedMarketplacePackBanner({
  lobbyOrigin = DEFAULT_LOBBY_ORIGIN,
  destinationLabel = 'this page',
  onApplyPack,
} = {}) {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null;
  const params = new URLSearchParams(window.location.search);
  const rawSlug = String(params.get('pack') || '').trim();
  const rawVersion = String(params.get('version') || '').trim();
  if (!rawSlug) return null;

  const anchor = document.querySelector('main') || document.body;
  const cleanOrigin = String(lobbyOrigin || DEFAULT_LOBBY_ORIGIN).replace(/\/+$/, '');
  const fetchAndVerifyPack = async (pinned = null) => {
    const res = await fetch(`${cleanOrigin}/api/v1/marketplace/packages/${encodeURIComponent(rawSlug)}`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data?.ok !== true) {
      return {
        ok: false,
        title: `Signed Pack "${rawSlug}" Unavailable in Registry`,
        detail: 'Could not verify this package manifest from the live registry (removed, suspended, or unavailable). No fields were modified.',
      };
    }
    if (data.revoked !== false) {
      return {
        ok: false,
        title: `Signed Pack "${rawSlug}" Rejected (Revoked or Unverified Status)`,
        detail: 'This package is revoked or missing an explicit non-revoked registry status. No fields were modified.',
      };
    }
    const pkg = data.package && typeof data.package === 'object' ? data.package : null;
    const manifest = pkg?.manifest && typeof pkg.manifest === 'object' ? pkg.manifest : null;
    if (!pkg || !manifest) {
      return {
        ok: false,
        title: `Invalid Registry Response for "${rawSlug}"`,
        detail: 'Registry detail response is missing package manifest metadata. No fields were modified.',
      };
    }
    const listingSlug = String(pkg.slug || '').trim();
    const manifestPackageId = String(manifest.packageId || '').trim();
    const manifestLegacySlug = manifest.slug !== undefined && manifest.slug !== null ? String(manifest.slug).trim() : '';
    if (
      listingSlug !== rawSlug ||
      manifestPackageId !== rawSlug ||
      (manifestLegacySlug && manifestLegacySlug !== rawSlug)
    ) {
      return {
        ok: false,
        title: `Pack Identifier Mismatch for "${rawSlug}"`,
        detail: 'Listing slug and manifest packageId do not match the requested pack. No fields were modified.',
      };
    }
    const manifestVersion = String(manifest.version || '').trim();
    const expectedVersion = pinned?.version || rawVersion;
    if (!manifestVersion || (expectedVersion && manifestVersion !== expectedVersion)) {
      return {
        ok: false,
        title: `Pack Version Mismatch for "${rawSlug}"`,
        detail: expectedVersion
          ? `Expected v${expectedVersion}, but live registry manifest reports ${manifestVersion ? `v${manifestVersion}` : 'no version'}. No fields were modified.`
          : 'Registry manifest is missing a package version. No fields were modified.',
      };
    }
    const pkgPublisher = String(pkg.publisherDid || '').trim();
    const manifestPublisher = String(manifest.publisherDid || '').trim();
    if ((!pkgPublisher && !manifestPublisher) || (pkgPublisher && manifestPublisher && pkgPublisher !== manifestPublisher)) {
      return {
        ok: false,
        title: `Publisher Consistency Check Failed for "${rawSlug}"`,
        detail: 'Listing publisherDid and manifest publisherDid are missing or inconsistent. No fields were modified.',
      };
    }
    const resolvedPublisher = pkgPublisher || manifestPublisher;
    const resolvedSha256 = String(manifest.artifactSha256 || '').trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(resolvedSha256)) {
      return {
        ok: false,
        title: `Missing or Invalid Artifact Digest for "${rawSlug}"`,
        detail: 'Live registry manifest is missing a valid SHA-256 artifact digest. No fields were modified.',
      };
    }
    const resolvedTitle = String(manifest.title || rawSlug);
    const resolvedKind = String(manifest.kind || 'skill-pack');
    const resolvedDescription = String(manifest.description || '');
    const livePack = {
      slug: rawSlug,
      packageId: manifestPackageId,
      title: resolvedTitle,
      version: manifestVersion,
      kind: resolvedKind,
      description: resolvedDescription,
      publisherDid: resolvedPublisher,
      artifactSha256: resolvedSha256,
      revoked: false,
      manifest,
    };
    if (pinned) {
      if (pinned.publisherDid && resolvedPublisher !== pinned.publisherDid) {
        return {
          ok: false,
          title: `Pack Publisher Changed for "${rawSlug}"`,
          detail: 'Live registry publisher no longer matches the reviewed pack. No fields were modified.',
        };
      }
      if (resolvedSha256 !== pinned.artifactSha256) {
        return {
          ok: false,
          title: `Pack Digest Changed for "${rawSlug}"`,
          detail: 'Live registry artifact digest changed after initial review. Reload and re-verify before applying.',
        };
      }
      if (
        resolvedTitle !== pinned.title ||
        resolvedDescription !== pinned.description ||
        resolvedKind !== pinned.kind
      ) {
        return {
          ok: false,
          reviewChanged: true,
          updatedPack: livePack,
          title: `Pack Instructions Updated for "${resolvedTitle}" (v${manifestVersion}) — Fresh Confirmation Required`,
          detail: `Reviewed text changed since this banner loaded. New instructions: ${resolvedDescription || '(empty)'} — Publisher: ${resolvedPublisher}. Review the updated text above and click Confirm again to prefill.`,
        };
      }
    }
    return {
      ok: true,
      pack: livePack,
    };
  };

  let currentBanner = null;
  let bannerGeneration = 0;
  const renderBanner = ({ title, detail, isError = false, pack = null }) => {
    const thisGen = ++bannerGeneration;
    const existingBanner = currentBanner || document.getElementById('aos-selected-pack-banner');
    if (existingBanner) existingBanner.remove();
    const banner = document.createElement('section');
    currentBanner = banner;
    banner.id = 'aos-selected-pack-banner';
    banner.setAttribute('role', 'status');
    banner.style.cssText =
      'margin:12px auto 16px;max-width:1160px;padding:12px 16px;border-radius:12px;font-size:13px;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;';
    anchor.insertBefore(banner, anchor.firstChild);
    banner.style.background = isError ? 'rgba(127,29,29,0.28)' : 'rgba(0,229,212,0.08)';
    banner.style.border = isError ? '1px solid rgba(248,113,113,0.45)' : '1px solid rgba(0,229,212,0.4)';
    banner.style.color = isError ? '#fecaca' : '#e2e8f0';

    const textCol = document.createElement('div');
    textCol.style.flex = '1 1 260px';
    const strong = document.createElement('strong');
    strong.style.display = 'block';
    strong.style.color = isError ? '#fca5a5' : '#00e5d4';
    strong.textContent = title;
    const sub = document.createElement('span');
    sub.style.fontSize = '12px';
    sub.textContent = detail;
    textCol.appendChild(strong);
    textCol.appendChild(sub);
    banner.appendChild(textCol);

    const actions = document.createElement('div');
    actions.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;align-items:center;';
    if (pack && typeof onApplyPack === 'function') {
      const applyBtn = document.createElement('button');
      applyBtn.type = 'button';
      applyBtn.id = 'btn-confirm-apply-pack';
      applyBtn.textContent = `Confirm Prefill Instructions (${destinationLabel})`;
      applyBtn.style.cssText =
        'cursor:pointer;border:none;border-radius:8px;padding:7px 12px;font-size:12.5px;font-weight:700;background:#00e5d4;color:#021014;';
      applyBtn.addEventListener('click', async () => {
        if (thisGen !== bannerGeneration) return;
        applyBtn.disabled = true;
        applyBtn.textContent = 'Re-verifying live registry…';
        try {
          const liveCheck = await fetchAndVerifyPack({
            publisherDid: pack.publisherDid,
            version: pack.version,
            artifactSha256: pack.artifactSha256,
            kind: pack.kind,
            title: pack.title,
            description: pack.description,
          });
          // Dismissing or superseding the banner cancels the in-flight confirmation cleanly!
          if (thisGen !== bannerGeneration) return;
          if (!liveCheck.ok) {
            renderBanner({
              title: liveCheck.title,
              detail: liveCheck.detail,
              isError: !liveCheck.reviewChanged,
              pack: liveCheck.reviewChanged ? liveCheck.updatedPack : null,
            });
            return;
          }
          onApplyPack(liveCheck.pack);
          applyBtn.textContent = '✓ Instructions Prefilled';
          sub.textContent = `Prefilled instructions from verified pack "${liveCheck.pack.title}" (${liveCheck.pack.slug} v${liveCheck.pack.version}). No binary artifact was attached and no Spend Control fields were changed.`;
        } catch {
          if (thisGen !== bannerGeneration) return;
          renderBanner({
            title: `Could Not Re-Verify Pack "${rawSlug}"`,
            detail: 'Live registry recheck failed at confirmation time. No fields were modified.',
            isError: true,
          });
        }
      });
      actions.appendChild(applyBtn);
    }
    const dismissBtn = document.createElement('button');
    dismissBtn.type = 'button';
    dismissBtn.textContent = 'Dismiss';
    dismissBtn.style.cssText =
      'cursor:pointer;border:1px solid rgba(148,163,184,0.35);border-radius:8px;padding:6px 10px;font-size:12px;background:rgba(15,23,42,0.85);color:#e2e8f0;';
    dismissBtn.addEventListener('click', () => {
      bannerGeneration += 1;
      currentBanner = null;
      banner.remove();
    });
    actions.appendChild(dismissBtn);
    banner.appendChild(actions);
    return banner;
  };

  if (!/^[a-z0-9][a-z0-9._-]{1,80}$/i.test(rawSlug)) {
    renderBanner({
      title: 'Invalid Marketplace Pack Identifier',
      detail: 'The ?pack= query parameter was rejected because it does not match a valid package slug.',
      isError: true,
    });
    return null;
  }

  try {
    const initial = await fetchAndVerifyPack(null);
    if (!initial.ok) {
      renderBanner({
        title: initial.title,
        detail: initial.detail,
        isError: true,
      });
      return null;
    }
    const verifiedPack = initial.pack;
    renderBanner({
      title: `Selected Signed Pack: ${verifiedPack.title} (${verifiedPack.slug} · v${verifiedPack.version})`,
      detail: `Publisher: ${verifiedPack.publisherDid} · ${verifiedPack.description || 'Verified registry metadata loaded.'} Clicking confirm re-verifies live registry status and prefills descriptive instructions only (does not attach an executable artifact or change any Spend Control limits).`,
      pack: verifiedPack,
    });
    return verifiedPack;
  } catch {
    renderBanner({
      title: `Could Not Verify Pack "${rawSlug}"`,
      detail: 'Network error while verifying the package manifest from the live registry. No fields were modified.',
      isError: true,
    });
    return null;
  }
}
