// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Isolated Dedicated Self-Custody Web Wallet Controller (`apps/wallet-signer/public/app.js`, v5.0.0).
 * Zero third-party scripts; imports ONLY self-hosted `/vendor/concordium-wallet-sdk.mjs` & `/wallet-core.js`.
 *
 * Implements:
 *  - W1: Complete Concordium Identity Provider callback polling + credential deployment + finality confirmation.
 *  - W2: On-chain 1/1 credential & Ed25519 proof-of-control verification (rejecting owner account & aliases).
 *  - W3: Mandatory fail-closed policy grant enforcement for scoped autonomous order signing.
 *  - W4: Real Return-of-Funds fee quote, single broadcast, finality confirmation & refreshed balances.
 *  - W5: Safe imported-key recovery mode (clears unrelated mnemonic + requires fresh post-import encrypted backup).
 */

import * as sdk from '/vendor/concordium-wallet-sdk.mjs';
import {
  areWalletsFullMatch,
  assertDedicatedDistinctFromOwner,
  buildMobileResumeState,
  buildProofOfControlSignature,
  buildWalletSwitchedMessage,
  bytesToHex,
  checkCredentialPublicKeysThreshold,
  computeBackupFileDigestHex,
  createMultiWalletRegistry,
  deriveHdSigningMaterial,
  detectWalletEntryMode,
  generateFreshWalletSeed,
  hexToBytes,
  isAllowedLauncherOrigin,
  parseIdentityCallbackParams,
  parseMobileResumeState,
  pickRecoveryChallengeIndices,
  prepareImportedDedicatedKeyVaultPatch,
  sealIsolatedVaultEnvelope,
  signOwnerReturnOfFundsInWallet,
  signScopedAuthorizedOrderInWallet,
  toSpecCaip2Network,
  unsealIsolatedVaultEnvelope,
  verifyBackupFileFullMatch,
  verifyRecoveryChallenge,
} from '/wallet-core.js';

const $ = (id) => document.getElementById(id);
const DB_NAME = 'agent_os_isolated_wallet_db';
const DB_VERSION = 2;
const STORE_NAME = 'vault';
const WALLETS_STORE = 'wallets';
const BACKUP_VERIFY_STORE = 'backup_verifications';
const META_STORE = 'meta';
const RESUME_SESSION_KEY = 'agent_os_wallet_mobile_resume_v1';
const VAULT_KEY = 'primary_v1';
const JOURNAL_KEY = 'signed_orders_v1';
const PENDING_IP_KEY = 'pending_ip_v1';
const PENDING_RETURN_KEY = 'pending_return_v1';
const TAB_INSTANCE_ID = `tab_${Math.random().toString(36).slice(2, 10)}_${Date.now().toString(36)}`;

const state = {
  allowedLauncherOrigins: ['https://agent-os-protocol.com', 'https://www.agent-os-protocol.com'],
  lobbyOrigin: 'https://lobby.agent-os-protocol.com',
  walletProxy: {
    'ccd:mainnet': 'https://wallet-proxy.mainnet.concordium.software',
    'ccd:testnet': 'https://wallet-proxy.testnet.concordium.com',
  },
  launcherOrigin: null,
  pairingChallenge: '',
  envelope: null,
  unlockedPayload: null,
  unlockedVaultRevision: '',
  activeUnlockOpId: 0,
  passphraseInRam: '',
  stagedCandidate: null,
  pendingRestoreCandidate: null,
  sessionEpoch: 0,
  nextCandidateId: 0,
  activeWriteTx: null,
  pickerReadSeq: new Map(),
  quizIndices: [],
  postImportBackupDownloaded: false,
  signedOrderJournal: new Map(),
  boundPolicyDigest: '',
  maxPerOrderMicroCcd: undefined,
  grantExpiresAtSec: 0,
  sessionExpiresAtSec: 0,
  providers: [],
  globalContext: null,
  pendingIpSession: null,
  pendingReturnRecord: null,
};

function describeVaultEnvelope(env) {
  const meta = env?.publicMetadata;
  if (!meta) return 'Saved local vault';
  const net = meta.network || 'ccd:mainnet';
  if (meta.dedicatedAccountAddress) {
    const a = String(meta.dedicatedAccountAddress);
    return `${a.slice(0, 10)}…${a.slice(-8)} (${net})`;
  }
  if (meta.dedicatedPublicKeyHex) {
    return `Unactivated vault (pubkey ${String(meta.dedicatedPublicKeyHex).slice(0, 12)}…, ${net})`;
  }
  return `Saved vault (${net})`;
}

function getActiveEnvelope() {
  return state.stagedCandidate ? state.stagedCandidate.envelope : state.envelope;
}

function getActivePayload() {
  return state.stagedCandidate ? state.stagedCandidate.unlockedPayload : state.unlockedPayload;
}

function getActivePassphrase() {
  return state.stagedCandidate ? state.stagedCandidate.passphraseInRam : state.passphraseInRam;
}

function revokeSessionGrants() {
  state.boundPolicyDigest = '';
  state.maxPerOrderMicroCcd = undefined;
  state.grantExpiresAtSec = 0;
}

function vaultRevisionKey(env) {
  if (!env || typeof env !== 'object') return 'EMPTY';
  const m = env.publicMetadata || {};
  const c = env.cipher || {};
  const k = env.kdf || {};
  return [
    String(env.schema || ''),
    String(env.vaultRevision ?? ''),
    String(c.ciphertextHex || env.ciphertext || env.ciphertextB64 || ''),
    String(c.ivHex || env.iv || env.ivB64 || ''),
    String(k.saltHex || env.salt || env.saltB64 || ''),
    String(m.network || ''),
    String(m.dedicatedAccountAddress || ''),
    String(m.dedicatedPublicKeyHex || ''),
    m.backupVerified ? '1' : '0',
    String(m.accountStatus || ''),
    String(m.recoveryMode || ''),
  ].join('|');
}

function abortActiveWriteTx() {
  const tx = state.activeWriteTx;
  if (tx && typeof tx.abort === 'function') {
    try { tx.abort(); } catch {}
  }
}

function invalidateAllPickerReads() {
  for (const id of ['quick-import-export-file', 'import-concordium-export-file']) {
    state.pickerReadSeq.set(id, (state.pickerReadSeq.get(id) || 0) + 1);
  }
}

function invalidatePendingCandidates() {
  if (state.stagedCandidate) state.stagedCandidate.cancelled = true;
  if (state.pendingRestoreCandidate) state.pendingRestoreCandidate.cancelled = true;
  state.stagedCandidate = null;
  state.pendingRestoreCandidate = null;
  abortActiveWriteTx();
}

function notifySiblingTabsVaultCommitted(revisionKey = '') {
  try {
    if (typeof BroadcastChannel === 'function') {
      const ch = new BroadcastChannel('agent-os-wallet-vault-v1');
      ch.postMessage({ type: 'PRIMARY_VAULT_UPDATED', tabId: TAB_INSTANCE_ID, revisionKey, at: Date.now() });
      ch.close();
    }
  } catch {}
}

function clearSensitiveUiState() {
  invalidateAllPickerReads();
  const valueIds = [
    'wallet-passphrase',
    'wallet-passphrase-confirm',
    'quick-import-addr',
    'quick-import-key',
    'quick-import-export-file',
    'import-dedicated-addr',
    'import-dedicated-key',
    'import-concordium-export-file',
    'restore-backup-file',
    'restore-input',
    'post-import-verify-file',
  ];
  for (const id of valueIds) {
    const el = $(id);
    if (el && 'value' in el) el.value = '';
  }
  const grid = $('seed-grid');
  if (grid) grid.textContent = '';
  const quiz = $('quiz-row');
  if (quiz) quiz.textContent = '';
  const chk = $('chk-confirm-vault-replace');
  if (chk && 'checked' in chk) chk.checked = false;
  const confirmBox = $('restore-replace-confirm-box');
  if (confirmBox) confirmBox.hidden = true;
  state.quizIndices = [];
  state.postImportBackupDownloaded = false;
  const confirmPostBtn = $('btn-confirm-post-import-backup');
  if (confirmPostBtn) confirmPostBtn.disabled = true;
}

function lockWalletSession(reason = 'Locked by owner') {
  state.sessionEpoch += 1;
  state.activeUnlockOpId += 1;
  invalidatePendingCandidates();
  state.unlockedPayload = null;
  state.unlockedVaultRevision = '';
  state.passphraseInRam = '';
  state.sessionExpiresAtSec = 0;
  revokeSessionGrants();
  clearSensitiveUiState();
  renderStateUi();
  notifyLauncher('WALLET_OFFLINE', { reason });
}

function enforceSessionExpiryIfNeeded() {
  const nowSec = Math.floor(Date.now() / 1000);
  if ((state.unlockedPayload || state.stagedCandidate) && state.sessionExpiresAtSec > 0 && nowSec >= state.sessionExpiresAtSec) {
    lockWalletSession('Session expired');
    setStatus('setup-status', 'Wallet session expired and was locked automatically. Re-enter your passphrase to unlock.');
    return true;
  }
  return false;
}

function openIdb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const s of [STORE_NAME, WALLETS_STORE, BACKUP_VERIFY_STORE, META_STORE]) {
        if (!db.objectStoreNames.contains(s)) {
          db.createObjectStore(s);
        }
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGetFrom(storeName, key) {
  const db = await openIdb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).get(key);
    req.onsuccess = () => resolve(req.result ?? null);
    req.onerror = () => reject(req.error);
  });
}

async function idbPutTo(storeName, key, value) {
  const db = await openIdb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    const store = tx.objectStore(storeName);
    if (value === undefined) {
      if (typeof store.delete === 'function') store.delete(key);
      else store.put(null, key);
    } else {
      store.put(value, key);
    }
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error || new Error('IndexedDB write transaction aborted'));
    tx.onerror = () => reject(tx.error || new Error('IndexedDB write transaction failed'));
  });
}

async function idbGetAllFrom(storeName) {
  const db = await openIdb();
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readonly');
      const store = tx.objectStore(storeName);
      if (typeof store.getAll === 'function') {
        const req = store.getAll();
        req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result.filter(Boolean) : []);
        req.onerror = () => resolve([]);
        return;
      }
      resolve([]);
    } catch {
      resolve([]);
    }
  });
}

const walletRegistry = createMultiWalletRegistry({
  async get(storeName, key) {
    return idbGetFrom(storeName, key);
  },
  async listAll(storeName) {
    return idbGetAllFrom(storeName);
  },
  async commitAtomic(ops) {
    for (const op of ops) {
      if (op.delete) {
        await idbPutTo(op.store, op.key, undefined);
      } else {
        await idbPutTo(op.store, op.key, op.value);
      }
    }
  },
});

async function idbGet(key) {
  return idbGetFrom(STORE_NAME, key);
}

async function idbPut(key, value) {
  return idbPutTo(STORE_NAME, key, value);
}

/**
 * Atomic single-transaction compare-and-swap for the primary local vault (`VAULT_KEY`).
 * Compares the live IndexedDB revision against `expectedPriorRevision` (including `'EMPTY'`),
 * assigns a monotonically increasing local `vaultRevision`, and validates `checkStillValid()`
 * INSIDE the single readwrite transaction before writing.
 *
 * ONLY `tx.oncomplete` may return `{ committed: true }`; any `tx.onabort` or `tx.onerror`
 * strictly returns failure (`committed: false`), preserving conflict/cancellation reasons.
 */
async function idbCompareAndPutVault({ expectedPriorRevision, newEnvelope, checkStillValid }) {
  const db = await openIdb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    state.activeWriteTx = tx;
    let abortReason = null;
    let seenStored = null;
    let queuedEnvelope = null;
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      if (state.activeWriteTx === tx) state.activeWriteTx = null;
      resolve(val);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      if (state.activeWriteTx === tx) state.activeWriteTx = null;
      reject(err);
    };

    const store = tx.objectStore(STORE_NAME);
    const getReq = store.get(VAULT_KEY);
    getReq.onsuccess = () => {
      const currentStored = getReq.result ?? null;
      seenStored = currentStored;
      if (typeof checkStillValid === 'function' && !checkStillValid()) {
        abortReason = 'CANCELLED';
        if (typeof tx.abort === 'function') {
          try { tx.abort(); } catch {}
        } else {
          finish({ committed: false, reason: 'CANCELLED', currentStored });
        }
        return;
      }
      const actualRevision = vaultRevisionKey(currentStored);
      if (actualRevision !== expectedPriorRevision) {
        abortReason = 'CONFLICT';
        if (typeof tx.abort === 'function') {
          try { tx.abort(); } catch {}
        } else {
          finish({ committed: false, reason: 'CONFLICT', currentStored });
        }
        return;
      }
      const nextRevision = Math.max(0, Number(currentStored?.vaultRevision) || 0) + 1;
      queuedEnvelope = { ...newEnvelope, vaultRevision: nextRevision };
      store.put(queuedEnvelope, VAULT_KEY);
    };
    getReq.onerror = () => fail(getReq.error);
    tx.oncomplete = () => {
      if (!queuedEnvelope || abortReason) {
        finish({ committed: false, reason: abortReason || 'ABORTED', currentStored: seenStored });
        return;
      }
      notifySiblingTabsVaultCommitted(vaultRevisionKey(queuedEnvelope));
      finish({ committed: true, reason: 'OK', currentStored: queuedEnvelope });
    };
    tx.onabort = () => {
      finish({
        committed: false,
        reason: abortReason || 'ABORTED',
        currentStored: abortReason ? seenStored : null,
      });
    };
    tx.onerror = () => {
      if (abortReason) {
        finish({ committed: false, reason: abortReason, currentStored: seenStored });
      } else {
        fail(tx.error || new Error('IndexedDB write transaction failed'));
      }
    };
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

function ccdDecimalToMicro(raw) {
  const s = String(raw || '').trim();
  if (!/^\d+(?:\.\d{1,6})?$/.test(s)) {
    throw new Error('Enter a valid CCD amount with up to 6 decimal places.');
  }
  const [whole, frac = ''] = s.split('.');
  const micro = BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, '0'));
  if (micro <= 0n) throw new Error('Amount must be greater than 0 CCD.');
  return micro;
}

