// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Isolated Dedicated Self-Custody Web Wallet Controller (`apps/wallet-signer/public/app.js`, PR D2).
 * Zero third-party scripts; imports ONLY self-hosted `/vendor/concordium-wallet-sdk.mjs` & `/wallet-core.js`.
 */

import * as sdk from '/vendor/concordium-wallet-sdk.mjs';
import {
  assertDedicatedDistinctFromOwner,
  buildProofOfControlSignature,
  deriveHdSigningMaterial,
  generateFreshWalletSeed,
  isAllowedLauncherOrigin,
  pickRecoveryChallengeIndices,
  sealIsolatedVaultEnvelope,
  signOwnerReturnOfFundsInWallet,
  signScopedAuthorizedOrderInWallet,
  unsealIsolatedVaultEnvelope,
  verifyRecoveryChallenge,
} from '/wallet-core.js';

const $ = (id) => document.getElementById(id);
const DB_NAME = 'agent_os_isolated_wallet_db';
const STORE_NAME = 'vault';
const VAULT_KEY = 'primary_v1';
const JOURNAL_KEY = 'signed_orders_v1';

const state = {
  allowedLauncherOrigins: ['https://agent-os-protocol.com', 'https://www.agent-os-protocol.com'],
  walletProxy: {
    'ccd:mainnet': 'https://wallet-proxy.mainnet.concordium.software',
    'ccd:testnet': 'https://wallet-proxy.testnet.concordium.com',
  },
  launcherOrigin: null,
  envelope: null,
  unlockedPayload: null,
  passphraseInRam: '',
  quizIndices: [],
  signedOrderJournal: new Map(),
  boundPolicyDigest: '',
  maxPerOrderMicroCcd: undefined,
  sessionExpiresAtSec: 0,
  providers: [],
  globalContext: null,
};

function openIdb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE_NAME)) {
        req.result.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet(key) {
  const db = await openIdb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).get(key);
    req.onsuccess = () => resolve(req.result ?? null);
    req.onerror = () => reject(req.error);
  });
}

