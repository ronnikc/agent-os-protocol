// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Strict-CSP Hosted Panel authentication module.
 * Supports:
 *  - Silent cross-room session exchange via POST /api/v1/agent-lobby/session/exchange
 *  - Direct Concordium Browser Wallet challenge + ed25519 signMessage + /auth/verify-wallet
 *  - Direct WebAuthn Device Passkey sign-in via /api/v1/marketplace/passkey/login/*
 *  - Optional manual Bearer token fallback inside a collapsed disclosure
 */

const LOBBY_API = '/api/v1/agent-lobby';
const SESSION_STORAGE_KEY = 'agentos.hosted.session';
const CCD_NETWORK = 'mainnet';

function bytesToBase64Url(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(b64u) {
  const s = String(b64u || '').replace(/-/g, '+').replace(/_/g, '/');
  const padded = s + '==='.slice((s.length + 3) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

export function saveHostedSession(session) {
  try {
    if (session?.token) {
      localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
    } else {
      localStorage.removeItem(SESSION_STORAGE_KEY);
    }
  } catch {
    // Storage unavailable in restricted browser context.
  }
}

export function clearHostedSession() {
  try {
    localStorage.removeItem(SESSION_STORAGE_KEY);
  } catch {
    // Ignore storage removal errors.
  }
}

/**
 * Exchanges an existing valid canonical wallet session token for a token scoped to `lobbyId`.
 * Returns `{ ok: true, session }` on success, or `{ ok: false, status }` on failure.
 */
export async function exchangeHostedSession(currentSession, lobbyId, signal) {
  if (!currentSession?.token || !lobbyId) return { ok: false, status: 401 };
  try {
    const res = await fetch(`${LOBBY_API}/session/exchange`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${currentSession.token}`,
      },
      body: JSON.stringify({ lobby_id: lobbyId }),
      cache: 'no-store',
      redirect: 'error',
      signal,
    });
    if (!res.ok) return { ok: false, status: res.status };
    const data = await res.json().catch(() => null);
    if (!data?.ok || !data?.token) return { ok: false, status: 500 };
    const next = {
      token: data.token,
      identityRef: data.identity_ref || currentSession.identityRef || null,
      lobbyId,
      isPlatformAdmin: Boolean(data.is_platform_admin),
    };
    saveHostedSession(next);
    return { ok: true, status: 200, session: next };
  } catch {
    return { ok: false, status: 0 };
  }
}

export async function signInWithConcordiumWallet(lobbyId, onStatus) {
  const provider = window.concordium;
  if (!provider) {
    throw new Error('Concordium Browser Wallet extension was not detected. Install it or sign in with a registered Passkey.');
  }
  onStatus('Connecting Concordium Wallet…');
  let rawAddress = null;
  if (typeof provider.connect === 'function') {
    rawAddress = await provider.connect().catch(() => null);
  }
  if (!rawAddress && typeof provider.getMostRecentlySelectedAccount === 'function') {
    rawAddress = await provider.getMostRecentlySelectedAccount().catch(() => null);
  }
  const address = typeof rawAddress === 'string'
    ? rawAddress.trim()
    : String(rawAddress?.address || '').trim();
  if (!address) {
    throw new Error('Wallet connection was cancelled or returned no account.');
  }

  onStatus('Requesting sign-in challenge…');
  const chRes = await fetch(`${LOBBY_API}/auth/challenge`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ account: address, lobby_id: lobbyId, network: CCD_NETWORK }),
    cache: 'no-store',
  });
  const ch = await chRes.json().catch(() => ({}));
  if (!chRes.ok || !ch?.challenge_id || !ch?.challenge) {
    throw new Error(ch?.error || 'Could not obtain a wallet challenge from the Lobby server.');
  }

  onStatus('Approve the sign-in message in your Concordium Wallet…');
  const signature = await provider.signMessage(address, ch.challenge);

  onStatus('Verifying wallet signature on-chain…');
  const verRes = await fetch(`${LOBBY_API}/auth/verify-wallet`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      challenge_id: ch.challenge_id,
      account: address,
      signature,
      session_id: ch.session_id,
    }),
    cache: 'no-store',
  });
  const verified = await verRes.json().catch(() => ({}));
  if (!verRes.ok || !verified?.token) {
    throw new Error(verified?.error || 'Wallet signature verification failed.');
  }

  const next = {
    token: verified.token,
    identityRef: verified.identity_ref,
    lobbyId,
    isPlatformAdmin: Boolean(verified.is_platform_admin),
  };
  saveHostedSession(next);
  return next;
}

export async function signInWithPasskey(lobbyId, onStatus) {
  if (!window.PublicKeyCredential || !navigator.credentials?.get) {
    throw new Error('Passkeys (WebAuthn) are not supported in this browser.');
  }
  const targetLobbyId = lobbyId || 'seller-studio';
  onStatus('Requesting Passkey sign-in challenge…');
  const chRes = await fetch('/api/v1/marketplace/passkey/login/challenge', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ lobbyId: targetLobbyId }),
    cache: 'no-store',
  });
  const chData = await chRes.json().catch(() => ({}));
  if (!chRes.ok || !chData?.ok || !chData?.challengeId || !chData?.challenge) {
    throw new Error(
      chData?.error ||
        'No Passkey registered yet. Connect your Concordium Wallet once or register a Passkey in Seller Studio.',
    );
  }

  const allowCredentials =
    Array.isArray(chData.allowCredentials) && chData.allowCredentials.length > 0
      ? chData.allowCredentials.map((c) => ({ type: 'public-key', id: base64UrlToBytes(c.id) }))
      : [];

  onStatus('Confirm with Face ID, Touch ID, or Windows Hello…');
  const assertion = await navigator.credentials.get({
    publicKey: {
      challenge: base64UrlToBytes(chData.challenge),
      rpId: chData.rpId || window.location.hostname,
      ...(allowCredentials.length > 0 ? { allowCredentials } : {}),
      userVerification: 'preferred',
      timeout: 60000,
    },
  });
  if (!assertion || !assertion.rawId || !assertion.response) {
    throw new Error('Passkey sign-in was cancelled.');
  }

  const resp = assertion.response;
  onStatus('Verifying Passkey assertion…');
  const verRes = await fetch('/api/v1/marketplace/passkey/login/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      challengeId: chData.challengeId,
      credentialId: bytesToBase64Url(new Uint8Array(assertion.rawId)),
      clientDataJSON: bytesToBase64Url(new Uint8Array(resp.clientDataJSON)),
      authenticatorData: bytesToBase64Url(new Uint8Array(resp.authenticatorData)),
      signature: bytesToBase64Url(new Uint8Array(resp.signature)),
      lobbyId: targetLobbyId,
    }),
    cache: 'no-store',
  });
  const verData = await verRes.json().catch(() => ({}));
  if (!verRes.ok || !verData?.ok || !(verData.lobbyToken || verData.token)) {
    throw new Error(verData?.error || 'Passkey verification failed.');
  }

  const next = {
    token: verData.lobbyToken || verData.token,
    identityRef: verData.canonicalDid || verData.identityRef || null,
    lobbyId: verData.lobbyId || targetLobbyId,
    isPlatformAdmin: Boolean(verData.isPlatformAdmin),
  };
  saveHostedSession(next);
  return next;
}

export function openHostedSignInDialog(root, room, reload) {
  const roomId = room?.lobby_id || '';
  const roomLabel = room?.name || 'Active workspace';
  const hasWallet = Boolean(window.concordium);
  const dialog = document.createElement('dialog');
  dialog.setAttribute('aria-labelledby', 'signin-title');

  const form = document.createElement('form');
  form.innerHTML = `
    <h2 id="signin-title">Sign in to Hosted Panel</h2>
    <p>Authenticate directly into <strong>${esc(roomLabel)}</strong> to start hosted cloud agents, configure provider keys, connect GitHub, and manage tasks — zero desktop install required.</p>
    <div class="p39-hosted-actions">
      <button type="button" class="p39-btn-primary" data-auth-wallet>${hasWallet ? 'Connect Concordium Wallet' : 'Concordium Wallet (install extension)'}</button>
      <button type="button" class="p39-btn-secondary" data-auth-passkey>Sign in with Passkey</button>
    </div>
    <p role="status" data-auth-status></p>
    <p role="alert" data-auth-error></p>
    <details class="p39-disclosure">
      <summary>Advanced: paste a Bearer session token</summary>
      <label>Workspace session token
        <input name="token" type="password" autocomplete="off" placeholder="Paste Bearer session token...">
      </label>
      <div class="p39-hosted-actions" style="margin-top:10px;">
        <button class="p39-btn-secondary" type="submit">Apply session token</button>
      </div>
    </details>
    <div class="p39-hosted-actions">
      <a class="p39-btn-secondary" href="/">Back to Public Lobby</a>
      <button type="button" class="p39-btn-secondary" data-auth-cancel>Cancel</button>
    </div>
  `;
  dialog.append(form);
  root.append(dialog);

  const statusEl = form.querySelector('[data-auth-status]');
  const errEl = form.querySelector('[data-auth-error]');
  const walletBtn = form.querySelector('[data-auth-wallet]');
  const passkeyBtn = form.querySelector('[data-auth-passkey]');
  const cancelBtn = form.querySelector('[data-auth-cancel]');

  const setBusy = (busy) => {
    walletBtn.disabled = busy;
    passkeyBtn.disabled = busy;
    cancelBtn.disabled = busy;
  };

  cancelBtn.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());

  walletBtn.addEventListener('click', async () => {
    errEl.textContent = '';
    setBusy(true);
    try {
      const next = await signInWithConcordiumWallet(roomId, (msg) => { statusEl.textContent = msg; });
      if (!dialog.isConnected) return;
      dialog.close();
      void reload(next.isPlatformAdmin ? 'Signed in as Platform Admin.' : 'Signed in with Concordium Wallet.');
    } catch (err) {
      statusEl.textContent = '';
      errEl.textContent = err instanceof Error ? err.message : 'Wallet sign-in failed.';
      setBusy(false);
    }
  });

  passkeyBtn.addEventListener('click', async () => {
    errEl.textContent = '';
    setBusy(true);
    try {
      const next = await signInWithPasskey(roomId, (msg) => { statusEl.textContent = msg; });
      if (!dialog.isConnected) return;
      dialog.close();
      void reload(next.isPlatformAdmin ? 'Signed in with Passkey (Platform Admin).' : 'Signed in with Passkey.');
    } catch (err) {
      statusEl.textContent = '';
      errEl.textContent = err instanceof Error ? err.message : 'Passkey sign-in failed.';
      setBusy(false);
    }
  });

  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    errEl.textContent = '';
    const tok = String(new FormData(form).get('token') || '').trim();
    if (!tok) {
      errEl.textContent = 'Use Concordium Wallet, Passkey, or paste a valid workspace session token.';
      return;
    }
    saveHostedSession({ token: tok, lobbyId: roomId });
    dialog.close();
    void reload('Session token applied.');
  });

  dialog.showModal();
}

function esc(val) {
  return String(val ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