function formatMicroCcd(microBig) {
  const v = BigInt(microBig || 0);
  const whole = v / 1_000_000n;
  const frac = (v % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
}

function getConfirmedIdentityForSession() {
  const ids = state.unlockedPayload?.identityObjects || {};
  const entries = Object.values(ids);
  return entries.find((entry) => entry && entry.identityObject && entry.network === state.envelope?.publicMetadata?.network) || null;
}

function renderStateUi() {
  const pill = $('vault-state-pill');
  const secSetup = $('section-setup');
  const secBackup = $('section-backup');
  const secAccount = $('section-account');
  const secActive = $('section-active');
  const activeEnv = getActiveEnvelope();
  const activePayload = getActivePayload();
  const meta = activeEnv?.publicMetadata;

  if (!activePayload) {
    if (pill) {
      pill.textContent = state.envelope ? 'Locked (Offline)' : 'Not Created';
      pill.className = 'pill warn';
    }
    if (secSetup) secSetup.hidden = false;
    if (secBackup) secBackup.hidden = true;
    if (secAccount) secAccount.hidden = true;
    if (secActive) secActive.hidden = true;
    const stagedBanner = $('staged-replace-banner');
    if (stagedBanner) stagedBanner.hidden = true;
    return;
  }

  if (state.stagedCandidate || !meta?.backupVerified) {
    if (pill) {
      pill.textContent = meta?.recoveryMode === 'encrypted_backup_only' ? 'Post-Import Backup Required' : 'Backup Required';
      pill.className = 'pill warn';
    }
    if (secSetup) secSetup.hidden = true;
    if (secBackup) secBackup.hidden = false;
    if (secAccount) secAccount.hidden = true;
    if (secActive) secActive.hidden = true;
    const stagedBanner = $('staged-replace-banner');
    if (stagedBanner) {
      const replacing = Boolean(state.stagedCandidate?.replacingExisting && state.envelope);
      stagedBanner.hidden = !replacing;
      if (replacing) {
        if ($('staged-current-vault')) $('staged-current-vault').textContent = describeVaultEnvelope(state.envelope);
        if ($('staged-proposed-vault')) $('staged-proposed-vault').textContent = describeVaultEnvelope(state.stagedCandidate.envelope);
      }
    }
    renderBackupStep();
    return;
  }

  if (meta.accountStatus !== 'confirmed' || !meta.dedicatedAccountAddress) {
    if (pill) { pill.textContent = 'Account Setup Needed'; pill.className = 'pill warn'; }
    if (secSetup) secSetup.hidden = true;
    if (secBackup) secBackup.hidden = true;
    if (secAccount) secAccount.hidden = false;
    if (secActive) secActive.hidden = true;
    const confirmedId = getConfirmedIdentityForSession();
    const deployBtn = $('btn-deploy-account');
    if (deployBtn) deployBtn.disabled = !confirmedId;
    if (confirmedId && $('ip-identity-status')) {
      $('ip-identity-status').textContent = `✓ Confirmed Concordium identity (IP #${confirmedId.ipIdentity}) sealed in local vault. Click "Deploy Finalized On-Chain Account" to publish your dedicated payer.`;
    }
    return;
  }

  if (pill) { pill.textContent = 'Unlocked & Online'; pill.className = 'pill ok'; }
  if (secSetup) secSetup.hidden = true;
  if (secBackup) secBackup.hidden = true;
  if (secAccount) secAccount.hidden = true;
  if (secActive) secActive.hidden = false;
  if ($('active-dedicated-addr')) $('active-dedicated-addr').textContent = meta.dedicatedAccountAddress;
  if ($('active-dedicated-pubkey')) $('active-dedicated-pubkey').textContent = meta.dedicatedPublicKeyHex || '—';
  if ($('active-owner-addr')) $('active-owner-addr').textContent = meta.ownerAccountAddress || 'Not pinned yet';
  if ($('active-recovery-mode')) {
    $('active-recovery-mode').textContent =
      meta.recoveryMode === 'encrypted_backup_only'
        ? 'Encrypted Backup File Only (.aos-vault.json · imported raw key)'
        : '24-Word Recovery Phrase + Encrypted Backup File';
  }
  void refreshDedicatedBalance();
}

function renderBackupStep() {
  const activeEnv = getActiveEnvelope();
  const activePayload = getActivePayload();
  const meta = activeEnv?.publicMetadata;
  const mnemonicBox = $('backup-mnemonic-box');
  const importedBox = $('backup-imported-only-box');
  if (meta?.recoveryMode === 'encrypted_backup_only') {
    if (mnemonicBox) mnemonicBox.hidden = true;
    if (importedBox) importedBox.hidden = false;
    const confirmBtn = $('btn-confirm-post-import-backup');
    if (confirmBtn) confirmBtn.disabled = !state.postImportBackupDownloaded;
    return;
  }
  if (mnemonicBox) mnemonicBox.hidden = false;
  if (importedBox) importedBox.hidden = true;

  const grid = $('seed-grid');
  const quizRow = $('quiz-row');
  const mnemonic = activePayload?.mnemonic || '';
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
    el.textContent = `${formatMicroCcd(disp)} CCD spendable`;
  } catch {
    el.textContent = 'Awaiting finalized chain balance…';
  }
}

function downloadEncryptedBackupFile() {
  const env = getActiveEnvelope();
  if (!env) return;
  const blob = new Blob([JSON.stringify(env, null, 2) + '\n'], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `agent-os-dedicated-wallet-backup-${Date.now()}.aos-vault.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function notifyLauncher(type, payload) {
  if (!window.opener || !state.launcherOrigin) return false;
  window.opener.postMessage({ channel: 'agent-os-wallet-signer/v1', type, payload }, state.launcherOrigin);
  return true;
}

async function ensureIdentityProvidersLoaded(network) {
  if (state.providers.length > 0 && state.globalContext) return;
  const proxy = getProxyBase(network);
  const [ipRes, globRes] = await Promise.all([
    fetch(`${proxy}/v0/ip_info`),
    fetch(`${proxy}/v0/global`),
  ]);
  if (!ipRes.ok || !globRes.ok) throw new Error('Could not reach Concordium Wallet Proxy for Identity Providers.');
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
}

async function pollIdentityCodeUriAndSeal(codeUri, ipId) {
  const opEpoch = state.sessionEpoch;
  if (!state.unlockedPayload || !state.envelope) {
    setStatus('setup-status', 'Identity Provider callback captured! Unlock your local vault above to finish identity verification & account deployment.');
    return false;
  }
  const net = state.envelope.publicMetadata.network;
  if (
    state.pendingIpSession &&
    Number.isInteger(state.pendingIpSession.ipId) &&
    Number.isInteger(ipId) &&
    ipId !== state.pendingIpSession.ipId
  ) {
    throw new Error(
      `IP_CALLBACK_MISMATCH: Callback ipId (${ipId}) does not match initiated Identity Provider (#${state.pendingIpSession.ipId}).`,
    );
  }
  const resolvedIpId = Number.isInteger(ipId) ? ipId : Number(state.pendingIpSession?.ipId ?? $('ip-select')?.value ?? 0);
  let parsedCodeUrl;
  try {
    parsedCodeUrl = new URL(codeUri);
  } catch {
    throw new Error('Invalid Identity Provider code_uri.');
  }
  if (parsedCodeUrl.protocol !== 'https:') {
    throw new Error('Identity Provider code_uri must use HTTPS.');
  }
  await ensureIdentityProvidersLoaded(net);
  const matchingProvider = state.providers.find((p) => Number(p.ipInfo?.ipIdentity) === resolvedIpId);
  if (matchingProvider?.metadata?.issuanceStart) {
    try {
      const expectedHost = new URL(matchingProvider.metadata.issuanceStart).hostname.toLowerCase();
      const actualHost = parsedCodeUrl.hostname.toLowerCase();
      if (actualHost !== expectedHost && !actualHost.endsWith(`.${expectedHost.split('.').slice(-2).join('.')}`)) {
        throw new Error(
          `IP_CALLBACK_HOST_MISMATCH: code_uri host (${actualHost}) does not match Identity Provider host (${expectedHost}).`,
        );
      }
    } catch (e) {
      if (e instanceof Error && e.message.includes('IP_CALLBACK_HOST_MISMATCH')) throw e;
    }
  }
  setStatus('account-status', `Checking Identity Provider status for IP #${resolvedIpId}…`);

  for (let attempt = 0; attempt < 20; attempt++) {
    if (opEpoch !== state.sessionEpoch || !state.unlockedPayload || !state.envelope) return false;
    const res = await fetch(codeUri, { headers: { Accept: 'application/json' } });
    if (opEpoch !== state.sessionEpoch || !state.unlockedPayload || !state.envelope) return false;
    if (!res.ok) throw new Error(`Identity Provider status check returned HTTP ${res.status}.`);
    const body = await res.json();
    if (body?.status === 'pending') {
      setStatus('account-status', `Identity Provider still verifying (attempt ${attempt + 1}/20)…`);
      await new Promise((r) => setTimeout(r, 3000));
      continue;
    }
    if (body?.status === 'error') {
      throw new Error(body?.detail || 'Identity Provider rejected the verification request.');
    }
    const identityObject = body?.token?.identityObject ?? body?.token?.value ?? body?.token;
    if (!identityObject || typeof identityObject !== 'object') {
      throw new Error('Identity Provider response did not contain a signed identityObject.');
    }

    const identityIndex = Number(state.pendingIpSession?.identityIndex ?? 0);
    const idKey = `${net}:${resolvedIpId}:${identityIndex}`;
    state.unlockedPayload.identityObjects = {
      ...(state.unlockedPayload.identityObjects || {}),
      [idKey]: {
        network: net,
        ipIdentity: resolvedIpId,
        identityIndex,
        confirmedAt: new Date().toISOString(),
        identityObject,
      },
    };
    const priorRev = vaultRevisionKey(state.envelope);
    const updated = await sealIsolatedVaultEnvelope({
      plaintextPayload: state.unlockedPayload,
      passphrase: state.passphraseInRam,
      publicMetadata: state.envelope.publicMetadata,
    });
    if (opEpoch !== state.sessionEpoch) return false;
    const cas = await idbCompareAndPutVault({
      expectedPriorRevision: priorRev,
      newEnvelope: updated,
      checkStillValid: () => opEpoch === state.sessionEpoch && Boolean(state.unlockedPayload),
    });
    if (!cas.committed) {
      if (cas.reason === 'CONFLICT') {
        state.envelope = cas.currentStored;
        lockWalletSession('Vault updated in another tab');
        setStatus('setup-status', 'Another tab updated the saved local vault. Re-authenticate against the latest saved vault.', true);
      }
      return false;
    }
    state.envelope = cas.currentStored;
    await idbPut(PENDING_IP_KEY, null);
    if (opEpoch !== state.sessionEpoch || !state.unlockedPayload) {
      state.unlockedPayload = null;
      state.unlockedVaultRevision = '';
      state.passphraseInRam = '';
      revokeSessionGrants();
      renderStateUi();
      return false;
    }
    state.unlockedVaultRevision = vaultRevisionKey(state.envelope);
    state.pendingIpSession = null;
    setStatus('account-status', `✓ Concordium Identity Object (IP #${resolvedIpId}) sealed locally! Click "Deploy Finalized On-Chain Account" to complete.`);
    renderStateUi();
    return true;
  }
  setStatus('account-status', 'Identity Provider is still pending. Click "Check Identity Status" again in a few moments.');
  return false;
}

