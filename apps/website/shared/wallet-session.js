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
  const assertion = await navigator.credentials.get({
    publicKey: {
      challenge: base64UrlToBytes(chData.challenge),
      rpId: chData.rpId || saved.passkeyRpId || window.location.hostname,
      ...(allowCredentials.length > 0 ? { allowCredentials } : {}),
      userVerification: 'preferred',
      timeout: 60_000,
    },
  });
  if (!assertion || !('rawId' in assertion) || !assertion.response) {
    throw new Error('Passkey verification was cancelled.');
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
  // Wake the Concordium browser extension channel cleanly before signMessage so Chrome does not
  // abort with "message channel closed before a response was received" on fresh tabs.
  if (typeof ccd.connect === 'function') {
    try { await ccd.connect(); } catch {}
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
      .aos-num-wrap {
        position: relative;
        display: flex;
        align-items: stretch;
        width: 100%;
        min-width: 0;
      }
      .aos-num-wrap > input[type="number"] {
        padding-right: 34px !important;
        width: 100%;
        min-width: 0;
      }
      .aos-num-steppers {
        position: absolute;
        right: 3px;
        top: 3px;
        bottom: 3px;
        width: 24px;
        display: flex;
        flex-direction: column;
        gap: 2px;
        z-index: 2;
      }
      .aos-num-step-btn {
        flex: 1 1 50%;
        padding: 0;
        margin: 0;
        border: 1px solid rgba(0, 229, 212, 0.25);
        border-radius: 4px;
        background: #030816;
        color: #00e5d4;
        font-size: 8px;
        line-height: 1;
        cursor: pointer;
        display: flex;
        align-items: center;
        justify-content: center;
        transition: background 0.14s ease, border-color 0.14s ease, color 0.14s ease;
      }
      .aos-num-step-btn:hover {
        background: rgba(0, 229, 212, 0.16);
        border-color: rgba(0, 229, 212, 0.72);
        color: #a5f3fc;
      }
      .aos-num-step-btn:active {
        background: rgba(0, 229, 212, 0.28);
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
    up.textContent = '▲';
    up.addEventListener('click', () => bump(1));

    const down = document.createElement('button');
    down.type = 'button';
    down.className = 'aos-num-step-btn';
    down.setAttribute('aria-label', 'Decrease value');
    down.tabIndex = -1;
    down.textContent = '▼';
    down.addEventListener('click', () => bump(-1));

    steppers.appendChild(up);
    steppers.appendChild(down);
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