async function idbPut(key, value) {
  const db = await openIdb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function persistJournal() {
  await idbPut(JOURNAL_KEY, Array.from(state.signedOrderJournal.entries()));
}

function setStatus(id, text, isErr = false) {
  const el = $(id);
  if (!el) return;
  el.style.color = isErr ? '#f87171' : '#00e5d4';
  el.textContent = text;
}

function getProxyBase(network) {
  return network === 'ccd:testnet' ? state.walletProxy['ccd:testnet'] : state.walletProxy['ccd:mainnet'];
}

function renderStateUi() {
  const pill = $('vault-state-pill');
  const secBackup = $('section-backup');
  const secAccount = $('section-account');
  const secActive = $('section-active');
  const meta = state.envelope?.publicMetadata;

  if (!state.unlockedPayload) {
    if (pill) {
      pill.textContent = state.envelope ? 'Locked (Offline)' : 'Not Created';
      pill.className = 'pill warn';
    }
    if (secBackup) secBackup.hidden = true;
    if (secAccount) secAccount.hidden = true;
    if (secActive) secActive.hidden = true;
    return;
  }

  if (!meta?.backupVerified) {
    if (pill) { pill.textContent = 'Backup Required'; pill.className = 'pill warn'; }
    if (secBackup) secBackup.hidden = false;
    if (secAccount) secAccount.hidden = true;
    if (secActive) secActive.hidden = true;
    renderSeedQuiz();
    return;
  }

  if (meta.accountStatus !== 'confirmed' || !meta.dedicatedAccountAddress) {
    if (pill) { pill.textContent = 'Account Setup Needed'; pill.className = 'pill warn'; }
    if (secBackup) secBackup.hidden = true;
    if (secAccount) secAccount.hidden = false;
    if (secActive) secActive.hidden = true;
    return;
  }

  if (pill) { pill.textContent = 'Unlocked & Online'; pill.className = 'pill ok'; }
  if (secBackup) secBackup.hidden = true;
  if (secAccount) secAccount.hidden = true;
  if (secActive) secActive.hidden = false;
  if ($('active-dedicated-addr')) $('active-dedicated-addr').textContent = meta.dedicatedAccountAddress;
  if ($('active-dedicated-pubkey')) $('active-dedicated-pubkey').textContent = meta.dedicatedPublicKeyHex || '—';
  void refreshDedicatedBalance();
}

function renderSeedQuiz() {
  const grid = $('seed-grid');
  const quizRow = $('quiz-row');
  const mnemonic = state.unlockedPayload?.mnemonic || '';
  const words = mnemonic.split(/\s+/).filter(Boolean);
  if (!grid || !quizRow || words.length !== 24) return;

  grid.textContent = '';
  words.forEach((w, idx) => {
    const cell = document.createElement('div');
    cell.className = 'seed-word';
    cell.textContent = `${idx + 1}. ${w}`;
    grid.appendChild(cell);
  });

  if (state.quizIndices.length !== 3) {
    state.quizIndices = pickRecoveryChallengeIndices(24);
  }
  quizRow.textContent = '';
  for (const idx of state.quizIndices) {
    const lbl = document.createElement('label');
    lbl.textContent = `Confirm Word #${idx + 1}`;
    const inp = document.createElement('input');
    inp.dataset.wordIdx = String(idx);
    inp.placeholder = `Word #${idx + 1}`;
    lbl.appendChild(inp);
    quizRow.appendChild(lbl);
  }
}

async function refreshDedicatedBalance() {
  const el = $('active-dedicated-balance');
  const meta = state.envelope?.publicMetadata;
  if (!el || !meta?.dedicatedAccountAddress) return;
  try {
    const res = await fetch(`${getProxyBase(meta.network)}/v1/accBalance/${encodeURIComponent(meta.dedicatedAccountAddress)}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const disp = BigInt(data?.finalizedBalance?.accountAtDisposal ?? data?.finalizedBalance?.accountAmount ?? '0');
    el.textContent = `${(Number(disp) / 1e6).toFixed(6).replace(/\.?0+$/, '') || '0'} CCD spendable`;
  } catch {
    el.textContent = 'Awaiting finalized chain balance…';
  }
}

function downloadEncryptedBackupFile() {
  if (!state.envelope) return;
  const blob = new Blob([JSON.stringify(state.envelope, null, 2) + '\n'], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `agent-os-dedicated-wallet-backup-${Date.now()}.aos-vault.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function notifyLauncher(type, payload) {
  if (!window.opener || !state.launcherOrigin) return;
  window.opener.postMessage({ channel: 'agent-os-wallet-signer/v1', type, payload }, state.launcherOrigin);
}

async function boot() {
  try {
    const cfgRes = await fetch('/config.json');
    if (cfgRes.ok) {
      const cfg = await cfgRes.json();
      if (Array.isArray(cfg.allowedLauncherOrigins)) state.allowedLauncherOrigins = cfg.allowedLauncherOrigins;
      if (cfg.walletProxy) state.walletProxy = cfg.walletProxy;
    }
  } catch {
    // keep defaults
  }

  const params = new URLSearchParams(window.location.search);
  const reqOrigin = params.get('launcherOrigin') || '';
  const ownerParam = params.get('ownerAddress') || '';
  const netParam = params.get('network') || '';
  if (ownerParam && $('wallet-owner-address')) $('wallet-owner-address').value = ownerParam;
  if ((netParam === 'ccd:mainnet' || netParam === 'ccd:testnet') && $('wallet-network')) $('wallet-network').value = netParam;

  if (reqOrigin && isAllowedLauncherOrigin(reqOrigin, state.allowedLauncherOrigins)) {
    state.launcherOrigin = reqOrigin;
    if ($('connected-grant-banner')) {
      $('connected-grant-banner').textContent = `✓ Verified Launcher Origin: ${reqOrigin} (Origin isolation active; untrusted origins rejected fail-closed).`;
    }
  } else if (reqOrigin) {
    if ($('connected-grant-banner')) {
      $('connected-grant-banner').style.color = '#f87171';
      $('connected-grant-banner').textContent = `✗ Rejected untrusted launcher origin: ${reqOrigin}`;
    }
  }

  state.envelope = await idbGet(VAULT_KEY);
  const savedJournal = await idbGet(JOURNAL_KEY);
  if (Array.isArray(savedJournal)) {
    state.signedOrderJournal = new Map(savedJournal);
  }
  renderStateUi();
  notifyLauncher('WALLET_READY', {
    hasVault: Boolean(state.envelope),
    unlocked: false,
    publicMetadata: state.envelope?.publicMetadata ?? null,
  });
}

$('btn-create-vault')?.addEventListener('click', async () => {
  const pass1 = $('wallet-passphrase')?.value || '';
  const pass2 = $('wallet-passphrase-confirm')?.value || '';
  const network = $('wallet-network')?.value || 'ccd:mainnet';
  const ownerAddr = ($('wallet-owner-address')?.value || '').trim();
  if (pass1.length < 12) return setStatus('setup-status', 'Passphrase must be at least 12 characters.', true);
  if (pass1 !== pass2) return setStatus('setup-status', 'Passphrases do not match.', true);
  if (ownerAddr) {
    try { sdk.AccountAddress.fromBase58(ownerAddr); } catch { return setStatus('setup-status', 'Invalid owner Concordium address.', true); }
  }
  try {
    const mnemonic = generateFreshWalletSeed(sdk);
    const derived = deriveHdSigningMaterial(sdk, { mnemonic, network });
    const plaintextPayload = { mnemonic, signingKeyHex: derived.signingKeyHex, network, identityObjects: {} };
    const env = await sealIsolatedVaultEnvelope({
      plaintextPayload,
      passphrase: pass1,
      publicMetadata: {
        network,
        backupVerified: false,
        ownerAccountAddress: ownerAddr,
        dedicatedPublicKeyHex: derived.publicKeyHex,
        accountStatus: 'uninitialized',
      },
    });
    await idbPut(VAULT_KEY, env);
    state.envelope = env;
    state.unlockedPayload = plaintextPayload;
    state.passphraseInRam = pass1;
    state.sessionExpiresAtSec = Math.floor(Date.now() / 1000) + 3600;
    setStatus('setup-status', '✓ Encrypted 24-word vault created locally. Complete Step 2 backup confirmation next.');
    renderStateUi();
  } catch (err) {
    setStatus('setup-status', err instanceof Error ? err.message : String(err), true);
  }
});

$('btn-unlock-vault')?.addEventListener('click', async () => {
  const pass = $('wallet-passphrase')?.value || '';
  if (!state.envelope) return setStatus('setup-status', 'No local vault found. Create a new wallet or restore a backup.', true);
  try {
    const payload = await unsealIsolatedVaultEnvelope(state.envelope, pass);
    state.unlockedPayload = payload;
    state.passphraseInRam = pass;
    state.sessionExpiresAtSec = Math.floor(Date.now() / 1000) + 3600;
    setStatus('setup-status', '✓ Dedicated wallet unlocked locally (1-hour active signing session).');
    renderStateUi();
    notifyLauncher('WALLET_UNLOCKED', { publicMetadata: state.envelope.publicMetadata });
  } catch (err) {
    setStatus('setup-status', err instanceof Error ? err.message : String(err), true);
  }
});

$('btn-restore-backup')?.addEventListener('click', () => {
  const p = $('restore-panel');
  if (p) p.hidden = !p.hidden;
});

$('btn-confirm-restore')?.addEventListener('click', async () => {
  const raw = ($('restore-input')?.value || '').trim();
  const pass = $('wallet-passphrase')?.value || '';
  const network = $('wallet-network')?.value || 'ccd:mainnet';
  const ownerAddr = ($('wallet-owner-address')?.value || '').trim();
  if (!raw || pass.length < 12) return setStatus('setup-status', 'Enter your backup JSON or 24 words and a 12+ char passphrase.', true);
  try {
    if (raw.startsWith('{')) {
      const env = JSON.parse(raw);
      const payload = await unsealIsolatedVaultEnvelope(env, pass);
      await idbPut(VAULT_KEY, env);
      state.envelope = env;
      state.unlockedPayload = payload;
      state.passphraseInRam = pass;
      state.sessionExpiresAtSec = Math.floor(Date.now() / 1000) + 3600;
      setStatus('setup-status', '✓ Restored encrypted wallet backup locally!');
      renderStateUi();
      return;
    }
    const derived = deriveHdSigningMaterial(sdk, { mnemonic: raw, network });
    const plaintextPayload = { mnemonic: raw, signingKeyHex: derived.signingKeyHex, network, identityObjects: {} };
    const env = await sealIsolatedVaultEnvelope({
      plaintextPayload,
      passphrase: pass,
      publicMetadata: {
        network,
        backupVerified: true,
        ownerAccountAddress: ownerAddr,
        dedicatedPublicKeyHex: derived.publicKeyHex,
        accountStatus: 'uninitialized',
      },
    });
    await idbPut(VAULT_KEY, env);
    state.envelope = env;
    state.unlockedPayload = plaintextPayload;
    state.passphraseInRam = pass;
    state.sessionExpiresAtSec = Math.floor(Date.now() / 1000) + 3600;
    setStatus('setup-status', '✓ Restored 24-word recovery seed locally! Confirm your on-chain account in Step 3.');
    renderStateUi();
  } catch (err) {
    setStatus('setup-status', err instanceof Error ? err.message : String(err), true);
  }
});

$('btn-download-backup')?.addEventListener('click', () => downloadEncryptedBackupFile());
$('btn-export-backup-active')?.addEventListener('click', () => downloadEncryptedBackupFile());

$('btn-verify-backup')?.addEventListener('click', async () => {
  if (!state.unlockedPayload || !state.envelope) return;
  const answers = {};
  document.querySelectorAll('#quiz-row input[data-word-idx]').forEach((el) => {
    answers[el.dataset.wordIdx] = el.value;
  });
  if (!verifyRecoveryChallenge(state.unlockedPayload.mnemonic, answers)) {
    return setStatus('backup-status', 'One or more confirmation words did not match. Double-check your saved 24 words.', true);
  }
  const updated = await sealIsolatedVaultEnvelope({
    plaintextPayload: state.unlockedPayload,
    passphrase: state.passphraseInRam,
    publicMetadata: { ...state.envelope.publicMetadata, backupVerified: true },
  });
  await idbPut(VAULT_KEY, updated);
  state.envelope = updated;
  setStatus('backup-status', '✓ Recovery backup confirmed! Proceed to Step 3 to confirm your finalized dedicated Concordium account.');
  renderStateUi();
});

$('btn-load-ips')?.addEventListener('click', async () => {
  const net = state.envelope?.publicMetadata?.network || 'ccd:mainnet';
  const proxy = getProxyBase(net);
  setStatus('account-status', `Loading live Concordium Identity Providers (${net})…`);
  try {
    const [ipRes, globRes] = await Promise.all([
      fetch(`${proxy}/v0/ip_info`),
      fetch(`${proxy}/v0/global`),
    ]);
    if (!ipRes.ok || !globRes.ok) throw new Error('Could not reach Concordium Wallet Proxy.');
    state.providers = await ipRes.json();
    state.globalContext = (await globRes.json())?.value ?? null;
    const sel = $('ip-select');
    if (sel) {
      sel.textContent = '';
      for (const p of state.providers) {
        const opt = document.createElement('option');
        opt.value = String(p.ipInfo?.ipIdentity ?? '');
        opt.textContent = p.ipInfo?.ipDescription?.name || `Identity Provider #${p.ipInfo?.ipIdentity}`;
        sel.appendChild(opt);
      }
    }
    setStatus('account-status', `✓ Loaded ${state.providers.length} live Concordium Identity Provider(s).`);
  } catch (err) {
    setStatus('account-status', err instanceof Error ? err.message : String(err), true);
  }
});

$('btn-start-ip')?.addEventListener('click', async () => {
  if (!state.unlockedPayload || !state.envelope) return;
  const selId = Number($('ip-select')?.value);
  const provider = state.providers.find((p) => Number(p.ipInfo?.ipIdentity) === selId);
  if (!provider || !state.globalContext) {
    return setStatus('account-status', 'Click "Load Identity Providers" first and select a provider.', true);
  }
  try {
    const net = state.envelope.publicMetadata.network;
    const derived = deriveHdSigningMaterial(sdk, {
      mnemonic: state.unlockedPayload.mnemonic,
      network: net,
      ipIdentity: selId,
      identityIndex: 0,
      credNumber: 0,
    });
    const reqObj = sdk.createIdentityRequestWithKeys({
      ipInfo: provider.ipInfo,
      arsInfos: provider.arsInfos,
      globalContext: state.globalContext,
      idCredSec: derived.hdWallet.getIdCredSec(selId, 0).toString('hex'),
      prfKey: derived.hdWallet.getPrfKey(selId, 0).toString('hex'),
      blindingRandomness: derived.hdWallet.getSignatureBlindingRandomness(selId, 0).toString('hex'),
      arThreshold: Math.min(2, Object.keys(provider.arsInfos || {}).length || 1),
    });
    const issuanceStart = provider.metadata?.issuanceStart;
    if (!issuanceStart) throw new Error('Identity Provider issuanceStart URL missing.');
    const callbackUrl = `${window.location.origin}/?ipCallback=1&ipId=${selId}`;
    const target = `${issuanceStart}?response_type=code&redirect_uri=${encodeURIComponent(callbackUrl)}&scope=identity&state=${encodeURIComponent(JSON.stringify(reqObj))}`;
    setStatus('account-status', 'Opening Concordium Identity Provider verification…');
    window.open(target, '_blank', 'noopener');
  } catch (err) {
    setStatus('account-status', err instanceof Error ? err.message : String(err), true);
  }
});

$('btn-bind-imported-account')?.addEventListener('click', async () => {
  if (!state.unlockedPayload || !state.envelope) return;
  const addr = ($('import-dedicated-addr')?.value || '').trim();
  const keyHex = ($('import-dedicated-key')?.value || '').trim().toLowerCase().replace(/^0x/, '');
  const ownerAddr = state.envelope.publicMetadata.ownerAccountAddress || ($('wallet-owner-address')?.value || '').trim();
  const net = state.envelope.publicMetadata.network;
  if (!/^[0-9a-f]{64}$/.test(keyHex)) return setStatus('account-status', 'Dedicated signing key must be 64 hex chars.', true);
  try {
    sdk.AccountAddress.fromBase58(addr);
    if (ownerAddr) assertDedicatedDistinctFromOwner(sdk, ownerAddr, addr);
    // Verify finalized on-chain account exists on selected network (zero preview fallback!)
    const balRes = await fetch(`${getProxyBase(net)}/v1/accBalance/${encodeURIComponent(addr)}`);
    if (!balRes.ok) throw new Error(`Account ${addr.slice(0, 10)}… was not found finalized on ${net}.`);
    const balJson = await balRes.json();
    if (!balJson?.finalizedBalance) throw new Error('Account has no finalized balance record on-chain.');

    // Verify local signing works with buildAccountSigner
    const proof = await buildProofOfControlSignature(sdk, {
      signingKeyHex: keyHex,
      network: net,
      dedicatedAddress: addr,
      challengeNonce: 'init_local_pop_check_0001',
    });
    if (!proof.signature) throw new Error('Local Ed25519 signing check failed.');

    state.unlockedPayload.signingKeyHex = keyHex;
    const updated = await sealIsolatedVaultEnvelope({
      plaintextPayload: state.unlockedPayload,
      passphrase: state.passphraseInRam,
      publicMetadata: {
        ...state.envelope.publicMetadata,
        ownerAccountAddress: ownerAddr,
        dedicatedAccountAddress: addr,
        accountStatus: 'confirmed',
      },
    });
    await idbPut(VAULT_KEY, updated);
    state.envelope = updated;
    if ($('import-dedicated-key')) $('import-dedicated-key').value = '';
    setStatus('account-status', `✓ Verified finalized ${net} dedicated payer ${addr} and sealed locally!`);
    renderStateUi();
  } catch (err) {
    setStatus('account-status', err instanceof Error ? err.message : String(err), true);
  }
});

$('btn-send-proof-to-launcher')?.addEventListener('click', async () => {
  if (!state.unlockedPayload || !state.envelope?.publicMetadata?.dedicatedAccountAddress) return;
  try {
    const meta = state.envelope.publicMetadata;
    const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
    const proof = await buildProofOfControlSignature(sdk, {
      signingKeyHex: state.unlockedPayload.signingKeyHex,
      network: meta.network,
      dedicatedAddress: meta.dedicatedAccountAddress,
      challengeNonce: nonce,
    });
    notifyLauncher('DEDICATED_PAYER_PROVEN', {
      network: meta.network,
      dedicatedAccountAddress: meta.dedicatedAccountAddress,
      dedicatedPublicKeyHex: meta.dedicatedPublicKeyHex,
      backupVerified: meta.backupVerified,
      accountStatus: meta.accountStatus,
      challengeNonce: nonce,
      proofMessage: proof.message,
      proofSignature: proof.signature,
    });
    setStatus('active-status', '✓ Sent fresh cryptographic Proof-of-Control to /launch/. Keep this tab open & unlocked while autonomous dedicated purchases run.');
  } catch (err) {
    setStatus('active-status', err instanceof Error ? err.message : String(err), true);
  }
});

$('btn-lock-vault')?.addEventListener('click', () => {
  state.unlockedPayload = null;
  state.passphraseInRam = '';
  state.sessionExpiresAtSec = 0;
  renderStateUi();
  notifyLauncher('WALLET_OFFLINE', { reason: 'Locked by owner' });
});

$('btn-return-funds')?.addEventListener('click', async () => {
  if (!state.unlockedPayload || !state.envelope?.publicMetadata?.dedicatedAccountAddress) return;
  const meta = state.envelope.publicMetadata;
  const amtRaw = ($('return-funds-amount')?.value || '').trim();
  if (!amtRaw || Number(amtRaw) <= 0) return setStatus('active-status', 'Enter a positive CCD amount to return to your owner wallet.', true);
  if (!meta.ownerAccountAddress) return setStatus('active-status', 'Verified owner account address is required.', true);
  try {
    const proxy = getProxyBase(meta.network);
    const nonceRes = await fetch(`${proxy}/v0/accNonce/${encodeURIComponent(meta.dedicatedAccountAddress)}`);
    if (!nonceRes.ok) throw new Error('Could not read live Concordium account nonce.');
    const nonceJson = await nonceRes.json();
    const micro = BigInt(Math.round(Number(amtRaw) * 1e6));
    const signed = await signOwnerReturnOfFundsInWallet(sdk, {
      unlockedSession: { ...meta, unlocked: true },
      signingKeyHex: state.unlockedPayload.signingKeyHex,
      amountMicroCcd: micro.toString(),
      nonce: BigInt(nonceJson.nonce),
    });
    setStatus('active-status', `✓ Signed Return-of-Funds transfer (${amtRaw} CCD → ${meta.ownerAccountAddress.slice(0, 12)}…, txHash ${signed.txHash.slice(0, 12)}…).`);
    notifyLauncher('RETURN_OF_FUNDS_SIGNED', { txHash: signed.txHash, destination: signed.destination, amountMicroCcd: signed.amountMicroCcd });
  } catch (err) {
    setStatus('active-status', err instanceof Error ? err.message : String(err), true);
  }
});

// Strict origin-checked postMessage bridge for scoped autonomous order signing
window.addEventListener('message', async (event) => {
  if (!isAllowedLauncherOrigin(event.origin, state.allowedLauncherOrigins)) {
    return; // Fail closed: reject all untrusted origins!
  }
  const msg = event.data;
  if (!msg || msg.channel !== 'agent-os-wallet-signer/v1') return;
  state.launcherOrigin = event.origin;
  const reply = (ok, payload) => {
    event.source?.postMessage(
      { channel: 'agent-os-wallet-signer/v1', replyTo: msg.requestId, ok, payload },
      event.origin,
    );
  };

  try {
    if (msg.type === 'GET_STATUS') {
      return reply(true, {
        unlocked: Boolean(state.unlockedPayload),
        publicMetadata: state.envelope?.publicMetadata ?? null,
        sessionExpiresAtSec: state.sessionExpiresAtSec,
      });
    }
    if (msg.type === 'BIND_SESSION_GRANT') {
      state.boundPolicyDigest = String(msg.payload?.policyDigest || '');
      state.maxPerOrderMicroCcd = msg.payload?.maxPerOrderMicroCcd;
      return reply(true, { bound: true, policyDigest: state.boundPolicyDigest });
    }
    if (msg.type === 'PROVE_CONTROL') {
      if (!state.unlockedPayload || !state.envelope?.publicMetadata?.dedicatedAccountAddress) {
        return reply(false, { code: 'WALLET_OFFLINE', error: 'Unlock dedicated wallet first.' });
      }
      const meta = state.envelope.publicMetadata;
      const proof = await buildProofOfControlSignature(sdk, {
        signingKeyHex: state.unlockedPayload.signingKeyHex,
        network: meta.network,
        dedicatedAddress: meta.dedicatedAccountAddress,
        challengeNonce: String(msg.payload?.challengeNonce || ''),
      });
      return reply(true, {
        network: meta.network,
        dedicatedAccountAddress: meta.dedicatedAccountAddress,
        backupVerified: meta.backupVerified,
        accountStatus: meta.accountStatus,
        ...proof,
      });
    }
    if (msg.type === 'SIGN_AUTHORIZED_ORDER') {
      const meta = state.envelope?.publicMetadata;
      const rec = await signScopedAuthorizedOrderInWallet(sdk, {
        unlockedSession: {
          ...(meta || {}),
          unlocked: Boolean(state.unlockedPayload),
          boundPolicyDigest: state.boundPolicyDigest,
          maxPerOrderMicroCcd: state.maxPerOrderMicroCcd,
          sessionExpiresAtSec: state.sessionExpiresAtSec,
        },
        signingKeyHex: state.unlockedPayload?.signingKeyHex,
        orderRequest: msg.payload,
        signedOrderJournal: state.signedOrderJournal,
      });
      await persistJournal();
      return reply(true, rec);
    }
    return reply(false, { code: 'UNKNOWN_REQUEST', error: `Unsupported wallet-signer request type: ${msg.type}` });
  } catch (err) {
    return reply(false, { code: 'SIGNER_REFUSED', error: err instanceof Error ? err.message : String(err) });
  }
});

window.addEventListener('beforeunload', () => {
  notifyLauncher('WALLET_OFFLINE', { reason: 'Wallet window closed' });
});

void boot();