async function pollSubmissionFinality(network, txHash, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  const proxy = getProxyBase(network);
  while (Date.now() < deadline) {
    // Try lobby helper first (CORS-safe & consistent), fall back to wallet-proxy
    let statusObj = null;
    try {
      const lRes = await fetch(
        `${state.lobbyOrigin}/api/v1/spend-control/concordium/tx-status?network=${encodeURIComponent(network)}&txHash=${encodeURIComponent(txHash)}`,
      );
      if (lRes.ok) {
        const lJson = await lRes.json();
        if (lJson?.ok) statusObj = lJson;
      }
    } catch {
      // fall through to wallet-proxy
    }
    if (!statusObj) {
      const pRes = await fetch(`${proxy}/v0/submissionStatus/${encodeURIComponent(txHash)}`);
      if (pRes.ok) {
        const pJson = await pRes.json();
        if (pJson?.status === 'finalized') {
          const outcome = pJson?.outcome === 'reject' ? 'rejected' : 'finalized';
          statusObj = { status: outcome, actualFeeAtomic: pJson?.cost ? String(pJson.cost) : '0', blockHash: pJson?.blockHashes?.[0] };
        }
      }
    }
    if (statusObj?.status === 'finalized') return statusObj;
    if (statusObj?.status === 'rejected') {
      throw new Error(`Concordium transaction ${txHash.slice(0, 12)}… was rejected on-chain.`);
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error(`Timed out waiting for finality of transaction ${txHash.slice(0, 12)}….`);
}

async function boot() {
  try {
    const cfgRes = await fetch('/config.json');
    if (cfgRes.ok) {
      const cfg = await cfgRes.json();
      if (Array.isArray(cfg.allowedLauncherOrigins)) state.allowedLauncherOrigins = cfg.allowedLauncherOrigins;
      if (cfg.walletProxy) state.walletProxy = cfg.walletProxy;
      if (cfg.lobbyOrigin) state.lobbyOrigin = String(cfg.lobbyOrigin).replace(/\/$/, '');
    }
  } catch {
    // keep defaults
  }

  const params = new URLSearchParams(window.location.search);
  const reqOrigin = params.get('launcherOrigin') || '';
  const ownerParam = params.get('ownerAddress') || '';
  const netParam = params.get('network') || '';
  const challengeParam = params.get('pairingChallenge') || '';
  const nonceParam = params.get('nonce') || challengeParam;
  const expiresParam = Number(params.get('expiresAt') || 0);
  if (challengeParam) state.pairingChallenge = challengeParam;
  if (ownerParam && $('wallet-owner-address')) $('wallet-owner-address').value = ownerParam;
  if ((netParam === 'ccd:mainnet' || netParam === 'ccd:testnet') && $('wallet-network')) $('wallet-network').value = netParam;

  state.envelope = await idbGet(VAULT_KEY);
  try {
    await walletRegistry.migrateV1IfNeeded();
  } catch {
    // non-fatal on legacy mock environments
  }

  const entryDecision = detectWalletEntryMode({
    hasSavedVault: Boolean(state.envelope),
    launcherOrigin: reqOrigin,
    allowedLauncherOrigins: state.allowedLauncherOrigins,
    pairingChallenge: challengeParam,
    nonce: nonceParam,
    expiresAtSec: expiresParam,
  });

  if (entryDecision.mode === 'pair') {
    state.launcherOrigin = entryDecision.launcherOrigin;
    if ($('connected-grant-banner')) {
      $('connected-grant-banner').textContent = `✓ Verified Launcher Origin: ${entryDecision.launcherOrigin} (Origin isolation active; untrusted origins rejected fail-closed).`;
    }
    try {
      const resumeObj = buildMobileResumeState({
        launcherOrigin: entryDecision.launcherOrigin,
        allowedLauncherOrigins: state.allowedLauncherOrigins,
        network: netParam || state.envelope?.publicMetadata?.network || 'ccd:mainnet',
        step: 'pair',
        nonce: entryDecision.nonce,
        expiresAtSec: entryDecision.expiresAtSec,
      });
      globalThis.sessionStorage?.setItem(RESUME_SESSION_KEY, JSON.stringify(resumeObj));
    } catch {
      // ignore storage errors
    }
    if (!window.opener && $('handoff-recovery-panel')) {
      $('handoff-recovery-panel').hidden = false;
      if ($('handoff-recovery-title')) $('handoff-recovery-title').textContent = 'Continue pairing from this tab';
      if ($('handoff-recovery-copy')) {
        $('handoff-recovery-copy').textContent =
          'Your browser opened this wallet without a direct popup link (popup blocked or mobile app switch). Unlock or set up your wallet below, then click Return to Launch.';
      }
    }
  } else if (entryDecision.mode === 'rejected') {
    if ($('connected-grant-banner')) {
      $('connected-grant-banner').style.color = '#ffc4cf';
      $('connected-grant-banner').textContent = `✗ ${entryDecision.error}`;
    }
  } else {
    // Standalone mode: check secret-free mobile tab resume state if present
    let resumed = null;
    try {
      resumed = parseMobileResumeState(globalThis.sessionStorage?.getItem(RESUME_SESSION_KEY), state.allowedLauncherOrigins);
    } catch {
      resumed = null;
    }
    if (resumed && $('handoff-recovery-panel')) {
      state.launcherOrigin = resumed.launcherOrigin;
      $('handoff-recovery-panel').hidden = false;
    }
    if ($('connected-grant-banner')) {
      $('connected-grant-banner').textContent = state.envelope
        ? 'Standalone wallet ready: unlock your saved wallet locally or connect through Launch.'
        : 'Standalone wallet ready: connect through Launch, restore an encrypted backup, or create a dedicated agent wallet.';
    }
  }
  state.pendingIpSession = await idbGet(PENDING_IP_KEY);
  state.pendingReturnRecord = await idbGet(PENDING_RETURN_KEY);
  const savedJournal = await idbGet(JOURNAL_KEY);
  if (Array.isArray(savedJournal)) {
    state.signedOrderJournal = new Map(savedJournal);
  }

  // W1: Capture Identity Provider redirect callback WITHOUT overwriting the immutable initiated ipId!
  const cb = parseIdentityCallbackParams(window.location.search, window.location.hash);
  if (cb.isCallback && cb.codeUri) {
    const initiatedIpId = Number.isInteger(state.pendingIpSession?.ipId) ? state.pendingIpSession.ipId : null;
    if (initiatedIpId !== null && Number.isInteger(cb.ipId) && cb.ipId !== initiatedIpId) {
      setStatus(
        'account-status',
        `✗ Rejected mismatched Identity Provider callback (callback ipId #${cb.ipId} !== initiated ipId #${initiatedIpId}).`,
        true,
      );
    } else {
      state.pendingIpSession = {
        ...(state.pendingIpSession || {}),
        ipId: initiatedIpId ?? cb.ipId ?? 0,
        callbackIpId: cb.ipId ?? initiatedIpId ?? 0,
        codeUri: cb.codeUri,
        returnedAt: new Date().toISOString(),
      };
      await idbPut(PENDING_IP_KEY, state.pendingIpSession);
      if ($('ip-callback-input')) $('ip-callback-input').value = cb.codeUri;
    }
    // Strip code_uri from URL bar so callback tokens never linger in history
    try {
      window.history.replaceState({}, document.title, window.location.pathname);
    } catch {
      // ignore
    }
    setStatus('setup-status', '✓ Identity Provider callback received! Unlock your vault passphrase below to seal your identity & deploy your finalized account.');
  } else if (state.pendingIpSession?.codeUri && $('ip-callback-input')) {
    $('ip-callback-input').value = state.pendingIpSession.codeUri;
  }

  renderStateUi();
  notifyLauncher('WALLET_READY', {
    hasVault: Boolean(state.envelope),
    unlocked: false,
    publicMetadata: state.envelope?.publicMetadata ?? null,
  });
}

$('btn-create-vault')?.addEventListener('click', async () => {
  const opEpoch = state.sessionEpoch;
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
        recoveryMode: 'mnemonic_and_encrypted_backup',
      },
    });
    if (opEpoch !== state.sessionEpoch) return;
    const latestStored = await idbGet(VAULT_KEY);
    if (opEpoch !== state.sessionEpoch) return;
    state.envelope = latestStored;
    invalidatePendingCandidates();
    const candidateId = ++state.nextCandidateId;
    // Stage candidate non-destructively: NEVER overwrite an existing saved local vault before backup confirmation!
    state.stagedCandidate = {
      candidateId,
      cancelled: false,
      envelope: env,
      unlockedPayload: plaintextPayload,
      passphraseInRam: pass1,
      mode: 'create',
      replacingExisting: Boolean(latestStored),
      expectedPriorRevision: vaultRevisionKey(latestStored),
    };
    state.sessionExpiresAtSec = Math.floor(Date.now() / 1000) + 3600;
    clearSensitiveUiState();
    setStatus(
      'backup-status',
      latestStored
        ? '✓ New 24-word vault staged locally (existing vault untouched). Complete Step 2 backup confirmation and explicit replacement check to promote it.'
        : '✓ Encrypted 24-word vault staged locally. Complete Step 2 backup confirmation next.',
    );
    renderStateUi();
  } catch (err) {
    setStatus('setup-status', err instanceof Error ? err.message : String(err), true);
  }
});

$('btn-unlock-vault')?.addEventListener('click', async () => {
  const opEpoch = state.sessionEpoch;
  const unlockOpId = ++state.activeUnlockOpId;
  const pass = $('wallet-passphrase')?.value || '';
  const latestStored = await idbGet(VAULT_KEY);
  if (opEpoch !== state.sessionEpoch || unlockOpId !== state.activeUnlockOpId) return;
  state.envelope = latestStored;
  if (!latestStored) return setStatus('setup-status', 'No local vault found. Create a new wallet or restore a backup.', true);
  if (!pass) return setStatus('setup-status', 'Enter your vault passphrase to unlock.', true);
  const targetEnvelope = latestStored;
  const targetRev = vaultRevisionKey(targetEnvelope);
  try {
    const payload = await unsealIsolatedVaultEnvelope(targetEnvelope, pass);
    // If a newer unlock, Lock, or sibling-tab commit superseded this operation, exit quietly
    // WITHOUT clobbering the newer session state, grants, or UI!
    if (opEpoch !== state.sessionEpoch || unlockOpId !== state.activeUnlockOpId) {
      return;
    }
    // Always re-read IndexedDB directly after decrypting so a sibling-tab vault replacement
    // (even if BroadcastChannel notification was missed or delayed) can NEVER mix Vault A's
    // decrypted payload with Vault B's public metadata!
    const liveStored = await idbGet(VAULT_KEY);
    if (opEpoch !== state.sessionEpoch || unlockOpId !== state.activeUnlockOpId) {
      return;
    }
    if (!liveStored || vaultRevisionKey(liveStored) !== targetRev) {
      state.envelope = liveStored;
      state.unlockedPayload = null;
      state.unlockedVaultRevision = '';
      state.passphraseInRam = '';
      state.sessionExpiresAtSec = 0;
      revokeSessionGrants();
      clearSensitiveUiState();
      setStatus(
        'setup-status',
        'Saved local vault changed while unlocking. Re-enter your passphrase to unlock the current vault.',
        true,
      );
      renderStateUi();
      return;
    }
    invalidatePendingCandidates();
    // Always revoke any intervening/prior signing grants before activating a newly unlocked session!
    revokeSessionGrants();
    state.envelope = liveStored;
    state.unlockedPayload = payload;
    state.unlockedVaultRevision = targetRev;
    state.passphraseInRam = pass;
    state.sessionExpiresAtSec = Math.floor(Date.now() / 1000) + 3600;
    // Always clear sensitive inputs immediately after successful unlock (prevents same-tab re-unlock after Lock)!
    clearSensitiveUiState();
    setStatus('setup-status', '✓ Dedicated wallet unlocked locally (1-hour active signing session).');
    renderStateUi();
    notifyLauncher('WALLET_UNLOCKED', { publicMetadata: state.envelope.publicMetadata });
    // W1: Automatically resume pending Identity Provider callback after unlock!
    if (state.pendingIpSession?.codeUri && state.envelope.publicMetadata?.accountStatus !== 'confirmed') {
      void pollIdentityCodeUriAndSeal(state.pendingIpSession.codeUri, state.pendingIpSession.ipId).catch((e) => {
        setStatus('account-status', e instanceof Error ? e.message : String(e), true);
      });
    }
    // W4: Automatically reconcile any durable in-flight Return-of-Funds broadcast after reload!
    if (state.pendingReturnRecord?.txHash && state.envelope.publicMetadata?.accountStatus === 'confirmed') {
      const pend = state.pendingReturnRecord;
      setStatus('active-status', `Reconciling previously submitted Return-of-Funds tx ${pend.txHash.slice(0, 12)}…`);
      void pollSubmissionFinality(pend.network, pend.txHash, 60_000)
        .then(async (fin) => {
          if (opEpoch !== state.sessionEpoch) return;
          await idbPut(PENDING_RETURN_KEY, null);
          state.pendingReturnRecord = null;
          await refreshDedicatedBalance();
          setStatus(
            'active-status',
            `✓ Reconciled Return of Funds FINALIZED (${formatMicroCcd(pend.amountMicroCcd)} CCD → ${pend.destination.slice(0, 12)}…, tx ${pend.txHash.slice(0, 12)}…, fee ${formatMicroCcd(fin.actualFeeAtomic || '0')} CCD).`,
          );
        })
        .catch((e) => {
          if (opEpoch !== state.sessionEpoch) return;
          setStatus('active-status', `Pending Return-of-Funds tx ${pend.txHash.slice(0, 12)}… still awaiting confirmation: ${e instanceof Error ? e.message : String(e)}`, true);
        });
    }
  } catch (err) {
    if (opEpoch !== state.sessionEpoch || unlockOpId !== state.activeUnlockOpId) return;
    // Ensure failed unlock keeps wallet strictly locked and grants cleared
    state.unlockedPayload = null;
    state.passphraseInRam = '';
    revokeSessionGrants();
    setStatus('setup-status', err instanceof Error ? err.message : String(err), true);
  }
});

$('btn-restore-backup')?.addEventListener('click', () => {
  const p = $('restore-panel');
  if (p) p.hidden = !p.hidden;
});

async function commitRestoredVault(cand, opEpoch) {
  if (opEpoch !== state.sessionEpoch || cand.cancelled) return;
  const replacingExisting = Boolean(cand.replacingExisting);
  if (!cand.envelope?.publicMetadata?.backupVerified) {
    // Unverified backup file must complete backup confirmation before promoting over an existing primary vault
    invalidatePendingCandidates();
    state.stagedCandidate = {
      candidateId: ++state.nextCandidateId,
      cancelled: false,
      envelope: cand.envelope,
      unlockedPayload: cand.unlockedPayload,
      passphraseInRam: cand.passphraseInRam,
      mode: 'restore_unverified',
      replacingExisting,
      expectedPriorRevision: cand.expectedPriorRevision,
    };
    state.sessionExpiresAtSec = Math.floor(Date.now() / 1000) + 3600;
    clearSensitiveUiState();
    setStatus('backup-status', 'Restored backup has not been verified yet. Complete Step 2 backup confirmation before activating.');
    renderStateUi();
    return;
  }
  const isRestoreStillAuthorized = () =>
    opEpoch === state.sessionEpoch &&
    !cand.cancelled &&
    (!cand.requiresExplicitConfirm || state.pendingRestoreCandidate?.candidateId === cand.candidateId);
  const cas = await idbCompareAndPutVault({
    expectedPriorRevision: cand.expectedPriorRevision,
    newEnvelope: cand.envelope,
    checkStillValid: isRestoreStillAuthorized,
  });
  if (!cas.committed) {
    if (cas.reason === 'CONFLICT') {
      state.envelope = cas.currentStored;
      cand.replacingExisting = Boolean(cas.currentStored);
      cand.expectedPriorRevision = vaultRevisionKey(cas.currentStored);
      cand.requiresExplicitConfirm = true;
      state.pendingRestoreCandidate = cand;
      const box = $('restore-replace-confirm-box');
      if (box) box.hidden = false;
      if ($('restore-current-vault')) $('restore-current-vault').textContent = describeVaultEnvelope(cas.currentStored);
      if ($('restore-proposed-vault')) $('restore-proposed-vault').textContent = describeVaultEnvelope(cand.envelope);
      setStatus(
        'setup-status',
        `VAULT_CONFLICT: Another tab updated the saved vault (${describeVaultEnvelope(cas.currentStored)}). Review and explicitly confirm replacement below.`,
        true,
      );
      renderStateUi();
      return;
    }
    if (opEpoch === state.sessionEpoch) {
      state.envelope = await idbGet(VAULT_KEY).catch(() => state.envelope);
      setStatus(
        'setup-status',
        cas.reason === 'ABORTED'
          ? 'VAULT_WRITE_ABORTED: Saving the restored vault was aborted before commit — existing saved local vault remains intact.'
          : 'Restore was cancelled before saving — existing saved local vault remains intact.',
        cas.reason === 'ABORTED',
      );
      renderStateUi();
    }
    return;
  }
  const committedEnv = cas.currentStored;
  state.envelope = committedEnv;
  // If Lock or Cancel won while awaiting persistence, retain the durable committed vault and stay LOCKED!
  if (!isRestoreStillAuthorized()) {
    state.unlockedPayload = null;
    state.unlockedVaultRevision = '';
    state.passphraseInRam = '';
    state.stagedCandidate = null;
    state.pendingRestoreCandidate = null;
    revokeSessionGrants();
    renderStateUi();
    return;
  }
  state.unlockedPayload = cand.unlockedPayload;
  state.unlockedVaultRevision = vaultRevisionKey(committedEnv);
  state.passphraseInRam = cand.passphraseInRam;
  state.stagedCandidate = null;
  state.pendingRestoreCandidate = null;
  state.sessionExpiresAtSec = Math.floor(Date.now() / 1000) + 3600;
  revokeSessionGrants();
  if (replacingExisting) {
    notifyLauncher('WALLET_OFFLINE', { reason: 'Vault replaced — re-pair grant required' });
  }
  clearSensitiveUiState();
  setStatus(
    'setup-status',
    cand.kind === 'backup_file'
      ? '✓ Restored encrypted wallet backup locally! You can now prove control of the same dedicated account.'
      : '✓ Restored 24-word recovery seed locally! Confirm your on-chain account in Step 3.',
  );
  renderStateUi();
  notifyLauncher('WALLET_UNLOCKED', { publicMetadata: state.envelope.publicMetadata });
}

