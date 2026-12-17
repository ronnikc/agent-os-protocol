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
  } catch {}
}

export function clearSellerSessionToken() {
  try {
    sessionStorage.removeItem(SELLER_SESSION_STORAGE_KEY);
  } catch {}
}

function withTimeout(promise, ms = 1500) {
  return Promise.race([
    Promise.resolve(promise),
    new Promise((resolve) => setTimeout(() => resolve(null), ms)),
  ]);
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

export function isWebAuthnSupported() {
  return typeof window !== 'undefined' && Boolean(window.PublicKeyCredential) && Boolean(navigator.credentials?.create);
}

/**
 * Bind a hardware/platform Device Passkey (Face ID / Touch ID / Windows Hello) to the user's
 * connected Concordium identity so returning visits across `/launch/` and `/marketplace/` unlock in 1 tap.
 */
export async function bindGlobalDevicePasskey({ concordiumAddress, concordiumDid, label = 'Agent OS Passkey' }) {
  if (!isWebAuthnSupported()) {
    throw new Error('Passkeys (WebAuthn) are not supported in this browser.');
  }
  if (!concordiumAddress) {
    throw new Error('Connect your Concordium Wallet once before binding a Device Passkey.');
  }
  const challenge = new Uint8Array(32);
  crypto.getRandomValues(challenge);
  const userId = new TextEncoder().encode(concordiumDid || `did:ccd:mainnet:${concordiumAddress}`).slice(0, 64);

  const cred = await navigator.credentials.create({
    publicKey: {
      challenge,
      rp: { name: 'Agent OS Protocol', id: window.location.hostname },
      user: {
        id: userId,
        name: `${concordiumAddress.slice(0, 10)}…${concordiumAddress.slice(-6)}`,
        displayName: label,
      },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 },
      ],
      authenticatorSelection: {
        residentKey: 'preferred',
        userVerification: 'preferred',
      },
      timeout: 60_000,
    },
  });
  if (!cred || !('rawId' in cred)) {
    throw new Error('Passkey registration was cancelled.');
  }
  const credId = bytesToBase64Url(new Uint8Array(cred.rawId));
  saveGlobalWalletSession({
    concordiumAddress,
    concordiumDid: concordiumDid || `did:ccd:mainnet:${concordiumAddress}`,
    passkeyCredentialId: credId,
    passkeyLabel: label,
    passkeyBoundAt: new Date().toISOString(),
  });
  return { credentialId: credId, concordiumAddress, concordiumDid: concordiumDid || `did:ccd:mainnet:${concordiumAddress}` };
}

/**
 * Unlock the saved Agent OS global wallet profile using the user's registered Device Passkey.
 */
export async function unlockGlobalDevicePasskey() {
  if (!isWebAuthnSupported()) {
    throw new Error('Passkeys (WebAuthn) are not supported in this browser.');
  }
  const saved = readGlobalWalletSession();
  if (!saved.passkeyCredentialId || !saved.concordiumAddress) {
    throw new Error('No Device Passkey is bound on this device yet. Connect your Concordium Wallet first, then click "Bind Device Passkey".');
  }
  const challenge = new Uint8Array(32);
  crypto.getRandomValues(challenge);
  const assertion = await navigator.credentials.get({
    publicKey: {
      challenge,
      rpId: window.location.hostname,
      allowCredentials: [
        {
          type: 'public-key',
          id: base64UrlToBytes(saved.passkeyCredentialId),
        },
      ],
      userVerification: 'preferred',
      timeout: 60_000,
    },
  });
  if (!assertion) throw new Error('Passkey verification was cancelled.');
  return saved;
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
  const cleanNetwork = network === 'testnet' || network === 'ccd:testnet' ? 'testnet' : 'mainnet';

  if (forceRefresh) {
    clearSellerSessionToken();
  } else {
    const cached = readSellerSessionToken(cleanAccount);
    if (cached) return cached;
  }

  const ccd = window.concordium;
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

/**
 * Authenticates directly against a specific Swarm Lobby's `/api/v1/agent-lobby/auth/challenge`
 * + `/auth/verify-wallet` endpoints so `/marketplace/` works 100% independently of Lobby/Panel.
 */
export async function ensureLobbySessionToken({ lobbyOrigin, lobbyId, account, onStatus }) {
  const cleanAccount = String(account || '').replace(/^did:ccd:(?:mainnet|testnet):/, '').trim();
  const cleanLobbyId = String(lobbyId || '').trim();
  if (!cleanAccount) throw new Error('Connect your Concordium Wallet first.');
  if (!cleanLobbyId) throw new Error('Select or create a Lobby first.');

  const cached = readLobbySessionToken(cleanLobbyId, cleanAccount);
  if (cached) return cached;

  const ccd = window.concordium;
  if (!ccd || typeof ccd.signMessage !== 'function') {
    throw new Error('Concordium Browser Wallet is required to sign the free Lobby Marketplace login challenge.');
  }

  const cleanOrigin = String(lobbyOrigin || 'https://lobby.agent-os-protocol.com').replace(/\/+$/, '');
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
  const signature = await ccd.signMessage(cleanAccount, chData.challenge);
  if (!signature) throw new Error('Concordium wallet signature was cancelled.');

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
}

/**
 * Wires the responsive hamburger toggle button (`.mobile-menu-toggle`) on standalone pages
 * (`/launch/`, `/services/`, `/marketplace/`).
 */
export function initMobileNavToggle() {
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