$('btn-confirm-restore')?.addEventListener('click', async () => {
  const opEpoch = state.sessionEpoch;
  const fileEl = $('restore-backup-file');
  const fileObj = fileEl?.files?.[0] || null;
  let raw = ($('restore-input')?.value || '').trim();
  if (fileObj) {
    raw = (await fileObj.text()).trim();
    if (opEpoch !== state.sessionEpoch) return;
  }
  const pass = $('wallet-passphrase')?.value || '';
  const network = $('wallet-network')?.value || 'ccd:mainnet';
  const ownerAddr = ($('wallet-owner-address')?.value || '').trim();
  if (!raw || pass.length < 12) return setStatus('setup-status', 'Select your .aos-vault.json backup file (or enter 24 words) and a 12+ char passphrase.', true);
  try {
    let env;
    let payload;
    let kind;
    if (raw.startsWith('{')) {
      env = JSON.parse(raw);
      payload = await unsealIsolatedVaultEnvelope(env, pass);
      // Successful decryption of an exported .aos-vault.json file proves the user holds a valid
      // decryptable backup file + passphrase, so promote backupVerified = true on restore.
      if (!env?.publicMetadata?.backupVerified) {
        env = await sealIsolatedVaultEnvelope({
          plaintextPayload: payload,
          passphrase: pass,
          publicMetadata: { ...(env.publicMetadata || {}), backupVerified: true },
        });
      }
      kind = 'backup_file';
    } else {
      const derived = deriveHdSigningMaterial(sdk, { mnemonic: raw, network });
      payload = { mnemonic: raw, signingKeyHex: derived.signingKeyHex, network, identityObjects: {} };
      env = await sealIsolatedVaultEnvelope({
        plaintextPayload: payload,
        passphrase: pass,
        publicMetadata: {
          network,
          backupVerified: true,
          ownerAccountAddress: ownerAddr,
          dedicatedPublicKeyHex: derived.publicKeyHex,
          accountStatus: 'uninitialized',
          recoveryMode: 'mnemonic_and_encrypted_backup',
        },
      });
      kind = 'mnemonic';
    }
    if (opEpoch !== state.sessionEpoch) return;
    const latestStored = await idbGet(VAULT_KEY);
    if (opEpoch !== state.sessionEpoch) return;
    state.envelope = latestStored;
    invalidatePendingCandidates();
    const candidate = {
      candidateId: ++state.nextCandidateId,
      cancelled: false,
      envelope: env,
      unlockedPayload: payload,
      passphraseInRam: pass,
      kind,
      replacingExisting: Boolean(latestStored),
      requiresExplicitConfirm: Boolean(latestStored),
      expectedPriorRevision: vaultRevisionKey(latestStored),
    };
    // If a primary vault already exists in IndexedDB, require explicit confirmation naming current vs proposed account!
    if (latestStored) {
      state.pendingRestoreCandidate = candidate;
      clearSensitiveUiState();
      const box = $('restore-replace-confirm-box');
      if (box) box.hidden = false;
      if ($('restore-current-vault')) $('restore-current-vault').textContent = describeVaultEnvelope(latestStored);
      if ($('restore-proposed-vault')) $('restore-proposed-vault').textContent = describeVaultEnvelope(env);
      setStatus('setup-status', 'Existing local vault preserved. Confirm replacement below to switch to the restored backup, or cancel to keep your existing vault.');
      return;
    }
    await commitRestoredVault(candidate, opEpoch);
  } catch (err) {
    if (opEpoch !== state.sessionEpoch) return;
    setStatus('setup-status', err instanceof Error ? err.message : String(err), true);
  }
});

$('btn-confirm-restore-replace')?.addEventListener('click', async () => {
  const opEpoch = state.sessionEpoch;
  const cand = state.pendingRestoreCandidate;
  if (!cand || cand.cancelled) return;
  try {
    await commitRestoredVault(cand, opEpoch);
  } catch (err) {
    if (opEpoch !== state.sessionEpoch) return;
    setStatus('setup-status', err instanceof Error ? err.message : String(err), true);
  }
});

$('btn-cancel-restore-replace')?.addEventListener('click', () => {
  state.sessionEpoch += 1;
  invalidatePendingCandidates();
  clearSensitiveUiState();
  setStatus('setup-status', 'Restore cancelled — your existing saved local vault was kept untouched.');
});

$('btn-cancel-staged-switch')?.addEventListener('click', () => {
  // Synchronously invalidate candidate identity, bump epoch, and abort any pending IndexedDB write tx!
  state.sessionEpoch += 1;
  invalidatePendingCandidates();
  clearSensitiveUiState();
  setStatus('setup-status', 'Vault switch cancelled — your existing saved local vault remains intact.');
  renderStateUi();
});

$('btn-lock-during-backup')?.addEventListener('click', () => {
  lockWalletSession('Locked / cancelled during backup setup');
});

$('btn-lock-during-account')?.addEventListener('click', () => {
  lockWalletSession('Locked during account setup');
});

$('btn-download-backup')?.addEventListener('click', () => downloadEncryptedBackupFile());
$('btn-export-backup-active')?.addEventListener('click', () => downloadEncryptedBackupFile());

// W5: Mandatory fresh post-import encrypted backup flow (verifies the ACTUAL downloaded file from disk!)
$('btn-download-post-import-backup')?.addEventListener('click', () => {
  downloadEncryptedBackupFile();
  state.postImportBackupDownloaded = true;
  const btn = $('btn-confirm-post-import-backup');
  if (btn) btn.disabled = false;
  setStatus('backup-status', '✓ Downloaded fresh post-import .aos-vault.json backup. Re-select that downloaded file in Step 2 and click "3. Verify Exported File & Confirm Backup".');
});

$('btn-confirm-post-import-backup')?.addEventListener('click', async () => {
  const opEpoch = state.sessionEpoch;
  const staged = state.stagedCandidate;
  const stagedId = staged?.candidateId ?? null;
  const activePayload = getActivePayload();
  const activeEnv = getActiveEnvelope();
  const activePass = getActivePassphrase();
  if (!activePayload || !activeEnv || !state.postImportBackupDownloaded) return;
  const isStagedReplacement = Boolean(staged?.replacingExisting);
  const expectedPriorRevision = staged ? staged.expectedPriorRevision : vaultRevisionKey(state.envelope);
  const isStillAuthorized = () => {
    if (opEpoch !== state.sessionEpoch) return false;
    if (staged) {
      if (staged.cancelled || state.stagedCandidate?.candidateId !== stagedId) return false;
      if (staged.replacingExisting && !$('chk-confirm-vault-replace')?.checked) return false;
    }
    return true;
  };
  if (isStagedReplacement && !$('chk-confirm-vault-replace')?.checked) {
    return setStatus(
      'backup-status',
      'Check the explicit replacement confirmation box above before replacing your existing saved local vault.',
      true,
    );
  }
  try {
    const fileInput = $('post-import-verify-file');
    const selectedFile = fileInput?.files?.[0];
    if (!selectedFile) {
      return setStatus('backup-status', 'Select your downloaded .aos-vault.json file first so we can verify the exported file itself decrypts cleanly.', true);
    }
    const exportedText = await selectedFile.text();
    if (!isStillAuthorized()) return;
    const exportedEnv = JSON.parse(exportedText);
    const decryptedExport = await unsealIsolatedVaultEnvelope(exportedEnv, activePass);
    if (!isStillAuthorized()) return;
    if (
      exportedEnv?.publicMetadata?.dedicatedAccountAddress !== activeEnv.publicMetadata.dedicatedAccountAddress ||
      exportedEnv?.publicMetadata?.dedicatedPublicKeyHex !== activeEnv.publicMetadata.dedicatedPublicKeyHex ||
      decryptedExport?.signingKeyHex !== activePayload.signingKeyHex
    ) {
      return setStatus(
        'backup-status',
        'BACKUP_MISMATCH: Selected file does not match your current imported dedicated account key. Re-download the fresh post-import backup.',
        true,
      );
    }
    const updated = await sealIsolatedVaultEnvelope({
      plaintextPayload: activePayload,
      passphrase: activePass,
      publicMetadata: { ...activeEnv.publicMetadata, backupVerified: true },
    });
    if (!isStillAuthorized()) return;
    // Atomic single-transaction compare-and-swap checking prior revision + live candidate consent!
    const cas = await idbCompareAndPutVault({
      expectedPriorRevision,
      newEnvelope: updated,
      checkStillValid: isStillAuthorized,
    });
    if (!cas.committed) {
      if (cas.reason === 'CONFLICT') {
        state.envelope = cas.currentStored;
        if (staged && !staged.cancelled && state.stagedCandidate?.candidateId === stagedId) {
          staged.replacingExisting = Boolean(cas.currentStored);
          staged.expectedPriorRevision = vaultRevisionKey(cas.currentStored);
          if ($('chk-confirm-vault-replace')) $('chk-confirm-vault-replace').checked = false;
          setStatus(
            'backup-status',
            `VAULT_CONFLICT: Another tab saved a vault (${describeVaultEnvelope(cas.currentStored)}). Review the current saved vault above, explicitly check confirmation, and verify again to replace it.`,
            true,
          );
          renderStateUi();
        }
        return;
      }
      if (opEpoch === state.sessionEpoch) {
        state.envelope = await idbGet(VAULT_KEY).catch(() => state.envelope);
        if (cas.reason === 'ABORTED') {
          setStatus(
            'backup-status',
            'VAULT_WRITE_ABORTED: Saving the vault transaction aborted before commit — wallet was NOT activated. Verify your backup and try again.',
            true,
          );
        }
        renderStateUi();
      }
      return;
    }
    const committedEnv = cas.currentStored;
    const prevAddr = state.envelope?.publicMetadata?.dedicatedAccountAddress;
    state.envelope = committedEnv;
    // Recheck lock/cancel state AFTER awaiting persistence: if Lock won after commit, keep durable copy and remain LOCKED!
    if (!isStillAuthorized()) {
      state.unlockedPayload = null;
      state.unlockedVaultRevision = '';
      state.passphraseInRam = '';
      state.stagedCandidate = null;
      revokeSessionGrants();
      renderStateUi();
      return;
    }
    const switchedAccount = Boolean(
      prevAddr && prevAddr !== committedEnv.publicMetadata.dedicatedAccountAddress,
    ) || isStagedReplacement;
    state.unlockedPayload = activePayload;
    state.unlockedVaultRevision = vaultRevisionKey(committedEnv);
    state.passphraseInRam = activePass;
    state.stagedCandidate = null;
    state.sessionExpiresAtSec = Math.floor(Date.now() / 1000) + 3600;
    revokeSessionGrants();
    if (switchedAccount) {
      notifyLauncher('WALLET_OFFLINE', { reason: 'Vault switched to new account — re-pair grant required' });
    }
    clearSensitiveUiState();
    setStatus('backup-status', '✓ Exported post-import backup file independently decrypted & matched your dedicated account!');
    renderStateUi();
    notifyLauncher('WALLET_UNLOCKED', { publicMetadata: state.envelope.publicMetadata });
  } catch (err) {
    if (!isStillAuthorized()) return;
    setStatus('backup-status', `Exported backup verification failed: ${err instanceof Error ? err.message : String(err)}`, true);
  }
});

$('btn-verify-backup')?.addEventListener('click', async () => {
  const opEpoch = state.sessionEpoch;
  const staged = state.stagedCandidate;
  const stagedId = staged?.candidateId ?? null;
  const activePayload = getActivePayload();
  const activeEnv = getActiveEnvelope();
  const activePass = getActivePassphrase();
  if (!activePayload || !activeEnv) return;
  const isStagedReplacement = Boolean(staged?.replacingExisting);
  const expectedPriorRevision = staged ? staged.expectedPriorRevision : vaultRevisionKey(state.envelope);
  const isStillAuthorized = () => {
    if (opEpoch !== state.sessionEpoch) return false;
    if (staged) {
      if (staged.cancelled || state.stagedCandidate?.candidateId !== stagedId) return false;
      if (staged.replacingExisting && !$('chk-confirm-vault-replace')?.checked) return false;
    }
    return true;
  };
  if (isStagedReplacement && !$('chk-confirm-vault-replace')?.checked) {
    return setStatus(
      'backup-status',
      'Check the explicit replacement confirmation box above before replacing your existing saved local vault.',
      true,
    );
  }
  const answers = {};
  document.querySelectorAll('#quiz-row input[data-word-idx]').forEach((el) => {
    answers[el.dataset.wordIdx] = el.value;
  });
  if (!verifyRecoveryChallenge(activePayload.mnemonic, answers)) {
    return setStatus('backup-status', 'One or more confirmation words did not match. Double-check your saved 24 words.', true);
  }
  try {
    const updated = await sealIsolatedVaultEnvelope({
      plaintextPayload: activePayload,
      passphrase: activePass,
      publicMetadata: { ...activeEnv.publicMetadata, backupVerified: true },
    });
    if (!isStillAuthorized()) return;
    const cas = await idbCompareAndPutVault({
      expectedPriorRevision,
      newEnvelope: updated,
      checkStillValid: isStillAuthorized,
    });
    if (!cas.committed) {
      if (cas.reason === 'CONFLICT') {
        state.envelope = cas.currentStored;
        if (staged && !staged.cancelled && state.stagedCandidate?.candidateId === stagedId) {
          staged.replacingExisting = Boolean(cas.currentStored);
          staged.expectedPriorRevision = vaultRevisionKey(cas.currentStored);
          if ($('chk-confirm-vault-replace')) $('chk-confirm-vault-replace').checked = false;
          setStatus(
            'backup-status',
            `VAULT_CONFLICT: Another tab saved a vault (${describeVaultEnvelope(cas.currentStored)}). Review the current saved vault above, explicitly check confirmation, and confirm again to replace it.`,
            true,
          );
          renderStateUi();
        }
        return;
      }
      if (opEpoch === state.sessionEpoch) {
        state.envelope = await idbGet(VAULT_KEY).catch(() => state.envelope);
        if (cas.reason === 'ABORTED') {
          setStatus(
            'backup-status',
            'VAULT_WRITE_ABORTED: Saving the vault transaction aborted before commit — wallet was NOT activated. Try confirming again.',
            true,
          );
        }
        renderStateUi();
      }
      return;
    }
    const committedEnv = cas.currentStored;
    state.envelope = committedEnv;
    // Recheck lock/cancel state AFTER awaiting persistence: if Lock won after commit, keep durable copy and remain LOCKED!
    if (!isStillAuthorized()) {
      state.unlockedPayload = null;
      state.unlockedVaultRevision = '';
      state.passphraseInRam = '';
      state.stagedCandidate = null;
      revokeSessionGrants();
      renderStateUi();
      return;
    }
    state.unlockedPayload = activePayload;
    state.unlockedVaultRevision = vaultRevisionKey(committedEnv);
    state.passphraseInRam = activePass;
    state.stagedCandidate = null;
    state.sessionExpiresAtSec = Math.floor(Date.now() / 1000) + 3600;
    revokeSessionGrants();
    if (isStagedReplacement) {
      notifyLauncher('WALLET_OFFLINE', { reason: 'Vault replaced — re-pair grant required' });
    }
    clearSensitiveUiState();
    setStatus('backup-status', '✓ Recovery backup confirmed! Proceed to Step 3 to create or verify your finalized dedicated Concordium account.');
    renderStateUi();
  } catch (err) {
    if (!isStillAuthorized()) return;
    setStatus('backup-status', err instanceof Error ? err.message : String(err), true);
  }
});

$('btn-load-ips')?.addEventListener('click', async () => {
  const net = state.envelope?.publicMetadata?.network || 'ccd:mainnet';
  setStatus('account-status', `Loading live Concordium Identity Providers (${net})…`);
  try {
    await ensureIdentityProvidersLoaded(net);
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
    state.pendingIpSession = { ipId: selId, identityIndex: 0, network: net, startedAt: new Date().toISOString() };
    await idbPut(PENDING_IP_KEY, state.pendingIpSession);
    const target = `${issuanceStart}?response_type=code&redirect_uri=${encodeURIComponent(callbackUrl)}&scope=identity&state=${encodeURIComponent(JSON.stringify(reqObj))}`;
    setStatus('account-status', 'Opening Concordium Identity Provider verification…');
    window.open(target, '_blank', 'noopener');
  } catch (err) {
    setStatus('account-status', err instanceof Error ? err.message : String(err), true);
  }
});

// W1: Complete Identity Provider callback manually or automatically
$('btn-complete-ip')?.addEventListener('click', async () => {
  const rawInput = ($('ip-callback-input')?.value || '').trim();
  if (!rawInput) return setStatus('account-status', 'Paste the Identity Provider callback URL or code_uri first.', true);
  try {
    let codeUri = rawInput;
    let ipId = state.pendingIpSession?.ipId ?? Number($('ip-select')?.value ?? 0);
    if (rawInput.includes('code_uri=')) {
      const u = new URL(rawInput);
      const parsed = parseIdentityCallbackParams(u.search, u.hash);
      if (parsed.codeUri) codeUri = parsed.codeUri;
      if (parsed.ipId !== null) ipId = parsed.ipId;
    }
    await pollIdentityCodeUriAndSeal(codeUri, ipId);
  } catch (err) {
    setStatus('account-status', err instanceof Error ? err.message : String(err), true);
  }
});

// W1: Deploy real finalized on-chain Concordium account from sealed identityObject (ZERO preview fallback!)
$('btn-deploy-account')?.addEventListener('click', async () => {
  const opEpoch = state.sessionEpoch;
  if (!state.unlockedPayload || !state.envelope) return;
  const confirmedId = getConfirmedIdentityForSession();
  if (!confirmedId) {
    return setStatus('account-status', 'Complete Identity Provider verification first so your confirmed identityObject is sealed.', true);
  }
  const net = state.envelope.publicMetadata.network;
  const ownerAddr = state.envelope.publicMetadata.ownerAccountAddress || ($('wallet-owner-address')?.value || '').trim();
  try {
    setStatus('account-status', 'Preparing zero-PII Concordium credential deployment transaction…');
    await ensureIdentityProvidersLoaded(net);
    const provider = state.providers.find((p) => Number(p.ipInfo?.ipIdentity) === Number(confirmedId.ipIdentity));
    if (!provider || !state.globalContext) {
      throw new Error(`Could not find Identity Provider #${confirmedId.ipIdentity} metadata on ${net}.`);
    }
    const derived = deriveHdSigningMaterial(sdk, {
      mnemonic: state.unlockedPayload.mnemonic,
      network: net,
      ipIdentity: confirmedId.ipIdentity,
      identityIndex: confirmedId.identityIndex ?? 0,
      credNumber: 0,
    });
    const expiry = sdk.TransactionExpiry.futureMinutes(30);
    const payload = sdk.createCredentialPayloadNoSeed(
      {
        ipInfo: provider.ipInfo,
        arsInfos: provider.arsInfos,
        globalContext: state.globalContext,
        idObject: confirmedId.identityObject,
        revealedAttributes: [],
        credNumber: 0,
        idCredSec: derived.hdWallet.getIdCredSec(confirmedId.ipIdentity, confirmedId.identityIndex ?? 0).toString('hex'),
        prfKey: derived.hdWallet.getPrfKey(confirmedId.ipIdentity, confirmedId.identityIndex ?? 0).toString('hex'),
        sigRetrievelRandomness: derived.hdWallet
          .getSignatureBlindingRandomness(confirmedId.ipIdentity, confirmedId.identityIndex ?? 0)
          .toString('hex'),
        credentialPublicKeys: {
          threshold: 1,
          keys: { 0: { schemeId: 'Ed25519', verifyKey: derived.publicKeyHex } },
        },
        attributeRandomness: {},
      },
      expiry,
    );
    const details = { unsignedCdi: payload.unsignedCdi, expiry };
    const signature = await sdk.signCredentialTransaction(details, derived.signingKeyHex);
    const derivedAddress = sdk.getAccountAddress(payload.unsignedCdi.credId).address;
    if (ownerAddr) assertDedicatedDistinctFromOwner(sdk, ownerAddr, derivedAddress);

    setStatus('account-status', `Submitting credential deployment for ${derivedAddress.slice(0, 12)}… to Concordium ${net}…`);
    const rawPayloadBytes = sdk.serializeCredentialDeploymentPayload([signature], details);
    const submitRes = await fetch(`${state.lobbyOrigin}/api/v1/spend-control/concordium/submit-credential`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        network: net,
        rawPayloadHex: bytesToHex(rawPayloadBytes),
        expiryUnixSec: Number(expiry.expiryEpochSeconds),
      }),
    });
    const submitJson = await submitRes.json().catch(() => ({}));
    if (!submitRes.ok || !submitJson?.ok || !submitJson?.txHash) {
      throw new Error(submitJson?.error || `Credential deployment submission failed (HTTP ${submitRes.status}).`);
    }

    setStatus('account-status', `Submitted tx ${submitJson.txHash.slice(0, 12)}… — waiting for finalized on-chain confirmation…`);
    await pollSubmissionFinality(net, submitJson.txHash, 120_000);

    // Confirm finalized account record exists before marking confirmed!
    const balRes = await fetch(`${getProxyBase(net)}/v1/accBalance/${encodeURIComponent(derivedAddress)}`);
    if (!balRes.ok) throw new Error('Account finalized tx succeeded, but /v1/accBalance did not confirm the account yet.');
    const balJson = await balRes.json();
    if (!balJson?.finalizedBalance) throw new Error('Account missing finalizedBalance after credential deployment.');

    if (opEpoch !== state.sessionEpoch || !state.unlockedPayload || !state.envelope) return;
    state.unlockedPayload.signingKeyHex = derived.signingKeyHex;
    const priorRev = vaultRevisionKey(state.envelope);
    const updated = await sealIsolatedVaultEnvelope({
      plaintextPayload: state.unlockedPayload,
      passphrase: state.passphraseInRam,
      publicMetadata: {
        ...state.envelope.publicMetadata,
        ownerAccountAddress: ownerAddr,
        dedicatedAccountAddress: derivedAddress,
        dedicatedPublicKeyHex: derived.publicKeyHex,
        accountStatus: 'confirmed',
        recoveryMode: 'mnemonic_and_encrypted_backup',
      },
    });
    if (opEpoch !== state.sessionEpoch) return;
    const cas = await idbCompareAndPutVault({
      expectedPriorRevision: priorRev,
      newEnvelope: updated,
      checkStillValid: () => opEpoch === state.sessionEpoch && Boolean(state.unlockedPayload),
    });
    if (!cas.committed) {
      if (cas.reason === 'CONFLICT') {
        state.envelope = cas.currentStored;
        lockWalletSession('Vault updated in another tab');
        setStatus('setup-status', 'Another tab updated the saved local vault while deploying. Unlock the latest saved vault or restore your backup.', true);
      }
      return;
    }
    state.envelope = cas.currentStored;
    if (opEpoch !== state.sessionEpoch || !state.unlockedPayload) {
      state.unlockedPayload = null;
      state.unlockedVaultRevision = '';
      state.passphraseInRam = '';
      revokeSessionGrants();
      renderStateUi();
      return;
    }
    state.unlockedVaultRevision = vaultRevisionKey(state.envelope);
    setStatus('account-status', `✓ Finalized on-chain dedicated account ${derivedAddress} confirmed! You can now prove control to /launch/.`);
    renderStateUi();
  } catch (err) {
    setStatus('account-status', err instanceof Error ? err.message : String(err), true);
  }
});

// Parse Concordium Browser/Desktop Wallet .export JSON (or simple { address, signingKey } JSON) locally in-browser.
// Rejects multi-account or multi-key exports fail-closed and validates a complete (address, 64-hex signing key) pair.
function extractConcordiumExportJson(rawText) {
  const parsed = JSON.parse(rawText);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Export file must be a single JSON object.');
  }
  if (Array.isArray(parsed.accounts) && parsed.accounts.length > 1) {
    throw new Error('AMBIGUOUS_EXPORT: File contains multiple accounts. Export a single 1/1 dedicated account.');
  }
  const root = parsed?.value && typeof parsed.value === 'object' && !Array.isArray(parsed.value) ? parsed.value : parsed;
  if (Array.isArray(root?.accounts) && root.accounts.length > 1) {
    throw new Error('AMBIGUOUS_EXPORT: File contains multiple accounts. Export a single 1/1 dedicated account.');
  }
  const address = String(root?.address || root?.accountAddress || '').trim();
  const collectedKeys = [];
  const directKey = String(root?.signingKey || root?.signKey || root?.signingKeyHex || '').trim();
  if (directKey) collectedKeys.push(directKey);
  if (root?.accountKeys?.keys && typeof root.accountKeys.keys === 'object') {
    const credKeys = Object.values(root.accountKeys.keys);
    if (credKeys.length > 1) {
      throw new Error('AMBIGUOUS_EXPORT: Account export has multiple credentials. Dedicated payers require a single 1/1 credential.');
    }
    for (const ck of credKeys) {
      const inner = ck?.keys && typeof ck.keys === 'object' ? Object.values(ck.keys) : [];
      if (inner.length > 1) {
        throw new Error('AMBIGUOUS_EXPORT: Account export has multiple signing keys. Dedicated payers require a single 1/1 key.');
      }
      for (const kp of inner) {
        if (kp?.signKey) collectedKeys.push(String(kp.signKey).trim());
      }
    }
  }
  const normalizedKeys = Array.from(new Set(collectedKeys.map((k) => k.toLowerCase().replace(/^0x/, '')).filter(Boolean)));
  if (normalizedKeys.length > 1) {
    throw new Error('AMBIGUOUS_EXPORT: Export file contains multiple distinct signing keys.');
  }
  const signKey = normalizedKeys[0] || '';
  if (!address || !/^[0-9a-f]{64}$/.test(signKey)) {
    throw new Error('Export file must contain both a valid Concordium address and a single 64-hex Ed25519 signing key.');
  }
  try {
    sdk.AccountAddress.fromBase58(address);
  } catch {
    throw new Error('Export file contains an invalid Concordium Base58 account address.');
  }
  return { address, signKey };
}

function wireConcordiumExportPicker(fileInputId, addrInputId, keyInputId, statusTargetId) {
  $(fileInputId)?.addEventListener('change', async (e) => {
    const opEpoch = state.sessionEpoch;
    const readSeq = (state.pickerReadSeq.get(fileInputId) || 0) + 1;
    state.pickerReadSeq.set(fileInputId, readSeq);
    // Always clear stale values immediately on file change before reading/validating the new file!
    if ($(addrInputId)) $(addrInputId).value = '';
    if ($(keyInputId)) $(keyInputId).value = '';
    const file = e.target?.files?.[0] || null;
    if (!file) return;
    const isCurrentRead = () =>
      opEpoch === state.sessionEpoch &&
      state.pickerReadSeq.get(fileInputId) === readSeq &&
      $(fileInputId)?.files?.[0] === file;
    try {
      const text = await file.text();
      if (!isCurrentRead()) return;
      const { address, signKey } = extractConcordiumExportJson(text);
      if (!isCurrentRead()) return;
      // Populate BOTH fields together ONLY after the complete pair validates cleanly.
      if ($(addrInputId)) $(addrInputId).value = address;
      if ($(keyInputId)) $(keyInputId).value = signKey;
      setStatus(statusTargetId, `✓ Parsed Concordium export for ${address.slice(0, 10)}…${address.slice(-6)} locally. Click Verify & Seal below.`);
    } catch (err) {
      if (!isCurrentRead()) return;
      if ($(addrInputId)) $(addrInputId).value = '';
      if ($(keyInputId)) $(keyInputId).value = '';
      if (e.target && 'value' in e.target) e.target.value = '';
      setStatus(statusTargetId, `Could not load .export JSON: ${err instanceof Error ? err.message : String(err)}`, true);
    }
  });
}

wireConcordiumExportPicker('quick-import-export-file', 'quick-import-addr', 'quick-import-key', 'setup-status');
wireConcordiumExportPicker('import-concordium-export-file', 'import-dedicated-addr', 'import-dedicated-key', 'account-status');

$('btn-open-quick-import')?.addEventListener('click', () => {
  const p = $('quick-import-panel');
  if (p) {
    p.hidden = false;
    p.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
  }
  $('quick-import-export-file')?.focus?.();
});

$('btn-toggle-setup-panel')?.addEventListener('click', () => {
  const secSetup = $('section-setup');
  if (secSetup) secSetup.hidden = !secSetup.hidden;
});

// Direct 1-step existing Concordium account seal (zero throwaway 24-word vault needed; stages safely until backup verified!)
$('btn-quick-import-seal')?.addEventListener('click', async () => {
  const opEpoch = state.sessionEpoch;
  const pass1 = $('wallet-passphrase')?.value || '';
  const pass2 = $('wallet-passphrase-confirm')?.value || '';
  const net = $('wallet-network')?.value || 'ccd:mainnet';
  const ownerAddr = ($('wallet-owner-address')?.value || '').trim();
  const addr = ($('quick-import-addr')?.value || '').trim();
  const keyHex = ($('quick-import-key')?.value || '').trim().toLowerCase().replace(/^0x/, '');
  if (pass1.length < 12) return setStatus('setup-status', 'Enter a vault unlock passphrase (at least 12 characters) above first.', true);
  if (pass1 !== pass2) return setStatus('setup-status', 'Passphrases do not match.', true);
  if (!ownerAddr) return setStatus('setup-status', 'Verified owner Concordium address is required before binding a dedicated payer.', true);
  if (!/^[0-9a-f]{64}$/.test(keyHex)) return setStatus('setup-status', 'Dedicated signing key must be 64 hex chars (or load a Concordium .export JSON file above).', true);
  try {
    sdk.AccountAddress.fromBase58(ownerAddr);
    sdk.AccountAddress.fromBase58(addr);
    assertDedicatedDistinctFromOwner(sdk, ownerAddr, addr);

    setStatus('setup-status', 'Deriving public key and verifying against finalized on-chain 1/1 credentials…');
    const derivedPubHex = bytesToHex(await sdk.getEd25519PublicKeyAsync(hexToBytes(keyHex)));
    if (opEpoch !== state.sessionEpoch) return;
    const challengeNonce = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
    const proof = await buildProofOfControlSignature(sdk, {
      signingKeyHex: keyHex,
      network: net,
      dedicatedAddress: addr,
      challengeNonce,
    });
    if (opEpoch !== state.sessionEpoch) return;
    const verifyRes = await fetch(`${state.lobbyOrigin}/api/v1/spend-control/dedicated-payer/verify-proof`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        network: net,
        ownerAccountAddress: ownerAddr,
        dedicatedAccountAddress: addr,
        challengeNonce,
        publicKeyHex: derivedPubHex,
        signature: proof.signature,
      }),
    });
    const verifyJson = await verifyRes.json().catch(() => ({}));
    if (opEpoch !== state.sessionEpoch) return;
    if (!verifyRes.ok || !verifyJson?.ok || !verifyJson?.verified) {
      throw new Error(verifyJson?.error || `On-chain credential verification failed (HTTP ${verifyRes.status}).`);
    }
    const patched = prepareImportedDedicatedKeyVaultPatch({
      unlockedPayload: { network: net, identityObjects: {} },
      publicMetadata: { network: net, ownerAccountAddress: ownerAddr },
      ownerAccountAddress: ownerAddr,
      dedicatedAccountAddress: addr,
      importedKeyHex: keyHex,
      derivedPublicKeyHex: derivedPubHex,
    });
    const env = await sealIsolatedVaultEnvelope({
      plaintextPayload: patched.plaintextPayload,
      passphrase: pass1,
      publicMetadata: patched.publicMetadata,
    });
    if (opEpoch !== state.sessionEpoch) return;
    const latestStored = await idbGet(VAULT_KEY);
    if (opEpoch !== state.sessionEpoch) return;
    state.envelope = latestStored;
    invalidatePendingCandidates();
    // Stage candidate non-destructively! NEVER overwrite primary IndexedDB vault before backup verification & explicit confirmation!
    state.stagedCandidate = {
      candidateId: ++state.nextCandidateId,
      cancelled: false,
      envelope: env,
      unlockedPayload: patched.plaintextPayload,
      passphraseInRam: pass1,
      mode: 'quick_import',
      replacingExisting: Boolean(latestStored),
      expectedPriorRevision: vaultRevisionKey(latestStored),
    };
    state.sessionExpiresAtSec = Math.floor(Date.now() / 1000) + 3600;
    clearSensitiveUiState();
    setStatus(
      'backup-status',
      latestStored
        ? `✓ Verified finalized ${net} 1/1 key for ${addr.slice(0, 12)}… (existing saved vault untouched). Download & verify the new backup and confirm replacement below.`
        : `✓ Verified finalized ${net} 1/1 key for ${addr.slice(0, 12)}…! Complete the 3-step encrypted backup verification below.`,
    );
    renderStateUi();
  } catch (err) {
    setStatus('setup-status', err instanceof Error ? err.message : String(err), true);
  }
});

// Enhance numeric inputs on wallet-signer with dark-background cyan-arrow steppers
document.querySelectorAll('input[type="number"]').forEach((input) => {
  if (input.closest('.aos-num-wrap')) return;
  const wrap = document.createElement('span');
  wrap.className = 'aos-num-wrap';
  input.parentNode?.insertBefore(wrap, input);
  wrap.appendChild(input);
  const steppers = document.createElement('span');
  steppers.className = 'aos-num-steppers';
  const bump = (dir) => {
    if (input.disabled || input.readOnly) return;
    const cur = Number.isFinite(Number(input.value)) && input.value !== '' ? Number(input.value) : 0;
    const next = Math.max(0, Math.round((cur + dir) * 1_000_000) / 1_000_000);
    input.value = String(next);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  };
  for (const [label, symbol, dir] of [['Increase value', '▲', 1], ['Decrease value', '▼', -1]]) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'aos-num-step-btn';
    btn.setAttribute('aria-label', label);
    btn.tabIndex = -1;
    btn.textContent = symbol;
    btn.addEventListener('click', () => bump(dir));
    steppers.appendChild(btn);
  }
  wrap.appendChild(steppers);
});

// W2 & W5: On-chain 1/1 key verification on import + clear unrelated mnemonic + require fresh post-import encrypted backup!
$('btn-bind-imported-account')?.addEventListener('click', async () => {
  const opEpoch = state.sessionEpoch;
  if (!state.unlockedPayload || !state.envelope) return;
  const addr = ($('import-dedicated-addr')?.value || '').trim();
  const keyHex = ($('import-dedicated-key')?.value || '').trim().toLowerCase().replace(/^0x/, '');
  const ownerAddr = state.envelope.publicMetadata.ownerAccountAddress || ($('wallet-owner-address')?.value || '').trim();
  const net = state.envelope.publicMetadata.network;
  if (!/^[0-9a-f]{64}$/.test(keyHex)) return setStatus('account-status', 'Dedicated signing key must be 64 hex chars.', true);
  if (!ownerAddr) return setStatus('account-status', 'Verified owner Concordium address is required before binding a dedicated payer.', true);
  try {
    sdk.AccountAddress.fromBase58(addr);
    assertDedicatedDistinctFromOwner(sdk, ownerAddr, addr);

    setStatus('account-status', 'Deriving public key and verifying against finalized on-chain 1/1 credentials…');
    const derivedPubHex = bytesToHex(await sdk.getEd25519PublicKeyAsync(hexToBytes(keyHex)));
    const challengeNonce = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
    const proof = await buildProofOfControlSignature(sdk, {
      signingKeyHex: keyHex,
      network: net,
      dedicatedAddress: addr,
      challengeNonce,
    });

    // W2: Verify key & signature against finalized on-chain credentials & 1/1 thresholds!
    const verifyRes = await fetch(`${state.lobbyOrigin}/api/v1/spend-control/dedicated-payer/verify-proof`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        network: net,
        ownerAccountAddress: ownerAddr,
        dedicatedAccountAddress: addr,
        challengeNonce,
        publicKeyHex: derivedPubHex,
        signature: proof.signature,
      }),
    });
    const verifyJson = await verifyRes.json().catch(() => ({}));
    if (opEpoch !== state.sessionEpoch || !state.unlockedPayload || !state.envelope) return;
    if (!verifyRes.ok || !verifyJson?.ok || !verifyJson?.verified) {
      throw new Error(verifyJson?.error || `On-chain credential verification failed (HTTP ${verifyRes.status}).`);
    }

    // W5: Clear unrelated mnemonic, set encrypted_backup_only, reset backupVerified = false, and stage non-destructively!
    const patched = prepareImportedDedicatedKeyVaultPatch({
      unlockedPayload: state.unlockedPayload,
      publicMetadata: state.envelope.publicMetadata,
      ownerAccountAddress: ownerAddr,
      dedicatedAccountAddress: addr,
      importedKeyHex: keyHex,
      derivedPublicKeyHex: derivedPubHex,
    });
    const updated = await sealIsolatedVaultEnvelope({
      plaintextPayload: patched.plaintextPayload,
      passphrase: state.passphraseInRam,
      publicMetadata: patched.publicMetadata,
    });
    if (opEpoch !== state.sessionEpoch) return;
    const latestStored = await idbGet(VAULT_KEY);
    if (opEpoch !== state.sessionEpoch) return;
    const priorRev = vaultRevisionKey(latestStored);
    const currentConfirmed = Boolean(latestStored?.publicMetadata?.dedicatedAccountAddress);
    state.envelope = latestStored;
    invalidatePendingCandidates();
    state.stagedCandidate = {
      candidateId: ++state.nextCandidateId,
      cancelled: false,
      envelope: updated,
      unlockedPayload: patched.plaintextPayload,
      passphraseInRam: state.passphraseInRam,
      mode: 'bind_imported',
      replacingExisting: currentConfirmed,
      expectedPriorRevision: priorRev,
    };
    clearSensitiveUiState();
    setStatus(
      'backup-status',
      `✓ Verified finalized ${net} 1/1 key for ${addr.slice(0, 12)}…! Download & confirm your fresh post-import encrypted backup before funding or signing.`,
    );
    renderStateUi();
  } catch (err) {
    setStatus('account-status', err instanceof Error ? err.message : String(err), true);
  }
});

let proofAckTimer = null;
$('btn-send-proof-to-launcher')?.addEventListener('click', async () => {
  if (!state.unlockedPayload || !state.envelope?.publicMetadata?.dedicatedAccountAddress) return;
  if (!window.opener || !state.launcherOrigin) {
    setStatus(
      'active-status',
      '✗ No active Agent OS /launch/ window detected (wallet was opened directly or opener connection was lost). Open /launch/ and click "Connect / Reconnect My Agent Wallet" to pair.',
      true,
    );
    return;
  }
  try {
    const meta = state.envelope.publicMetadata;
    const nonce = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
    const proof = await buildProofOfControlSignature(sdk, {
      signingKeyHex: state.unlockedPayload.signingKeyHex,
      network: meta.network,
      dedicatedAddress: meta.dedicatedAccountAddress,
      challengeNonce: nonce,
    });
    const delivered = notifyLauncher('DEDICATED_PAYER_PROVEN', {
      network: meta.network,
      dedicatedAccountAddress: meta.dedicatedAccountAddress,
      dedicatedPublicKeyHex: meta.dedicatedPublicKeyHex,
      backupVerified: meta.backupVerified,
      accountStatus: meta.accountStatus,
      recoveryMode: meta.recoveryMode,
      challengeNonce: nonce,
      proofMessage: proof.message,
      proofSignature: proof.signature,
    });
    if (!delivered) {
      setStatus('active-status', '✗ Could not reach /launch/ opener window. Click "Connect / Reconnect My Agent Wallet" from /launch/.', true);
      return;
    }
    setStatus('active-status', 'Waiting for /launch/ to complete on-chain 1/1 verification and acknowledge pairing…');
    if (proofAckTimer) clearTimeout(proofAckTimer);
    proofAckTimer = setTimeout(() => {
      setStatus(
        'active-status',
        '✗ Timed out waiting for /launch/ verification acknowledgement. Reopen this wallet via "Connect / Reconnect My Agent Wallet" on /launch/.',
        true,
      );
    }, 20_000);
  } catch (err) {
    setStatus('active-status', err instanceof Error ? err.message : String(err), true);
  }
});

$('btn-lock-vault')?.addEventListener('click', () => {
  lockWalletSession('Locked by owner');
});

// W4: Quote live fee, reconcile any outstanding return FIRST, broadcast once strictly to pinned owner destination, wait for finality & refresh balance!
$('btn-return-funds')?.addEventListener('click', async () => {
  if (!state.unlockedPayload || !state.envelope?.publicMetadata?.dedicatedAccountAddress) return;
  const meta = state.envelope.publicMetadata;
  const amtRaw = ($('return-funds-amount')?.value || '').trim();
  if (!meta.ownerAccountAddress) return setStatus('active-status', 'Verified pinned owner account address is required.', true);
  try {
    // Reconcile any prior Return of Funds BEFORE allowing a new return (prevents duplicate sends on lost response / reload)!
    if (state.pendingReturnRecord?.txHash) {
      setStatus('active-status', `Reconciling previous Return of Funds tx ${state.pendingReturnRecord.txHash.slice(0, 12)}… before starting a new return…`);
      const prevRes = await fetch(
        `${state.lobbyOrigin}/api/v1/spend-control/concordium/tx-status?network=${encodeURIComponent(state.pendingReturnRecord.network || meta.network)}&txHash=${encodeURIComponent(state.pendingReturnRecord.txHash)}`,
      ).catch(() => null);
      const prevJson = prevRes ? await prevRes.json().catch(() => ({})) : {};
      if (prevJson?.status === 'finalized') {
        await idbPut(PENDING_RETURN_KEY, null);
        state.pendingReturnRecord = null;
        await refreshDedicatedBalance();
        setStatus('active-status', `✓ Previous Return of Funds finalized on-chain (actual fee ${formatMicroCcd(prevJson.actualFeeAtomic || '0')} CCD). Balance refreshed.`);
        return;
      }
      if (prevJson?.status === 'rejected') {
        const rejHash = state.pendingReturnRecord.txHash;
        await idbPut(PENDING_RETURN_KEY, null);
        state.pendingReturnRecord = null;
        await refreshDedicatedBalance();
        setStatus('active-status', `Previous Return of Funds tx ${rejHash.slice(0, 12)}… was rejected on-chain (fee ${formatMicroCcd(prevJson.actualFeeAtomic || '0')} CCD). Balance refreshed — you may now retry.`, true);
        return;
      }
      const prevExp = Number(state.pendingReturnRecord.expiryUnixSec || 0);
      const isExpiredAbsent = prevExp > 0 && Math.floor(Date.now() / 1000) > prevExp + 60 && String(prevJson?.chainStatus || '').toLowerCase() === 'absent';
      if (isExpiredAbsent) {
        await idbPut(PENDING_RETURN_KEY, null);
        state.pendingReturnRecord = null;
      } else {
        throw new Error(`Previous Return of Funds tx ${state.pendingReturnRecord.txHash.slice(0, 12)}… is still pending finality on-chain. Wait for finality before initiating another transfer.`);
      }
    }
    sdk.AccountAddress.fromBase58(meta.ownerAccountAddress);
    assertDedicatedDistinctFromOwner(sdk, meta.ownerAccountAddress, meta.dedicatedAccountAddress);
    const micro = ccdDecimalToMicro(amtRaw);

    setStatus('active-status', 'Quoting live Concordium simple-transfer fee & reading spendable balance…');
    const stRes = await fetch(
      `${state.lobbyOrigin}/api/v1/spend-control/concordium/account-state?network=${encodeURIComponent(meta.network)}&address=${encodeURIComponent(meta.dedicatedAccountAddress)}`,
    );
    const stJson = await stRes.json().catch(() => ({}));
    if (!stRes.ok || !stJson?.ok) {
      throw new Error(stJson?.error || `Could not read live Concordium account state (HTTP ${stRes.status}).`);
    }
    const spendable = BigInt(stJson.spendableAtDisposalAtomic);
    const feeMicro = BigInt(stJson.simpleTransferFeeAtomic);
    if (micro + feeMicro > spendable) {
      throw new Error(
        `Insufficient spendable balance: returning ${formatMicroCcd(micro)} CCD + live fee ${formatMicroCcd(feeMicro)} CCD exceeds spendable ${formatMicroCcd(spendable)} CCD.`,
      );
    }
    const netRemaining = spendable - micro - feeMicro;
    const confirmed = window.confirm(
      `Confirm Owner Return of Funds on ${meta.network}:\n\n` +
        `• Pinned Owner Destination: ${meta.ownerAccountAddress}\n` +
        `• Return Amount: ${formatMicroCcd(micro)} CCD\n` +
        `• Live Network Fee: ${formatMicroCcd(feeMicro)} CCD\n` +
        `• Remaining Dedicated Balance: ${formatMicroCcd(netRemaining)} CCD\n\n` +
        `Proceed to sign and broadcast once?`,
    );
    if (!confirmed) {
      setStatus('active-status', 'Return of Funds cancelled before signing.');
      return;
    }

    const signed = await signOwnerReturnOfFundsInWallet(sdk, {
      unlockedSession: { ...meta, unlocked: true },
      signingKeyHex: state.unlockedPayload.signingKeyHex,
      amountMicroCcd: micro.toString(),
      nonce: BigInt(stJson.nextNonce),
    });

    // W4: Persist durable Return-of-Funds record BEFORE broadcast so reload reconciles finality without duplicate sends!
    const pendingReturn = {
      txHash: signed.txHash,
      nonce: signed.nonce,
      expiryUnixSec: signed.expiryUnixSec,
      network: meta.network,
      destination: meta.ownerAccountAddress,
      amountMicroCcd: signed.amountMicroCcd,
      createdAt: new Date().toISOString(),
    };
    await idbPut(PENDING_RETURN_KEY, pendingReturn);
    state.pendingReturnRecord = pendingReturn;

    setStatus(
      'active-status',
      `Broadcasting Return-of-Funds (${formatMicroCcd(micro)} CCD + ~${formatMicroCcd(feeMicro)} CCD fee → ${meta.ownerAccountAddress.slice(0, 12)}…, tx ${signed.txHash.slice(0, 12)}…)…`,
    );
    const bRes = await fetch(`${state.lobbyOrigin}/api/v1/spend-control/concordium/broadcast`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        network: meta.network,
        sender: meta.dedicatedAccountAddress,
        destination: meta.ownerAccountAddress,
        amountMicroCcd: signed.amountMicroCcd,
        nonce: signed.nonce,
        expiryUnixSec: signed.expiryUnixSec,
        expectedTxHash: signed.txHash,
        signature: signed.signature,
      }),
    });
    const bJson = await bRes.json().catch(() => ({}));
    if (!bRes.ok || !bJson?.ok) {
      throw new Error(bJson?.error || `Return-of-Funds broadcast failed (HTTP ${bRes.status}).`);
    }

    setStatus('active-status', `Submitted tx ${bJson.txHash.slice(0, 12)}… — awaiting finalized on-chain confirmation…`);
    const finality = await pollSubmissionFinality(meta.network, bJson.txHash, 90_000);
    await idbPut(PENDING_RETURN_KEY, null);
    state.pendingReturnRecord = null;
    await refreshDedicatedBalance();
    setStatus(
      'active-status',
      `✓ Return of Funds FINALIZED on-chain! Returned ${formatMicroCcd(micro)} CCD to ${meta.ownerAccountAddress.slice(0, 12)}… · Tx ${bJson.txHash.slice(0, 14)}… · Actual fee ${formatMicroCcd(finality.actualFeeAtomic || '0')} CCD.`,
    );
    notifyLauncher('RETURN_OF_FUNDS_FINALIZED', {
      txHash: bJson.txHash,
      destination: signed.destination,
      amountMicroCcd: signed.amountMicroCcd,
      actualFeeAtomic: finality.actualFeeAtomic || '0',
      blockHash: finality.blockHash || null,
    });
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
  // Require the active opener window for privileged grant/signing requests when opened via /launch/!
  const isPrivilegedOp = msg.type === 'BIND_SESSION_GRANT' || msg.type === 'SIGN_AUTHORIZED_ORDER' || msg.type === 'PROVE_CONTROL';
  if (isPrivilegedOp && (!window.opener || event.source !== window.opener)) {
    return;
  }
  state.launcherOrigin = event.origin;
  const reply = (ok, payload) => {
    event.source?.postMessage(
      { channel: 'agent-os-wallet-signer/v1', replyTo: msg.requestId, ok, payload },
      event.origin,
    );
  };

  try {
    enforceSessionExpiryIfNeeded();
    if (msg.type === 'DEDICATED_PAYER_ACK') {
      if (proofAckTimer) {
        clearTimeout(proofAckTimer);
        proofAckTimer = null;
      }
      if (msg.payload?.ok) {
        setStatus(
          'active-status',
          `✓ Two-way pairing verified & acknowledged by ${event.origin}! Keep this tab open & unlocked while autonomous dedicated purchases run.`,
        );
      } else {
        setStatus(
          'active-status',
          `✗ Launcher verification failed: ${msg.payload?.error || 'Could not verify dedicated payer on-chain.'}`,
          true,
        );
      }
      return;
    }
    if (msg.type === 'GET_STATUS') {
      return reply(true, {
        unlocked: Boolean(state.unlockedPayload),
        publicMetadata: state.envelope?.publicMetadata ?? null,
        sessionExpiresAtSec: state.sessionExpiresAtSec,
      });
    }
    const assertLiveVaultRevisionMatches = async () => {
      const liveEnv = await idbGet(VAULT_KEY);
      const liveRev = vaultRevisionKey(liveEnv);
      const envRev = vaultRevisionKey(state.envelope);
      if (!state.unlockedVaultRevision || liveRev !== envRev || liveRev !== state.unlockedVaultRevision) {
        state.envelope = liveEnv;
        lockWalletSession('Saved local vault changed in another tab');
        setStatus('setup-status', 'Saved local vault was updated in another tab. Re-unlock the current vault to continue.', true);
        return false;
      }
      return true;
    };
    if (msg.type === 'BIND_SESSION_GRANT') {
      if (
        !state.unlockedPayload ||
        state.stagedCandidate ||
        !state.envelope?.publicMetadata?.backupVerified ||
        state.envelope?.publicMetadata?.accountStatus !== 'confirmed' ||
        !state.envelope?.publicMetadata?.dedicatedAccountAddress
      ) {
        return reply(false, {
          code: 'WALLET_OFFLINE',
          error: 'Wallet must be unlocked, backup-verified, and active before binding a session grant.',
        });
      }
      if (!(await assertLiveVaultRevisionMatches())) {
        return reply(false, {
          code: 'WALLET_OFFLINE',
          error: 'Saved local vault changed in another tab; stale session locked.',
        });
      }
      if (state.pairingChallenge && String(msg.payload?.pairingChallenge || '') !== state.pairingChallenge) {
        return reply(false, { code: 'PAIRING_CHALLENGE_MISMATCH', error: 'Session grant pairing challenge does not match this wallet window.' });
      }
      const policyDigest = String(msg.payload?.policyDigest || '').trim();
      const maxPerOrderMicroCcd = msg.payload?.maxPerOrderMicroCcd;
      const grantExpiresAtSec = Number(msg.payload?.grantExpiresAtSec || 0);
      const nowSec = Math.floor(Date.now() / 1000);
      if (
        !policyDigest ||
        (maxPerOrderMicroCcd !== 'unlimited' && !/^\d+$/.test(String(maxPerOrderMicroCcd ?? '')))
      ) {
        return reply(false, {
          code: 'INVALID_SESSION_GRANT',
          error: 'policyDigest and explicit owner-defined maxPerOrderMicroCcd ("unlimited" or integer microCCD) are required.',
        });
      }
      if (!Number.isFinite(grantExpiresAtSec) || grantExpiresAtSec <= nowSec) {
        return reply(false, { code: 'GRANT_EXPIRED', error: 'Explicit future grantExpiresAtSec is required (no fallback expiry).' });
      }
      state.boundPolicyDigest = policyDigest;
      state.maxPerOrderMicroCcd = maxPerOrderMicroCcd;
      state.grantExpiresAtSec = grantExpiresAtSec;
      return reply(true, {
        bound: true,
        policyDigest: state.boundPolicyDigest,
        maxPerOrderMicroCcd,
        grantExpiresAtSec: state.grantExpiresAtSec,
      });
    }
    if (msg.type === 'PROVE_CONTROL') {
      if (!state.unlockedPayload || !state.envelope?.publicMetadata?.dedicatedAccountAddress) {
        return reply(false, { code: 'WALLET_OFFLINE', error: 'Unlock dedicated wallet first.' });
      }
      if (!(await assertLiveVaultRevisionMatches())) {
        return reply(false, { code: 'WALLET_OFFLINE', error: 'Saved local vault changed in another tab; stale session locked.' });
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
        dedicatedPublicKeyHex: meta.dedicatedPublicKeyHex,
        backupVerified: meta.backupVerified,
        accountStatus: meta.accountStatus,
        recoveryMode: meta.recoveryMode,
        ...proof,
      });
    }
    if (msg.type === 'SIGN_AUTHORIZED_ORDER') {
      if (state.pairingChallenge && String(msg.payload?.pairingChallenge || '') !== state.pairingChallenge) {
        return reply(false, { code: 'PAIRING_CHALLENGE_MISMATCH', error: 'Order signing pairing challenge does not match this wallet window.' });
      }
      if (!state.unlockedPayload || !(await assertLiveVaultRevisionMatches())) {
        return reply(false, { code: 'WALLET_OFFLINE', error: 'Wallet session is locked or superseded by a newer vault revision.' });
      }
      const meta = state.envelope?.publicMetadata;
      const rec = await signScopedAuthorizedOrderInWallet(sdk, {
        unlockedSession: {
          ...(meta || {}),
          unlocked: Boolean(state.unlockedPayload),
          boundPolicyDigest: state.boundPolicyDigest,
          maxPerOrderMicroCcd: state.maxPerOrderMicroCcd,
          grantExpiresAtSec: state.grantExpiresAtSec,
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

let syncChannel = null;
try {
  if (typeof BroadcastChannel === 'function') {
    syncChannel = new BroadcastChannel('agent-os-wallet-vault-v1');
    syncChannel.onmessage = (ev) => {
      if (ev?.data?.tabId && ev.data.tabId === TAB_INSTANCE_ID) return;
      if (ev?.data?.type === 'ACTIVE_WALLET_SWITCHED') {
        revokeSessionGrants();
      }
      void idbGet(VAULT_KEY).then((latest) => {
        const prevRev = vaultRevisionKey(state.envelope);
        const liveRev = vaultRevisionKey(latest);
        if (prevRev === liveRev) return;
        // Always invalidate any in-flight unlock or pending operation on sibling vault commits,
        // even while this tab is still locked!
        state.activeUnlockOpId += 1;
        state.sessionEpoch += 1;
        state.envelope = latest;
        if (state.unlockedPayload) {
          // Lock any active tab whose unlocked vault revision was superseded by another tab!
          lockWalletSession('Saved local vault updated in another tab');
          setStatus('setup-status', 'Another tab updated the saved local vault. Re-enter your passphrase to unlock the latest vault.', true);
          return;
        }
        if (state.stagedCandidate) {
          // Invalidate prior replacement consent and require explicit re-review of the new saved vault!
          state.stagedCandidate.replacingExisting = Boolean(latest);
          state.stagedCandidate.expectedPriorRevision = liveRev;
          if ($('chk-confirm-vault-replace')) $('chk-confirm-vault-replace').checked = false;
          setStatus(
            'backup-status',
            `VAULT_CONFLICT: Another tab updated the saved vault (${describeVaultEnvelope(latest)}). Review the current saved vault and re-confirm replacement before proceeding.`,
            true,
          );
        }
        if (state.pendingRestoreCandidate) {
          state.pendingRestoreCandidate.replacingExisting = Boolean(latest);
          state.pendingRestoreCandidate.expectedPriorRevision = liveRev;
          state.pendingRestoreCandidate.requiresExplicitConfirm = true;
          if ($('restore-current-vault')) $('restore-current-vault').textContent = describeVaultEnvelope(latest);
          setStatus(
            'setup-status',
            `VAULT_CONFLICT: Another tab updated the saved vault (${describeVaultEnvelope(latest)}). Review and re-confirm replacement.`,
            true,
          );
        }
        renderStateUi();
      }).catch(() => {});
    };
  }
} catch {}

window.addEventListener('pagehide', () => {
  lockWalletSession('Wallet page exited');
  try { syncChannel?.close(); } catch {}
});

window.addEventListener('beforeunload', () => {
  lockWalletSession('Wallet window closed');
  try { syncChannel?.close(); } catch {}
});

setInterval(() => {
  enforceSessionExpiryIfNeeded();
}, 15_000);

// ============================================================================
// Phase 38 UI Controllers (Sprints 38.0.1, 38.0.2, 38.0.3)
// ============================================================================

function syncPhase38Chrome() {
  const activeEnv = getActiveEnvelope();
  const activePayload = getActivePayload();
  const meta = activeEnv?.publicMetadata || null;
  const hasSaved = Boolean(state.envelope);

  if ($('entry-first-visit')) $('entry-first-visit').hidden = hasSaved || Boolean(activePayload);
  if ($('entry-returning')) $('entry-returning').hidden = !hasSaved || Boolean(activePayload);
  if (hasSaved && !activePayload) {
    if ($('returning-wallet-label')) {
      $('returning-wallet-label').textContent = state.envelope?.publicMetadata?.walletLabel || 'Saved Agent Wallet';
    }
    if ($('returning-wallet-summary')) {
      $('returning-wallet-summary').textContent = describeVaultEnvelope(state.envelope);
    }
    if ($('returning-backup-badge')) {
      const verified = Boolean(state.envelope?.publicMetadata?.backupVerified);
      $('returning-backup-badge').textContent = verified ? 'Verified locally (exact file)' : 'Backup check needed';
    }
  }

  // Context sidebar (`Your agent`)
  if ($('rail-owner-status')) {
    const owner = meta?.ownerAccountAddress || ($('wallet-owner-address')?.value || '').trim();
    $('rail-owner-status').textContent = owner ? `${owner.slice(0, 8)}…${owner.slice(-6)}` : 'Not linked';
  }
  if ($('rail-wallet-status')) {
    $('rail-wallet-status').textContent = activePayload
      ? 'Unlocked (session active)'
      : hasSaved
        ? 'Locked (saved locally)'
        : 'No wallet yet';
  }
  if ($('rail-spend-status')) {
    $('rail-spend-status').textContent = state.boundPolicyDigest ? 'Scoped cap active' : '$0 · Off';
  }

  void refreshMultiWalletListUi();
}

let pendingSwitchTargetId = '';

async function refreshMultiWalletListUi() {
  const panel = $('multi-wallet-panel');
  const listEl = $('multi-wallet-list');
  const totalEl = $('multi-wallet-total');
  if (!panel || !listEl) return;
  try {
    const { wallets, total } = await walletRegistry.listWallets();
    if (totalEl) totalEl.textContent = String(total);
    panel.hidden = total === 0;
    listEl.textContent = '';
    for (const w of wallets) {
      const row = document.createElement('div');
      row.className = 'wallet-list-item';
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', w.isActive ? 'true' : 'false');
      if (w.isActive) row.setAttribute('aria-current', 'true');

      const info = document.createElement('div');
      const title = document.createElement('strong');
      title.textContent = w.label || 'Agent Wallet';
      const sub = document.createElement('div');
      sub.className = 'p38-muted';
      sub.style.fontSize = '13px';
      sub.textContent = describeVaultEnvelope(w.envelope);
      info.appendChild(title);
      info.appendChild(sub);

      const btns = document.createElement('div');
      btns.className = 'wallet-actions';
      if (w.isActive) {
        const badge = document.createElement('span');
        badge.className = 'p38-pill';
        badge.textContent = 'Active';
        btns.appendChild(badge);
      } else {
        const switchBtn = document.createElement('button');
        switchBtn.type = 'button';
        switchBtn.className = 'p38-btn-sec';
        switchBtn.textContent = 'Switch';
        switchBtn.addEventListener('click', async () => {
          const staged = await walletRegistry.stageSwitchWallet(w.walletId);
          pendingSwitchTargetId = w.walletId;
          if ($('switch-current-summary')) {
            $('switch-current-summary').textContent = staged.current
              ? `${staged.current.label} · ${describeVaultEnvelope(staged.current.envelope)}`
              : 'None';
          }
          if ($('switch-incoming-summary')) {
            $('switch-incoming-summary').textContent = `${staged.incoming.label} · ${describeVaultEnvelope(staged.incoming.envelope)}`;
          }
          if ($('staged-switch-dialog')) $('staged-switch-dialog').hidden = false;
        });
        btns.appendChild(switchBtn);
      }
      row.appendChild(info);
      row.appendChild(btns);
      listEl.appendChild(row);
    }
  } catch {
    // ignore in minimal mock DOMs
  }
}

function wirePasswordToggle(toggleBtnId, inputId) {
  const btn = $(toggleBtnId);
  const input = $(inputId);
  if (!btn || !input) return;
  btn.addEventListener('click', () => {
    const showing = input.type === 'text';
    input.type = showing ? 'password' : 'text';
    btn.setAttribute('aria-pressed', showing ? 'false' : 'true');
    btn.textContent = showing ? 'Show' : 'Hide';
  });
}

wirePasswordToggle('btn-toggle-unlock-pass', 'unlock-passphrase-input');
wirePasswordToggle('btn-toggle-verify-pass', 'one-file-verify-pass');
wirePasswordToggle('btn-toggle-create-pass', 'wallet-passphrase');

$('btn-entry-have-backup')?.addEventListener('click', () => {
  if ($('restore-panel')) $('restore-panel').hidden = false;
  $('restore-backup-file')?.focus?.();
});

$('btn-entry-unlock-saved')?.addEventListener('click', () => {
  if ($('unlock-single-panel')) $('unlock-single-panel').hidden = false;
  if ($('unlock-context-label')) {
    $('unlock-context-label').textContent = state.envelope?.publicMetadata?.walletLabel || 'Primary Agent Wallet';
  }
  if ($('unlock-context-network')) {
    $('unlock-context-network').textContent =
      state.envelope?.publicMetadata?.network === 'ccd:testnet' ? 'Concordium Testnet' : 'Concordium Mainnet';
  }
  if ($('unlock-context-addr')) {
    $('unlock-context-addr').textContent = describeVaultEnvelope(state.envelope);
  }
  if ($('unlock-single-error')) $('unlock-single-error').textContent = '';
  $('unlock-passphrase-input')?.focus?.();
});

$('btn-entry-restore-or-add')?.addEventListener('click', () => {
  if ($('section-setup')) $('section-setup').hidden = false;
  if ($('restore-panel')) $('restore-panel').hidden = false;
  $('restore-backup-file')?.focus?.();
});

$('btn-unlock-single-cancel')?.addEventListener('click', () => {
  if ($('unlock-single-panel')) $('unlock-single-panel').hidden = true;
  if ($('unlock-passphrase-input')) $('unlock-passphrase-input').value = '';
});

$('btn-unlock-single-submit')?.addEventListener('click', async () => {
  const submitBtn = $('btn-unlock-single-submit');
  const passInput = $('unlock-passphrase-input');
  const errEl = $('unlock-single-error');
  const pass = passInput?.value || '';
  if (!pass) {
    if (errEl) errEl.textContent = 'Enter your existing wallet passphrase to unlock.';
    passInput?.focus?.();
    return;
  }
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.setAttribute('aria-busy', 'true');
    submitBtn.textContent = 'Unlocking…';
  }
  try {
    if ($('wallet-passphrase')) $('wallet-passphrase').value = pass;
    $('btn-unlock-vault')?.click?.();
    await new Promise((r) => setTimeout(r, 50));
    if (state.unlockedPayload) {
      if ($('unlock-single-panel')) $('unlock-single-panel').hidden = true;
      if (passInput) passInput.value = '';
      if (errEl) errEl.textContent = '';
      syncPhase38Chrome();
    } else if ($('setup-status')?.textContent && errEl) {
      errEl.textContent = $('setup-status').textContent;
      passInput?.focus?.();
    }
  } finally {
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.removeAttribute('aria-busy');
      submitBtn.textContent = 'Unlock wallet';
    }
  }
});

$('btn-open-one-file-verify')?.addEventListener('click', () => {
  if ($('one-file-verify-panel')) $('one-file-verify-panel').hidden = false;
  $('one-file-verify-input')?.focus?.();
});
$('btn-unlock-single-verify')?.addEventListener('click', () => {
  if ($('one-file-verify-panel')) $('one-file-verify-panel').hidden = false;
  $('one-file-verify-input')?.focus?.();
});
$('btn-active-verify-backup')?.addEventListener('click', () => {
  if ($('one-file-verify-panel')) $('one-file-verify-panel').hidden = false;
  $('one-file-verify-input')?.focus?.();
});
$('btn-one-file-verify-close')?.addEventListener('click', () => {
  if ($('one-file-verify-panel')) $('one-file-verify-panel').hidden = true;
  if ($('one-file-verify-pass')) $('one-file-verify-pass').value = '';
});

$('btn-one-file-verify-run')?.addEventListener('click', async () => {
  const btn = $('btn-one-file-verify-run');
  const fileEl = $('one-file-verify-input');
  const passEl = $('one-file-verify-pass');
  const statusEl = $('one-file-verify-status');
  const file = fileEl?.files?.[0];
  const pass = passEl?.value || '';
  if (!file) {
    if (statusEl) statusEl.textContent = 'Select a .aos-vault.json backup file first.';
    return;
  }
  if (!pass) {
    if (statusEl) statusEl.textContent = 'Enter the backup passphrase to verify.';
    passEl?.focus?.();
    return;
  }
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Verifying…';
  }
  try {
    const rawText = await file.text();
    const res = await verifyBackupFileFullMatch({
      rawBackupText: rawText,
      passphrase: pass,
      activeEnvelope: state.envelope || null,
    });
    await walletRegistry.saveBackupVerification(res.verificationRecord);
    if (statusEl) {
      statusEl.className = 'wallet-status';
      statusEl.textContent = res.legacyUnverifiedFlag
        ? `✓ Verified locally (exact file SHA-256 ${res.fileSha256Hex.slice(0, 12)}…). Legacy backupVerified:false file confirmed intact without modifying your file.`
        : `✓ Verified locally (exact file SHA-256 ${res.fileSha256Hex.slice(0, 12)}…). Backup matches active wallet.`;
    }
    if (passEl) passEl.value = '';
    if ($('returning-backup-badge')) $('returning-backup-badge').textContent = 'Verified locally (exact file)';
  } catch (err) {
    if (statusEl) {
      statusEl.className = 'wallet-status is-err';
      statusEl.textContent = err instanceof Error ? err.message : String(err);
    }
    // Preserve selected file; return focus to passphrase input
    passEl?.focus?.();
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Verify backup file';
    }
  }
});

$('btn-confirm-switch-wallet')?.addEventListener('click', async () => {
  const btn = $('btn-confirm-switch-wallet');
  if (!pendingSwitchTargetId) return;
  if (btn) btn.disabled = true;
  try {
    const res = await walletRegistry.commitSwitchWallet(pendingSwitchTargetId, (committed) => {
      revokeSessionGrants();
      try {
        if (typeof BroadcastChannel === 'function') {
          const ch = new BroadcastChannel('agent-os-wallet-vault-v1');
          ch.postMessage(
            buildWalletSwitchedMessage({
              walletId: committed.activeWalletId,
              previousWalletId: committed.previousWalletId,
              tabId: TAB_INSTANCE_ID,
              revisionKey: committed.revisionKey,
            }),
          );
          ch.close();
        }
      } catch {}
    });
    state.envelope = res.wallet.envelope;
    lockWalletSession('Switched active wallet');
    if ($('staged-switch-dialog')) $('staged-switch-dialog').hidden = true;
    setStatus('multi-wallet-status', `✓ Switched active wallet to ${res.wallet.label}. Unlock with its passphrase to continue.`);
    pendingSwitchTargetId = '';
    syncPhase38Chrome();
  } catch (err) {
    setStatus('multi-wallet-status', err instanceof Error ? err.message : String(err), true);
  } finally {
    if (btn) btn.disabled = false;
  }
});

$('btn-cancel-switch-wallet')?.addEventListener('click', () => {
  walletRegistry.cancelStagedSwitch();
  pendingSwitchTargetId = '';
  if ($('staged-switch-dialog')) $('staged-switch-dialog').hidden = true;
  setStatus('multi-wallet-status', 'Cancelled wallet switch. Active wallet and session grants remain unchanged.');
});

$('btn-resume-launch-handoff')?.addEventListener('click', () => {
  const targetOrigin =
    state.launcherOrigin && isAllowedLauncherOrigin(state.launcherOrigin, state.allowedLauncherOrigins)
      ? state.launcherOrigin
      : 'https://agent-os-protocol.com';
  window.location.assign(`${targetOrigin}/launch/`);
});

$('btn-dismiss-resume')?.addEventListener('click', () => {
  try { globalThis.sessionStorage?.removeItem(RESUME_SESSION_KEY); } catch {}
  if ($('handoff-recovery-panel')) $('handoff-recovery-panel').hidden = true;
});

void boot().then(() => syncPhase38Chrome());
