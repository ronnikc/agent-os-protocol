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
  computeWalletRevisionKey,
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
  resolveWalletBackupVerificationBadge,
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
  activeWalletId: null,
  activeWalletRecord: null,
  wallets: [],
  backupVerifications: [],
  registryRevision: 0,
  addSeparateMode: false,
  activeRestoreMethod: 'auto',
  restoreSelectionSeq: 0,
  verifyTargetWalletId: '',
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

let orderQuery = null;
function revokeSessionGrants() {
  orderQuery = null;
  if ($('wallet-order-summary')) $('wallet-order-summary').textContent = '';
  state.boundPolicyDigest = '';
  state.maxPerOrderMicroCcd = undefined;
  state.grantExpiresAtSec = 0;
}

function vaultRevisionKey(env) {
  return computeWalletRevisionKey(env);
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

function notifySiblingTabsVaultCommitted(revisionKey = '', extra = {}) {
  try {
    if (typeof BroadcastChannel === 'function') {
      const ch = new BroadcastChannel('agent-os-wallet-vault-v1');
      ch.postMessage({
        type: extra.type || 'PRIMARY_VAULT_UPDATED',
        tabId: TAB_INSTANCE_ID,
        revisionKey,
        walletId: extra.walletId ?? state.activeWalletId ?? '',
        previousWalletId: extra.previousWalletId ?? '',
        registryRevision: extra.registryRevision ?? state.registryRevision ?? 0,
        at: Date.now(),
      });
      ch.close();
    }
  } catch {}
}

function clearSensitiveUiState() {
  invalidateAllPickerReads();
  const valueIds = [
    'wallet-passphrase',
    'wallet-passphrase-confirm',
    'restore-file-passphrase',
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
    if (el && Array.isArray(el.files)) el.files = [];
  }
  if ($('restore-file-context')) $('restore-file-context').hidden = true;
  if ($('restore-file-error')) $('restore-file-error').textContent = '';
  if ($('restore-words-error')) $('restore-words-error').textContent = '';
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
  syncPhase38Chrome();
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

function readAllFromObjectStore(store, onDone, onError) {
  if (typeof store.getAll === 'function') {
    const req = store.getAll();
    req.onsuccess = () => onDone(Array.isArray(req.result) ? req.result.filter(Boolean) : []);
    req.onerror = () => onError(req.error);
    return;
  }
  onDone([]);
}

async function idbReadMultiStoreSnapshot(requestedStores) {
  const db = await openIdb();
  const uniqueStores = Array.from(new Set(['meta', ...requestedStores]));
  return new Promise((resolve, reject) => {
    const tx = db.transaction(uniqueStores, 'readonly');
    const snap = {
      activeWalletId: null,
      registryRevision: 0,
      v1Migrated: false,
      legacyPrimary: null,
      wallets: [],
      verifications: [],
    };
    let pending = 3;
    if (uniqueStores.includes(STORE_NAME)) pending += 1;
    if (uniqueStores.includes(WALLETS_STORE)) pending += 1;
    if (uniqueStores.includes(BACKUP_VERIFY_STORE)) pending += 1;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err || new Error('IndexedDB read snapshot failed'));
    };
    const doneOne = () => {
      pending -= 1;
      if (pending === 0 && !settled) {
        settled = true;
        resolve(snap);
      }
    };
    const metaStore = tx.objectStore(META_STORE);
    const rActive = metaStore.get('activeWalletId');
    rActive.onsuccess = () => { snap.activeWalletId = rActive.result ?? null; doneOne(); };
    rActive.onerror = () => fail(rActive.error);

    const rRev = metaStore.get('registryRevision');
    rRev.onsuccess = () => { snap.registryRevision = Number(rRev.result || 0); doneOne(); };
    rRev.onerror = () => fail(rRev.error);

    const rMig = metaStore.get('v1Migrated');
    rMig.onsuccess = () => { snap.v1Migrated = Boolean(rMig.result); doneOne(); };
    rMig.onerror = () => fail(rMig.error);

    if (uniqueStores.includes(STORE_NAME)) {
      const rLegacy = tx.objectStore(STORE_NAME).get(VAULT_KEY);
      rLegacy.onsuccess = () => { snap.legacyPrimary = rLegacy.result ?? null; doneOne(); };
      rLegacy.onerror = () => fail(rLegacy.error);
    }
    if (uniqueStores.includes(WALLETS_STORE)) {
      readAllFromObjectStore(
        tx.objectStore(WALLETS_STORE),
        (arr) => { snap.wallets = arr; doneOne(); },
        fail,
      );
    }
    if (uniqueStores.includes(BACKUP_VERIFY_STORE)) {
      readAllFromObjectStore(
        tx.objectStore(BACKUP_VERIFY_STORE),
        (arr) => { snap.verifications = arr; doneOne(); },
        fail,
      );
    }
    tx.onerror = () => fail(tx.error);
    tx.onabort = () => fail(tx.error || new Error('IndexedDB read transaction aborted'));
  });
}

/**
 * Executes a multi-store read-check-write inside ONE single IndexedDB readwrite transaction.
 * All reads, revision checks, `checkStillValid()`, and multi-store `put`/`delete` calls occur
 * synchronously within the transaction's callbacks with zero async gaps so IndexedDB guarantees
 * atomic all-or-nothing commit or full rollback on abort/error.
 */
async function idbRunAtomicMultiStoreTx({
  stores,
  expectedRegistryRevision = null,
  checkStillValid = null,
  mutate,
}) {
  const db = await openIdb();
  const uniqueStores = Array.from(new Set([META_STORE, ...(stores || [])]));
  return new Promise((resolve, reject) => {
    const tx = db.transaction(uniqueStores, 'readwrite');
    state.activeWriteTx = tx;
    let settled = false;
    let abortReason = null;
    let planResult = undefined;
    let nextRevision = 0;
    let didQueueWrite = false;
    let isNoop = false;
    let afterCommitFn = null;

    const snap = {
      activeWalletId: null,
      registryRevision: 0,
      v1Migrated: false,
      legacyPrimary: null,
      wallets: [],
      verifications: [],
    };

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
    const abortWith = (reason, result = undefined) => {
      abortReason = reason;
      planResult = result;
      if (typeof tx.abort === 'function') {
        try {
          tx.abort();
        } catch {
          finish({ committed: false, reason, snapshot: snap, result, registryRevision: snap.registryRevision });
        }
      } else {
        finish({ committed: false, reason, snapshot: snap, result, registryRevision: snap.registryRevision });
      }
    };

    let pendingReads = 3;
    if (uniqueStores.includes(STORE_NAME)) pendingReads += 1;
    if (uniqueStores.includes(WALLETS_STORE)) pendingReads += 1;
    if (uniqueStores.includes(BACKUP_VERIFY_STORE)) pendingReads += 1;

    const onAllReadsReady = () => {
      if (settled || abortReason) return;
      if (typeof checkStillValid === 'function' && !checkStillValid()) {
        abortWith('CANCELLED');
        return;
      }
      if (
        expectedRegistryRevision !== null &&
        expectedRegistryRevision !== undefined &&
        snap.registryRevision !== Number(expectedRegistryRevision)
      ) {
        abortWith('CONFLICT');
        return;
      }
      let plan;
      try {
        plan = mutate(snap);
      } catch (err) {
        abortWith('MUTATE_ERROR');
        fail(err);
        return;
      }
      if (!plan || plan.abortReason) {
        abortWith(plan?.abortReason || 'ABORTED', plan?.result);
        return;
      }
      if (!Array.isArray(plan.ops) || plan.ops.length === 0) {
        isNoop = true;
        planResult = plan.result;
        nextRevision = snap.registryRevision;
        // Wait for tx.oncomplete (or resolve cleanly for simple mock tx without auto-complete on readonly-like path)
        return;
      }
      nextRevision = snap.registryRevision + 1;
      afterCommitFn = typeof plan.afterCommit === 'function' ? plan.afterCommit : null;
      planResult = plan.result;
      const allOps = [...plan.ops, { store: META_STORE, key: 'registryRevision', value: nextRevision }];
      didQueueWrite = true;
      for (const op of allOps) {
        try {
          const targetStore = tx.objectStore(op.store);
          const req = op.delete
            ? (typeof targetStore.delete === 'function' ? targetStore.delete(op.key) : targetStore.put(undefined, op.key))
            : targetStore.put(op.value, op.key);
          if (req && typeof req === 'object') {
            req.onerror = () => {
              abortWith('WRITE_FAILED');
            };
          }
        } catch (err) {
          abortWith('WRITE_FAILED');
          fail(err);
          return;
        }
      }
    };

    const doneOneRead = () => {
      pendingReads -= 1;
      if (pendingReads === 0) {
        onAllReadsReady();
      }
    };
    const onReadError = (err) => {
      abortWith('READ_FAILED');
      fail(err || new Error('IndexedDB read failed inside atomic transaction'));
    };

    const metaStore = tx.objectStore(META_STORE);
    const rActive = metaStore.get('activeWalletId');
    rActive.onsuccess = () => { snap.activeWalletId = rActive.result ?? null; doneOneRead(); };
    rActive.onerror = () => onReadError(rActive.error);

    const rRev = metaStore.get('registryRevision');
    rRev.onsuccess = () => { snap.registryRevision = Number(rRev.result || 0); doneOneRead(); };
    rRev.onerror = () => onReadError(rRev.error);

    const rMig = metaStore.get('v1Migrated');
    rMig.onsuccess = () => { snap.v1Migrated = Boolean(rMig.result); doneOneRead(); };
    rMig.onerror = () => onReadError(rMig.error);

    if (uniqueStores.includes(STORE_NAME)) {
      const rLegacy = tx.objectStore(STORE_NAME).get(VAULT_KEY);
      rLegacy.onsuccess = () => { snap.legacyPrimary = rLegacy.result ?? null; doneOneRead(); };
      rLegacy.onerror = () => onReadError(rLegacy.error);
    }
    if (uniqueStores.includes(WALLETS_STORE)) {
      readAllFromObjectStore(
        tx.objectStore(WALLETS_STORE),
        (arr) => { snap.wallets = arr; doneOneRead(); },
        onReadError,
      );
    }
    if (uniqueStores.includes(BACKUP_VERIFY_STORE)) {
      readAllFromObjectStore(
        tx.objectStore(BACKUP_VERIFY_STORE),
        (arr) => { snap.verifications = arr; doneOneRead(); },
        onReadError,
      );
    }

    tx.oncomplete = () => {
      if (abortReason) {
        finish({ committed: false, reason: abortReason, snapshot: snap, result: planResult, registryRevision: snap.registryRevision });
        return;
      }
      if (isNoop) {
        finish({ committed: true, noop: true, result: planResult, registryRevision: snap.registryRevision });
        return;
      }
      if (!didQueueWrite) {
        finish({ committed: false, reason: 'ABORTED', snapshot: snap, result: planResult, registryRevision: snap.registryRevision });
        return;
      }
      const finalResult = afterCommitFn ? afterCommitFn(nextRevision) : planResult;
      finish({ committed: true, result: finalResult, registryRevision: nextRevision });
    };
    tx.onabort = () => {
      finish({
        committed: false,
        reason: abortReason || 'ABORTED',
        snapshot: snap,
        result: planResult,
        registryRevision: snap.registryRevision,
      });
    };
    tx.onerror = () => {
      if (abortReason) {
        finish({ committed: false, reason: abortReason, snapshot: snap, result: planResult, registryRevision: snap.registryRevision });
      } else {
        fail(tx.error || new Error('IndexedDB atomic write transaction failed'));
      }
    };
  });
}

const walletRegistry = createMultiWalletRegistry({
  async get(storeName, key) {
    return idbGetFrom(storeName, key);
  },
  async listAll(storeName) {
    return idbGetAllFrom(storeName);
  },
  async readSnapshot(stores) {
    return idbReadMultiStoreSnapshot(stores);
  },
  async runAtomicTransaction(opts) {
    return idbRunAtomicMultiStoreTx(opts);
  },
});

async function reloadAuthoritativeWalletState() {
  const st = await walletRegistry.getState();
  let activeRecord = st.activeWallet;
  if (activeRecord?.lastVerification?.fileSha256Hex) {
    const confirmed = await walletRegistry.getBackupVerification(
      activeRecord.lastVerification.fileSha256Hex,
      activeRecord.walletId,
    );
    activeRecord = {
      ...activeRecord,
      lastVerification: confirmed || null,
    };
  }
  state.activeWalletId = st.activeWalletId;
  state.activeWalletRecord = activeRecord;
  state.envelope = activeRecord ? activeRecord.envelope : null;
  state.wallets = st.wallets;
  state.backupVerifications = st.verifications;
  state.registryRevision = st.registryRevision;
  return { ...st, activeWallet: activeRecord };
}

async function idbGet(key) {
  return idbGetFrom(STORE_NAME, key);
}

async function idbPut(key, value) {
  return idbPutTo(STORE_NAME, key, value);
}

/**
 * Atomic single-transaction compare-and-swap for the authoritative active wallet record
 * (`meta.activeWalletId` -> `wallets[activeWalletId]`), checking `expectedPriorRevision`
 * and `checkStillValid()` INSIDE the single readwrite transaction before writing.
 *
 * ONLY after `tx.oncomplete` commits does this update `state` or notify sibling tabs!
 */
async function idbCompareAndPutVault({
  expectedPriorRevision,
  newEnvelope,
  label = '',
  verificationRecord = null,
  checkStillValid,
}) {
  const res = await walletRegistry.saveActiveWallet({
    envelope: newEnvelope,
    label,
    expectedPriorRevision,
    verificationRecord,
    checkStillValid,
  });
  if (res.committed) {
    state.activeWalletId = res.activeWalletId;
    state.activeWalletRecord = res.wallet;
    state.registryRevision = res.registryRevision;
    notifySiblingTabsVaultCommitted(res.revisionKey, {
      type: 'PRIMARY_VAULT_UPDATED',
      walletId: res.activeWalletId,
      registryRevision: res.registryRevision,
    });
  }
  return res;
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

function getActiveWalletReadiness() {
  const activeEnv = getActiveEnvelope();
  const meta = activeEnv?.publicMetadata || null;
  if (!meta) {
    return {
      backupConfirmed: false,
      authorityPending: false,
      authorityPendingReason: '',
      badge: resolveWalletBackupVerificationBadge(null, []),
    };
  }
  const activeRecord = state.stagedCandidate
    ? { walletId: '', envelope: activeEnv, lastVerification: state.stagedCandidate.verificationRecord || null }
    : (state.activeWalletRecord || { walletId: state.activeWalletId, envelope: activeEnv });
  const badge = resolveWalletBackupVerificationBadge(activeRecord, state.backupVerifications);
  const isOnChainConfirmedAccount =
    meta.accountStatus === 'confirmed' && Boolean(String(meta.dedicatedAccountAddress || '').trim());

  if (badge.status === 'verified_full') {
    return {
      backupConfirmed: true,
      authorityPending: false,
      authorityPendingReason: '',
      badge,
    };
  }
  if (badge.status === 'pending_authority' && isOnChainConfirmedAccount) {
    return {
      backupConfirmed: false,
      authorityPending: true,
      authorityPendingReason:
        badge.record?.authorityPendingReason ||
        'Current network and on-chain account authority could not be confirmed right now.',
      badge,
    };
  }
  return {
    backupConfirmed: Boolean(meta.backupVerified),
    authorityPending: false,
    authorityPendingReason: '',
    badge,
  };
}

function renderStateUi() {
  const pill = $('vault-state-pill');
  const secSetup = $('section-setup');
  const secBackup = $('section-backup');
  const secAccount = $('section-account');
  const secAuthorityPending = $('section-authority-pending');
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
    if (secAuthorityPending) secAuthorityPending.hidden = true;
    if (secActive) secActive.hidden = true;
    const stagedBanner = $('staged-replace-banner');
    if (stagedBanner) stagedBanner.hidden = true;
    return;
  }

  const readiness = getActiveWalletReadiness();

  if (state.stagedCandidate) {
    if (pill) {
      pill.textContent = meta?.recoveryMode === 'encrypted_backup_only' ? 'Post-Import Backup Required' : 'Backup Required';
      pill.className = 'pill warn';
    }
    if (secSetup) secSetup.hidden = true;
    if (secBackup) secBackup.hidden = false;
    if (secAccount) secAccount.hidden = true;
    if (secAuthorityPending) secAuthorityPending.hidden = true;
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

  if (readiness.authorityPending) {
    if (pill) {
      pill.textContent = 'Authority Check Pending';
      pill.className = 'pill warn';
    }
    if (secSetup) secSetup.hidden = true;
    if (secBackup) secBackup.hidden = true;
    if (secAccount) secAccount.hidden = true;
    if (secAuthorityPending) secAuthorityPending.hidden = false;
    if (secActive) secActive.hidden = true;
    if ($('pending-authority-wallet-label')) {
      $('pending-authority-wallet-label').textContent =
        state.activeWalletRecord?.label || meta?.walletLabel || 'Primary Agent Wallet';
    }
    if ($('pending-authority-badge')) {
      $('pending-authority-badge').className = readiness.badge.pillClass;
      $('pending-authority-badge').textContent = readiness.badge.label;
    }
    if ($('pending-authority-addr')) {
      $('pending-authority-addr').textContent = describeVaultEnvelope(activeEnv);
    }
    if ($('pending-authority-network')) {
      $('pending-authority-network').textContent =
        meta?.network === 'ccd:testnet' ? 'Concordium Testnet' : 'Concordium Mainnet';
    }
    if ($('pending-authority-reason')) {
      $('pending-authority-reason').textContent = readiness.authorityPendingReason;
    }
    return;
  }

  if (!readiness.backupConfirmed) {
    if (pill) {
      pill.textContent = meta?.recoveryMode === 'encrypted_backup_only' ? 'Post-Import Backup Required' : 'Backup Required';
      pill.className = 'pill warn';
    }
    if (secSetup) secSetup.hidden = true;
    if (secBackup) secBackup.hidden = false;
    if (secAccount) secAccount.hidden = true;
    if (secAuthorityPending) secAuthorityPending.hidden = true;
    if (secActive) secActive.hidden = true;
    const stagedBanner = $('staged-replace-banner');
    if (stagedBanner) stagedBanner.hidden = true;
    renderBackupStep();
    return;
  }

  if (meta.accountStatus !== 'confirmed' || !meta.dedicatedAccountAddress) {
    if (pill) { pill.textContent = 'Account Setup Needed'; pill.className = 'pill warn'; }
    if (secSetup) secSetup.hidden = true;
    if (secBackup) secBackup.hidden = true;
    if (secAccount) secAccount.hidden = false;
    if (secAuthorityPending) secAuthorityPending.hidden = true;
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
  if (secAuthorityPending) secAuthorityPending.hidden = true;
  if (secActive) secActive.hidden = false;
  if ($('active-wallet-label')) {
    $('active-wallet-label').textContent = state.activeWalletRecord?.label || meta.walletLabel || 'Primary Agent Wallet';
  }
  if ($('active-backup-badge')) {
    $('active-backup-badge').className = readiness.badge.pillClass;
    $('active-backup-badge').textContent = readiness.badge.label;
  }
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

function downloadEncryptedBackupFile(envelopeOverride = null, labelOverride = '') {
  const env = envelopeOverride || getActiveEnvelope();
  if (!env) return;
  const slug = String(labelOverride || state.activeWalletRecord?.label || 'dedicated-wallet')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 28) || 'dedicated-wallet';
  const blob = new Blob([JSON.stringify(env, null, 2) + '\n'], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `agent-os-${slug}-backup-${Date.now()}.aos-vault.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

/**
 * Fetches live on-chain account credentials & threshold for the exact network + dedicated address.
 * Returns:
 *  - `{ status: 'ok', onChainAccountInfo }` when live credentials are returned,
 *  - `{ status: 'not_found', error }` when the chain explicitly reports 404 (fail closed),
 *  - `{ status: 'unavailable', error }` when the network/proxy is offline or omits credentials (mark pending).
 */
async function fetchOnChainAccountAuthority(network, dedicatedAccountAddress) {
  const cleanAddr = String(dedicatedAccountAddress || '').trim();
  if (!cleanAddr) {
    return { status: 'unavailable', onChainAccountInfo: null, error: 'Account has no finalized on-chain address yet.' };
  }
  const canonicalNet = toSpecCaip2Network(network);
  const proxy = getProxyBase(canonicalNet);
  try {
    const res = await fetch(`${proxy}/v1/accBalance/${encodeURIComponent(cleanAddr)}`);
    if (res.status === 404) {
      return {
        status: 'not_found',
        onChainAccountInfo: null,
        error: `ACCOUNT_NOT_FOUND_ON_NETWORK: Dedicated account ${cleanAddr.slice(0, 10)}… was not found on ${canonicalNet}.`,
      };
    }
    if (!res.ok) {
      return {
        status: 'unavailable',
        onChainAccountInfo: null,
        error: `Current network authority check unavailable (HTTP ${res.status} on ${canonicalNet}).`,
      };
    }
    const data = await res.json().catch(() => null);
    const fin = data?.finalizedBalance || data;
    const creds = fin?.accountCredentials || data?.accountCredentials || null;
    if (!creds || typeof creds !== 'object' || Object.keys(creds).length === 0) {
      return {
        status: 'unavailable',
        onChainAccountInfo: null,
        error: `On-chain credential list unavailable from ${canonicalNet} proxy; chain authority check remains pending.`,
      };
    }
    return {
      status: 'ok',
      onChainAccountInfo: {
        network: canonicalNet,
        accountThreshold: fin?.accountThreshold ?? data?.accountThreshold ?? 1,
        accountCredentials: creds,
      },
      error: '',
    };
  } catch (err) {
    return {
      status: 'unavailable',
      onChainAccountInfo: null,
      error: `Unable to reach ${canonicalNet} to verify live account authority (${err instanceof Error ? err.message : 'offline'}).`,
    };
  }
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

  // Authoritative v2 startup: migrate legacy v1 record non-destructively once,
  // then ALWAYS load the active wallet from meta.activeWalletId -> wallets[activeWalletId].
  await walletRegistry.migrateV1IfNeeded();
  await reloadAuthoritativeWalletState();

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
    if (entryDecision.code === 'HANDOFF_EXPIRED') {
      state.handoffExpired = true;
      try { globalThis.sessionStorage?.removeItem(RESUME_SESSION_KEY); } catch {}
      if (isAllowedLauncherOrigin(reqOrigin, state.allowedLauncherOrigins)) {
        state.launcherOrigin = reqOrigin;
      }
      if ($('handoff-recovery-panel')) {
        $('handoff-recovery-panel').hidden = false;
        if ($('handoff-recovery-title')) $('handoff-recovery-title').textContent = 'Pairing request expired';
        if ($('handoff-recovery-copy')) {
          $('handoff-recovery-copy').textContent =
            'This Launch pairing request expired. Return to Launch to keep your agent draft and start a fresh authorized wallet handoff.';
        }
      }
    }
    if ($('connected-grant-banner')) {
      $('connected-grant-banner').style.color = '#ffc4cf';
      $('connected-grant-banner').textContent = `✗ ${entryDecision.error}`;
    }
  } else {
    // Standalone mode: check secret-free mobile tab resume state if present
    let rawResume = null;
    let resumed = null;
    try {
      rawResume = globalThis.sessionStorage?.getItem(RESUME_SESSION_KEY) || null;
      if (rawResume) {
        resumed = parseMobileResumeState(rawResume, state.allowedLauncherOrigins);
      }
    } catch {
      resumed = null;
    }
    if (resumed && $('handoff-recovery-panel')) {
      state.handoffExpired = false;
      state.launcherOrigin = resumed.launcherOrigin;
      $('handoff-recovery-panel').hidden = false;
    } else if (rawResume && !resumed) {
      // Stale or expired resume metadata: clear fail-closed and guide back for a fresh authorized handoff.
      try { globalThis.sessionStorage?.removeItem(RESUME_SESSION_KEY); } catch {}
      let expiredOrigin = '';
      try {
        const parsedRaw = JSON.parse(rawResume);
        if (parsedRaw?.launcherOrigin && isAllowedLauncherOrigin(parsedRaw.launcherOrigin, state.allowedLauncherOrigins)) {
          expiredOrigin = parsedRaw.launcherOrigin;
        }
      } catch {}
      state.handoffExpired = true;
      if (expiredOrigin) state.launcherOrigin = expiredOrigin;
      if ($('handoff-recovery-panel')) {
        $('handoff-recovery-panel').hidden = false;
        if ($('handoff-recovery-title')) $('handoff-recovery-title').textContent = 'Previous pairing request expired';
        if ($('handoff-recovery-copy')) {
          $('handoff-recovery-copy').textContent =
            'Your previous tab-switch pairing request expired. Return to Launch to keep your saved agent draft and start a fresh authorized handoff.';
        }
      }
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
  if ($('setup-new-passphrase-row')?.hidden) {
    $('setup-new-passphrase-row').hidden = false;
    $('wallet-passphrase')?.focus?.();
  }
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
    const latestState = await walletRegistry.getState();
    const latestStored = latestState.activeWallet?.envelope || null;
    if (opEpoch !== state.sessionEpoch) return;
    state.activeWalletId = latestState.activeWalletId;
    state.activeWalletRecord = latestState.activeWallet;
    state.wallets = latestState.wallets;
    state.backupVerifications = latestState.verifications;
    state.registryRevision = latestState.registryRevision;
    state.envelope = latestStored;
    invalidatePendingCandidates();
    const candidateId = ++state.nextCandidateId;
    const isAddSeparate = Boolean(state.addSeparateMode && latestStored);
    const walletLabel = ($('wallet-label-input')?.value || '').trim();
    // Stage candidate non-destructively: NEVER overwrite an existing saved local vault before backup confirmation!
    state.stagedCandidate = {
      candidateId,
      cancelled: false,
      envelope: env,
      unlockedPayload: plaintextPayload,
      passphraseInRam: pass1,
      mode: 'create',
      walletLabel,
      addSeparate: isAddSeparate,
      replacingExisting: Boolean(latestStored) && !isAddSeparate,
      expectedPriorRevision: vaultRevisionKey(latestStored),
      expectedRegistryRevision: latestState.registryRevision,
    };
    state.sessionExpiresAtSec = Math.floor(Date.now() / 1000) + 3600;
    clearSensitiveUiState();
    setStatus(
      'backup-status',
      isAddSeparate
        ? '✓ New separate 24-word wallet staged locally (existing active wallet untouched). Complete Step 2 backup confirmation to add it.'
        : latestStored
          ? '✓ New 24-word vault staged locally (existing vault untouched). Complete Step 2 backup confirmation and explicit replacement check to promote it.'
          : '✓ Encrypted 24-word vault staged locally. Complete Step 2 backup confirmation next.',
    );
    renderStateUi();
    syncPhase38Chrome();
  } catch (err) {
    setStatus('setup-status', err instanceof Error ? err.message : String(err), true);
  }
});

async function unlockSavedVaultWithPassphrase(pass) {
  const opEpoch = state.sessionEpoch;
  const unlockOpId = ++state.activeUnlockOpId;
  const initialState = await walletRegistry.getState();
  const latestStored = initialState.activeWallet?.envelope || null;
  if (opEpoch !== state.sessionEpoch || unlockOpId !== state.activeUnlockOpId) return false;
  state.activeWalletId = initialState.activeWalletId;
  state.activeWalletRecord = initialState.activeWallet;
  state.wallets = initialState.wallets;
  state.backupVerifications = initialState.verifications;
  state.registryRevision = initialState.registryRevision;
  state.envelope = latestStored;
  if (!latestStored) {
    setStatus('setup-status', 'No local vault found. Create a new wallet or restore a backup.', true);
    return false;
  }
  if (!pass) {
    setStatus('setup-status', 'Enter your vault passphrase to unlock.', true);
    return false;
  }
  const targetWalletId = initialState.activeWalletId;
  const targetEnvelope = latestStored;
  const targetRev = vaultRevisionKey(targetEnvelope);
  try {
    const payload = await unsealIsolatedVaultEnvelope(targetEnvelope, pass);
    // If a newer unlock, Lock, or sibling-tab commit superseded this operation, exit quietly
    // WITHOUT clobbering the newer session state, grants, or UI!
    if (opEpoch !== state.sessionEpoch || unlockOpId !== state.activeUnlockOpId) {
      return false;
    }
    // Always re-read authoritative active wallet directly after decrypting so a sibling-tab
    // vault replacement or switch (even if BroadcastChannel was missed) can NEVER mix Vault A's
    // decrypted payload with Vault B's public metadata!
    const liveState = await walletRegistry.getState();
    const liveStored = liveState.activeWallet?.envelope || null;
    if (opEpoch !== state.sessionEpoch || unlockOpId !== state.activeUnlockOpId) {
      return false;
    }
    if (!liveStored || liveState.activeWalletId !== targetWalletId || vaultRevisionKey(liveStored) !== targetRev) {
      state.activeWalletId = liveState.activeWalletId;
      state.activeWalletRecord = liveState.activeWallet;
      state.wallets = liveState.wallets;
      state.backupVerifications = liveState.verifications;
      state.registryRevision = liveState.registryRevision;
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
      syncPhase38Chrome();
      return false;
    }
    invalidatePendingCandidates();
    // Always revoke any intervening/prior signing grants before activating a newly unlocked session!
    revokeSessionGrants();
    state.activeWalletId = liveState.activeWalletId;
    state.activeWalletRecord = liveState.activeWallet;
    state.wallets = liveState.wallets;
    state.backupVerifications = liveState.verifications;
    state.registryRevision = liveState.registryRevision;
    state.envelope = liveStored;
    state.unlockedPayload = payload;
    state.unlockedVaultRevision = targetRev;
    state.passphraseInRam = pass;
    state.sessionExpiresAtSec = Math.floor(Date.now() / 1000) + 3600;
    // Always clear sensitive inputs immediately after successful unlock (prevents same-tab re-unlock after Lock)!
    clearSensitiveUiState();
    setStatus('setup-status', '✓ Dedicated wallet unlocked locally (1-hour active signing session).');
    renderStateUi();
    syncPhase38Chrome();
    const unlockReadiness = getActiveWalletReadiness();
    if (unlockReadiness.backupConfirmed && !unlockReadiness.authorityPending) {
      notifyLauncher('WALLET_UNLOCKED', {
        publicMetadata: {
          ...state.envelope.publicMetadata,
          backupVerified: true,
        },
      });
    }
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
    return true;
  } catch (err) {
    if (opEpoch !== state.sessionEpoch || unlockOpId !== state.activeUnlockOpId) return false;
    // Ensure failed unlock keeps wallet strictly locked and grants cleared
    state.unlockedPayload = null;
    state.passphraseInRam = '';
    revokeSessionGrants();
    setStatus('setup-status', err instanceof Error ? err.message : String(err), true);
    return false;
  }
}

$('btn-unlock-vault')?.addEventListener('click', async () => {
  const pass = $('wallet-passphrase')?.value || '';
  await unlockSavedVaultWithPassphrase(pass);
});

$('btn-restore-backup')?.addEventListener('click', () => {
  const p = $('restore-panel');
  if (p && p.hidden) {
    setSetupChoiceTab('tab-restore-file');
  } else if (p) {
    state.restoreSelectionSeq += 1;
    p.hidden = true;
    if ($('setup-new-passphrase-row')) $('setup-new-passphrase-row').hidden = false;
  }
});

async function commitRestoredVault(cand, opEpoch) {
  if (opEpoch !== state.sessionEpoch || cand.cancelled) return;
  const replacingExisting = Boolean(cand.replacingExisting);
  const hasVerifiedExactFile = Boolean(cand.kind === 'backup_file' && cand.verificationRecord?.fileSha256Hex);
  const authorityPending =
    hasVerifiedExactFile && cand.verificationRecord?.verificationStatus === 'verified_local_authority_pending';
  if (!cand.envelope?.publicMetadata?.backupVerified && !hasVerifiedExactFile) {
    // Unverified backup without exact-file verification must complete backup confirmation before promoting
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
    cand.selectionSeq === state.restoreSelectionSeq &&
    !cand.cancelled &&
    (!cand.requiresExplicitConfirm || state.pendingRestoreCandidate?.candidateId === cand.candidateId);
  const cas = await idbCompareAndPutVault({
    expectedPriorRevision: cand.expectedPriorRevision,
    newEnvelope: cand.envelope,
    label: cand.walletLabel || '',
    verificationRecord: cand.verificationRecord || null,
    checkStillValid: isRestoreStillAuthorized,
  });
  if (!cas.committed) {
    if (cas.reason === 'CONFLICT') {
      await reloadAuthoritativeWalletState().catch(() => {});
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
      syncPhase38Chrome();
      return;
    }
    if (opEpoch === state.sessionEpoch) {
      await reloadAuthoritativeWalletState().catch(() => {});
      setStatus(
        'setup-status',
        cas.reason === 'ABORTED'
          ? 'VAULT_WRITE_ABORTED: Saving the restored vault was aborted before commit — existing saved local vault remains intact.'
          : 'Restore was cancelled before saving — existing saved local vault remains intact.',
        cas.reason === 'ABORTED',
      );
      renderStateUi();
      syncPhase38Chrome();
    }
    return;
  }
  await reloadAuthoritativeWalletState().catch(() => {});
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
    syncPhase38Chrome();
    return;
  }
  state.unlockedPayload = cand.unlockedPayload;
  state.unlockedVaultRevision = vaultRevisionKey(committedEnv);
  state.passphraseInRam = cand.passphraseInRam;
  state.stagedCandidate = null;
  state.pendingRestoreCandidate = null;
  state.addSeparateMode = false;
  if ($('add-separate-mode-banner')) $('add-separate-mode-banner').hidden = true;
  state.sessionExpiresAtSec = Math.floor(Date.now() / 1000) + 3600;
  revokeSessionGrants();
  if (replacingExisting) {
    notifyLauncher('WALLET_OFFLINE', { reason: 'Vault replaced — re-pair grant required' });
  }
  clearSensitiveUiState();
  setStatus(
    'setup-status',
    authorityPending
      ? '⚠ Encrypted wallet backup restored and saved locally, but live chain authority check is pending. Payer stays inactive until chain authority is confirmed.'
      : cand.kind === 'backup_file'
        ? '✓ Restored encrypted wallet backup locally! You can now prove control of the same dedicated account.'
        : '✓ Restored 24-word recovery seed locally! Confirm your on-chain account in Step 3.',
  );
  renderStateUi();
  syncPhase38Chrome();
  const commitReadiness = getActiveWalletReadiness();
  if (commitReadiness.backupConfirmed && !commitReadiness.authorityPending) {
    notifyLauncher('WALLET_UNLOCKED', {
      publicMetadata: {
        ...state.envelope.publicMetadata,
        backupVerified: true,
      },
    });
  }
}

async function addCandidateAsSeparateWallet(cand, opEpoch) {
  const stillAdding = () => opEpoch === state.sessionEpoch &&
    cand?.selectionSeq === state.restoreSelectionSeq && !cand.cancelled;
  if (!stillAdding()) return;
  const res = await walletRegistry.addNamedWallet({
    label: cand.walletLabel || '',
    envelope: cand.envelope,
    makeActive: false,
    verificationRecord: cand.verificationRecord || null,
    expectedRegistryRevision: cand.expectedRegistryRevision ?? null,
    checkStillValid: stillAdding,
  });
  if (!stillAdding()) return;
  if (!res.added && res.duplicateOf && cand.verificationRecord) {
    await walletRegistry.saveBackupVerification(cand.verificationRecord, {
      walletId: res.duplicateOf,
      expectedRegistryRevision: res.registryRevision ?? null,
      checkStillValid: stillAdding,
    });
    if (!stillAdding()) return;
  }
  await reloadAuthoritativeWalletState();
  if (!stillAdding()) return;
  state.pendingRestoreCandidate = null;
  state.stagedCandidate = null;
  state.addSeparateMode = false;
  if ($('add-separate-mode-banner')) $('add-separate-mode-banner').hidden = true;
  clearSensitiveUiState();
  if (!res.added) {
    setStatus(
      'setup-status',
      cand.verificationRecord?.verificationStatus === 'verified_full'
        ? `✓ Verified existing saved wallet "${res.wallet.label}" (retained wallet ID; no duplicate created).`
        : cand.verificationRecord
          ? `Backup matches "${res.wallet.label}" locally. Account authority is pending. No duplicate created.`
          : `This wallet is already saved as "${res.wallet.label}". Existing saved wallets were kept unchanged.`,
    );
    renderStateUi();
    syncPhase38Chrome();
    return;
  }
  notifySiblingTabsVaultCommitted(res.revisionKey, {
    type: 'WALLET_REGISTRY_UPDATED',
    walletId: res.wallet.walletId,
    registryRevision: res.registryRevision,
  });
  setStatus(
    'multi-wallet-status',
    `✓ Added "${res.wallet.label}" as a separate named wallet. Your active wallet remains unchanged.`,
  );
  setStatus(
    'setup-status',
    `✓ Added "${res.wallet.label}" as a separate named wallet (existing active wallet kept unchanged).`,
  );
  renderStateUi();
  syncPhase38Chrome();
}

async function readBackupFileBytes(file) {
  // Browser File objects provide arrayBuffer(). Preserve text-only callers as well.
  return typeof file.arrayBuffer === 'function'
    ? new Uint8Array(await file.arrayBuffer())
    : new TextEncoder().encode(await file.text());
}

function decodeBackupFile(bytes) {
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

function setRestoreInlineError(method, message) {
  const errEl = method === 'words' ? $('restore-words-error') : $('restore-file-error');
  if (errEl) {
    errEl.className = 'wallet-status is-err';
    errEl.textContent = message;
  }
  setStatus('setup-status', message, true);
}

$('restore-backup-file')?.addEventListener('change', async () => {
  const seq = ++state.restoreSelectionSeq;
  const ctxBox = $('restore-file-context');
  const errEl = $('restore-file-error');
  if (errEl) errEl.textContent = '';
  const fileObj = $('restore-backup-file')?.files?.[0] || null;
  if (!fileObj) {
    if (ctxBox) ctxBox.hidden = true;
    return;
  }
  try {
    const rawFileText = await fileObj.text();
    if (seq !== state.restoreSelectionSeq) return;
    const parsed = JSON.parse(rawFileText.trim());
    const meta = parsed?.publicMetadata;
    if (!meta || parsed?.schema !== 'agent-os-isolated-web-wallet/v1') {
      if (ctxBox) ctxBox.hidden = true;
      setRestoreInlineError('file', 'Selected file is not a valid Agent OS encrypted .aos-vault.json backup.');
      return;
    }
    if ($('restore-file-context-label')) {
      $('restore-file-context-label').textContent = meta.walletLabel || 'Encrypted Agent Wallet';
    }
    if ($('restore-file-context-network')) {
      $('restore-file-context-network').textContent =
        meta.network === 'ccd:testnet' ? 'Concordium Testnet' : 'Concordium Mainnet';
    }
    if ($('restore-file-context-addr')) {
      $('restore-file-context-addr').textContent = describeVaultEnvelope(parsed);
    }
    if (ctxBox) ctxBox.hidden = false;
    if (state.activeRestoreMethod === 'file') {
      $('restore-file-passphrase')?.focus?.();
    }
  } catch {
    if (seq !== state.restoreSelectionSeq) return;
    if (ctxBox) ctxBox.hidden = true;
    setRestoreInlineError('file', 'Could not read selected backup file as valid JSON.');
  }
});

$('btn-confirm-restore')?.addEventListener('click', async () => {
  const opEpoch = state.sessionEpoch;
  const selSeq = ++state.restoreSelectionSeq;
  const submittedAsAdd = state.addSeparateMode;
  const stillRestoring = () => opEpoch === state.sessionEpoch && selSeq === state.restoreSelectionSeq;
  if ($('restore-file-error')) $('restore-file-error').textContent = '';
  if ($('restore-words-error')) $('restore-words-error').textContent = '';

  const fileEl = $('restore-backup-file');
  const fileObj = fileEl?.files?.[0] || null;
  const wordsRaw = ($('restore-input')?.value || '').trim();
  const method =
    state.activeRestoreMethod === 'words'
      ? 'words'
      : state.activeRestoreMethod === 'file'
        ? 'file'
        : fileObj
          ? 'file'
          : 'words';

  const passInputEl = method === 'file' ? $('restore-file-passphrase') : $('wallet-passphrase');
  const pass =
    method === 'file'
      ? ($('restore-file-passphrase')?.value || (state.activeRestoreMethod === 'auto' ? ($('wallet-passphrase')?.value || '') : ''))
      : ($('wallet-passphrase')?.value || '');
  const network = $('wallet-network')?.value || 'ccd:mainnet';
  const ownerAddr = ($('wallet-owner-address')?.value || '').trim();

  if (method === 'file') {
    if (!fileObj) {
      setRestoreInlineError('file', 'Select your .aos-vault.json backup file first.');
      fileEl?.focus?.();
      return;
    }
    if (!pass) {
      setRestoreInlineError('file', 'Enter the existing passphrase for this backup file.');
      passInputEl?.focus?.();
      return;
    }
  } else {
    if (!wordsRaw) {
      setRestoreInlineError('words', 'Enter your 24 recovery words before restoring.');
      $('restore-input')?.focus?.();
      return;
    }
    if (pass.length < 12) {
      setRestoreInlineError('words', 'Enter a new vault passphrase of at least 12 characters.');
      $('wallet-passphrase')?.focus?.();
      return;
    }
    const confirmVal = $('wallet-passphrase-confirm')?.value || '';
    if (confirmVal && confirmVal !== pass) {
      setRestoreInlineError('words', 'New passphrase and confirmation do not match.');
      $('wallet-passphrase-confirm')?.focus?.();
      return;
    }
  }

  try {
    let env;
    let payload;
    let kind;
    let verificationRecord = null;
    const walletLabel = ($('wallet-label-input')?.value || '').trim();
    if (method === 'file') {
      // Preserve exact original file bytes (including trailing newline) for SHA-256! Parse JSON separately.
      const rawBackupBytes = await readBackupFileBytes(fileObj);
      if (!stillRestoring()) return;
      const trimmedJson = decodeBackupFile(rawBackupBytes).trim();
      if (!trimmedJson.startsWith('{')) {
        throw new Error('INVALID_BACKUP_JSON: Selected file is not a valid encrypted .aos-vault.json backup.');
      }
      env = JSON.parse(trimmedJson);
      payload = await unsealIsolatedVaultEnvelope(env, pass);
      if (!stillRestoring()) return;
      // Verify exact restored file SHA-256 + check current network & account authority when finalized
      let onChainAccountInfo = null;
      let authorityCheckError = '';
      if (env?.publicMetadata?.accountStatus === 'confirmed' && env?.publicMetadata?.dedicatedAccountAddress) {
        const authRes = await fetchOnChainAccountAuthority(
          env.publicMetadata.network || network,
          env.publicMetadata.dedicatedAccountAddress,
        );
        if (!stillRestoring()) return;
        if (authRes.status === 'not_found') {
          throw new Error(authRes.error);
        }
        if (authRes.status === 'ok') {
          onChainAccountInfo = authRes.onChainAccountInfo;
        } else {
          authorityCheckError = authRes.error;
        }
      }
      const verRes = await verifyBackupFileFullMatch({
        rawBackupBytes,
        passphrase: pass,
        activeEnvelope: env,
        expectedNetwork: env?.publicMetadata?.network || null,
        onChainAccountInfo,
        authorityCheckError,
      });
      if (!stillRestoring()) return;
      verificationRecord = verRes.verificationRecord;
      // Never mutate older backupVerified:false envelopes into true when authority is pending or verified externally:
      // wallet-specific verificationRecord in backup_verifications is authoritative for verified_full vs pending!
      kind = 'backup_file';
    } else {
      const derived = deriveHdSigningMaterial(sdk, { mnemonic: wordsRaw, network });
      payload = { mnemonic: wordsRaw, signingKeyHex: derived.signingKeyHex, network, identityObjects: {} };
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
    if (!stillRestoring()) return;
    const latestState = await walletRegistry.getState();
    const latestStored = latestState.activeWallet?.envelope || null;
    if (!stillRestoring()) return;
    state.activeWalletId = latestState.activeWalletId;
    state.activeWalletRecord = latestState.activeWallet;
    state.wallets = latestState.wallets;
    state.backupVerifications = latestState.verifications;
    state.registryRevision = latestState.registryRevision;
    state.envelope = latestStored;
    invalidatePendingCandidates();
    const isAddSeparate = Boolean(submittedAsAdd && latestStored);

    // On ordinary encrypted-file restore of a wallet that already matches a saved wallet across
    // network, owner, payer, public key, and recovery mode, record exact-file verification and
    // retain the existing saved wallet ID without showing a destructive replacement prompt!
    const matchedSavedWallet =
      kind === 'backup_file' && !isAddSeparate
        ? latestState.wallets.find((w) => areWalletsFullMatch(w.envelope, env)) || null
        : null;
    if (matchedSavedWallet && verificationRecord) {
      await walletRegistry.saveBackupVerification(verificationRecord, {
        walletId: matchedSavedWallet.walletId,
        expectedRegistryRevision: latestState.registryRevision,
        checkStillValid: stillRestoring,
      });
      if (!stillRestoring()) return;
      await reloadAuthoritativeWalletState();
      if (!stillRestoring()) return;
      notifySiblingTabsVaultCommitted(vaultRevisionKey(state.envelope), {
        type: 'WALLET_REGISTRY_UPDATED',
        walletId: matchedSavedWallet.walletId,
        registryRevision: state.registryRevision,
      });
      clearSensitiveUiState();
      if (matchedSavedWallet.walletId === state.activeWalletId) {
        state.unlockedPayload = payload;
        state.unlockedVaultRevision = vaultRevisionKey(state.envelope);
        state.passphraseInRam = pass;
        state.sessionExpiresAtSec = Math.floor(Date.now() / 1000) + 3600;
        revokeSessionGrants();
      }
      const matchReadiness = getActiveWalletReadiness();
      setStatus(
        'setup-status',
        verificationRecord.verificationStatus === 'verified_full'
          ? `✓ Verified matching saved wallet "${matchedSavedWallet.label}" (exact file SHA-256 ${verificationRecord.fileSha256Hex.slice(0, 12)}… + live chain authority confirmed). Retained existing wallet ID without replacement.`
          : `⚠ Matched saved wallet "${matchedSavedWallet.label}" locally (exact file SHA-256 ${verificationRecord.fileSha256Hex.slice(0, 12)}…), but live chain authority check is pending. Retained existing wallet ID without replacement.`,
      );
      renderStateUi();
      syncPhase38Chrome();
      if (
        matchedSavedWallet.walletId === state.activeWalletId &&
        matchReadiness.backupConfirmed &&
        !matchReadiness.authorityPending
      ) {
        notifyLauncher('WALLET_UNLOCKED', {
          publicMetadata: {
            ...state.envelope.publicMetadata,
            backupVerified: true,
          },
        });
      }
      return;
    }

    const candidate = {
      candidateId: ++state.nextCandidateId,
      selectionSeq: selSeq,
      cancelled: false,
      envelope: env,
      unlockedPayload: payload,
      passphraseInRam: pass,
      kind,
      walletLabel,
      verificationRecord,
      replacingExisting: Boolean(latestStored) && !isAddSeparate,
      requiresExplicitConfirm: Boolean(latestStored) && !isAddSeparate,
      expectedPriorRevision: vaultRevisionKey(latestStored),
      expectedRegistryRevision: latestState.registryRevision,
    };
    if (isAddSeparate) {
      await addCandidateAsSeparateWallet(candidate, opEpoch);
      return;
    }
    // If a different primary vault already exists in IndexedDB, require explicit confirmation naming current vs proposed account!
    if (latestStored) {
      state.pendingRestoreCandidate = candidate;
      clearSensitiveUiState();
      const box = $('restore-replace-confirm-box');
      if (box) box.hidden = false;
      if ($('restore-current-vault')) $('restore-current-vault').textContent = describeVaultEnvelope(latestStored);
      if ($('restore-proposed-vault')) $('restore-proposed-vault').textContent = describeVaultEnvelope(env);
      setStatus('setup-status', 'Existing local vault preserved. Add as a separate named wallet, confirm replacement, or cancel to keep your existing vault.');
      return;
    }
    await commitRestoredVault(candidate, opEpoch);
  } catch (err) {
    if (!stillRestoring()) return;
    const msg = err instanceof Error ? err.message : String(err);
    setRestoreInlineError(method, msg);
    // Retain selected file on wrong passphrase and return focus directly to the passphrase input!
    if (method === 'file') {
      passInputEl?.focus?.();
      passInputEl?.select?.();
    } else {
      $('restore-input')?.focus?.();
    }
  }
});

$('btn-restore-add-separate')?.addEventListener('click', async () => {
  const opEpoch = state.sessionEpoch;
  const cand = state.pendingRestoreCandidate;
  if (!cand || cand.cancelled) return;
  try {
    await addCandidateAsSeparateWallet(cand, opEpoch);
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
    const rawBackupBytes = await readBackupFileBytes(selectedFile);
    if (!isStillAuthorized()) return;
    const exportedEnv = JSON.parse(decodeBackupFile(rawBackupBytes));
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
    // Check live network & account authority so the saved verification record reflects real chain state
    let onChainAccountInfo = null;
    let authorityCheckError = '';
    if (activeEnv?.publicMetadata?.accountStatus === 'confirmed' && activeEnv?.publicMetadata?.dedicatedAccountAddress) {
      const authRes = await fetchOnChainAccountAuthority(
        activeEnv.publicMetadata.network,
        activeEnv.publicMetadata.dedicatedAccountAddress,
      );
      if (!isStillAuthorized()) return;
      if (authRes.status === 'not_found') {
        throw new Error(authRes.error);
      }
      if (authRes.status === 'ok') {
        onChainAccountInfo = authRes.onChainAccountInfo;
      } else {
        authorityCheckError = authRes.error;
      }
    }
    const exactFileVer = await verifyBackupFileFullMatch({
      rawBackupBytes,
      passphrase: activePass,
      activeEnvelope: activeEnv,
      expectedNetwork: activeEnv.publicMetadata.network,
      onChainAccountInfo,
      authorityCheckError,
    });
    if (!isStillAuthorized()) return;
    const authorityConfirmed = exactFileVer.verificationStatus === 'verified_full';
    // Only mark envelope backupVerified = true when live authority is confirmed (never while HTTP 503/pending!)
    const updated = authorityConfirmed
      ? await sealIsolatedVaultEnvelope({
          plaintextPayload: activePayload,
          passphrase: activePass,
          publicMetadata: { ...activeEnv.publicMetadata, backupVerified: true },
        })
      : activeEnv;
    if (!isStillAuthorized()) return;

    // Adding a separate named wallet keeps the existing active wallet & grants untouched!
    if (staged?.addSeparate) {
      const addRes = await walletRegistry.addNamedWallet({
        label: staged.walletLabel || '',
        envelope: updated,
        makeActive: false,
        verificationRecord: exactFileVer.verificationRecord,
        expectedRegistryRevision: staged.expectedRegistryRevision ?? null,
        checkStillValid: isStillAuthorized,
      });
      await reloadAuthoritativeWalletState();
      state.stagedCandidate = null;
      state.addSeparateMode = false;
      if ($('add-separate-mode-banner')) $('add-separate-mode-banner').hidden = true;
      clearSensitiveUiState();
      if (!addRes.added) {
        setStatus('multi-wallet-status', `Wallet already exists as "${addRes.wallet.label}". Existing wallets kept unchanged.`);
      } else {
        notifySiblingTabsVaultCommitted(addRes.revisionKey, {
          type: 'WALLET_REGISTRY_UPDATED',
          walletId: addRes.wallet.walletId,
          registryRevision: addRes.registryRevision,
        });
        setStatus('multi-wallet-status', `✓ Added "${addRes.wallet.label}" as a separate named wallet. Active wallet remains unchanged.`);
      }
      setStatus('backup-status', '✓ Exported backup verified and saved as a separate named wallet.');
      renderStateUi();
      syncPhase38Chrome();
      return;
    }

    // Atomic single-transaction compare-and-swap checking prior revision + live candidate consent!
    const cas = await idbCompareAndPutVault({
      expectedPriorRevision,
      newEnvelope: updated,
      label: staged?.walletLabel || '',
      verificationRecord: exactFileVer.verificationRecord,
      checkStillValid: isStillAuthorized,
    });
    if (!cas.committed) {
      if (cas.reason === 'CONFLICT') {
        await reloadAuthoritativeWalletState().catch(() => {});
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
          syncPhase38Chrome();
        }
        return;
      }
      if (opEpoch === state.sessionEpoch) {
        await reloadAuthoritativeWalletState().catch(() => {});
        if (cas.reason === 'ABORTED') {
          setStatus(
            'backup-status',
            'VAULT_WRITE_ABORTED: Saving the vault transaction aborted before commit — wallet was NOT activated. Verify your backup and try again.',
            true,
          );
        }
        renderStateUi();
        syncPhase38Chrome();
      }
      return;
    }
    await reloadAuthoritativeWalletState().catch(() => {});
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
      syncPhase38Chrome();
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
    setStatus(
      'backup-status',
      authorityConfirmed
        ? '✓ Exported post-import backup file independently decrypted & matched your dedicated account!'
        : '⚠ Exported backup verified locally and saved, but live chain authority check is pending. Payer stays inactive until authority is confirmed.',
    );
    renderStateUi();
    syncPhase38Chrome();
    if (authorityConfirmed) {
      notifyLauncher('WALLET_UNLOCKED', { publicMetadata: state.envelope.publicMetadata });
    }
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
    if (staged?.addSeparate) {
      const addRes = await walletRegistry.addNamedWallet({
        label: staged.walletLabel || '',
        envelope: updated,
        makeActive: false,
        expectedRegistryRevision: staged.expectedRegistryRevision ?? null,
        checkStillValid: isStillAuthorized,
      });
      await reloadAuthoritativeWalletState();
      state.stagedCandidate = null;
      state.addSeparateMode = false;
      if ($('add-separate-mode-banner')) $('add-separate-mode-banner').hidden = true;
      clearSensitiveUiState();
      if (addRes.added) {
        notifySiblingTabsVaultCommitted(addRes.revisionKey, {
          type: 'WALLET_REGISTRY_UPDATED',
          walletId: addRes.wallet.walletId,
          registryRevision: addRes.registryRevision,
        });
        setStatus('multi-wallet-status', `✓ Added "${addRes.wallet.label}" as a separate named wallet. Active wallet remains unchanged.`);
      }
      setStatus('backup-status', '✓ Recovery backup confirmed and saved as a separate named wallet.');
      renderStateUi();
      syncPhase38Chrome();
      return;
    }
    const cas = await idbCompareAndPutVault({
      expectedPriorRevision,
      newEnvelope: updated,
      label: staged?.walletLabel || '',
      checkStillValid: isStillAuthorized,
    });
    if (!cas.committed) {
      if (cas.reason === 'CONFLICT') {
        await reloadAuthoritativeWalletState().catch(() => {});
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
          syncPhase38Chrome();
        }
        return;
      }
      if (opEpoch === state.sessionEpoch) {
        await reloadAuthoritativeWalletState().catch(() => {});
        if (cas.reason === 'ABORTED') {
          setStatus(
            'backup-status',
            'VAULT_WRITE_ABORTED: Saving the vault transaction aborted before commit — wallet was NOT activated. Try confirming again.',
            true,
          );
        }
        renderStateUi();
        syncPhase38Chrome();
      }
      return;
    }
    await reloadAuthoritativeWalletState().catch(() => {});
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
      syncPhase38Chrome();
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
    syncPhase38Chrome();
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
let deployAccountBusy = false;
$('btn-deploy-account')?.addEventListener('click', async () => {
  if (deployAccountBusy) return;
  const opEpoch = state.sessionEpoch;
  if (!state.unlockedPayload || !state.envelope) return;
  const confirmedId = getConfirmedIdentityForSession();
  if (!confirmedId) {
    return setStatus('account-status', 'Complete Identity Provider verification first so your confirmed identityObject is sealed.', true);
  }
  const deployBtn = $('btn-deploy-account');
  deployAccountBusy = true;
  if (deployBtn) deployBtn.disabled = true;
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
  } finally {
    deployAccountBusy = false;
    if (deployBtn) deployBtn.disabled = !getConfirmedIdentityForSession();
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
  setSetupChoiceTab('tab-restore-account');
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
    const latestState = await walletRegistry.getState();
    const latestStored = latestState.activeWallet?.envelope || null;
    if (opEpoch !== state.sessionEpoch) return;
    state.activeWalletId = latestState.activeWalletId;
    state.activeWalletRecord = latestState.activeWallet;
    state.wallets = latestState.wallets;
    state.backupVerifications = latestState.verifications;
    state.registryRevision = latestState.registryRevision;
    state.envelope = latestStored;
    invalidatePendingCandidates();
    const isAddSeparate = Boolean(state.addSeparateMode && latestStored);
    const walletLabel = ($('wallet-label-input')?.value || '').trim();
    // Stage candidate non-destructively! NEVER overwrite primary IndexedDB vault before backup verification & explicit confirmation!
    state.stagedCandidate = {
      candidateId: ++state.nextCandidateId,
      cancelled: false,
      envelope: env,
      unlockedPayload: patched.plaintextPayload,
      passphraseInRam: pass1,
      mode: 'quick_import',
      walletLabel,
      addSeparate: isAddSeparate,
      replacingExisting: Boolean(latestStored) && !isAddSeparate,
      expectedPriorRevision: vaultRevisionKey(latestStored),
      expectedRegistryRevision: latestState.registryRevision,
    };
    state.sessionExpiresAtSec = Math.floor(Date.now() / 1000) + 3600;
    clearSensitiveUiState();
    setStatus(
      'backup-status',
      isAddSeparate
        ? `✓ Verified finalized ${net} 1/1 key for ${addr.slice(0, 12)}… (adding as separate wallet — active wallet untouched). Download & verify its backup below.`
        : latestStored
          ? `✓ Verified finalized ${net} 1/1 key for ${addr.slice(0, 12)}… (existing saved vault untouched). Download & verify the new backup and confirm replacement below.`
          : `✓ Verified finalized ${net} 1/1 key for ${addr.slice(0, 12)}…! Complete the 3-step encrypted backup verification below.`,
    );
    renderStateUi();
    syncPhase38Chrome();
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
    const latestState = await walletRegistry.getState();
    const latestStored = latestState.activeWallet?.envelope || null;
    if (opEpoch !== state.sessionEpoch) return;
    const priorRev = vaultRevisionKey(latestStored);
    const currentConfirmed = Boolean(latestStored?.publicMetadata?.dedicatedAccountAddress);
    state.activeWalletId = latestState.activeWalletId;
    state.activeWalletRecord = latestState.activeWallet;
    state.wallets = latestState.wallets;
    state.backupVerifications = latestState.verifications;
    state.registryRevision = latestState.registryRevision;
    state.envelope = latestStored;
    invalidatePendingCandidates();
    state.stagedCandidate = {
      candidateId: ++state.nextCandidateId,
      cancelled: false,
      envelope: updated,
      unlockedPayload: patched.plaintextPayload,
      passphraseInRam: state.passphraseInRam,
      mode: 'bind_imported',
      walletLabel: state.activeWalletRecord?.label || '',
      addSeparate: false,
      replacingExisting: currentConfirmed,
      expectedPriorRevision: priorRev,
      expectedRegistryRevision: latestState.registryRevision,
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
let returnFundsBusy = false;
$('btn-return-funds')?.addEventListener('click', async () => {
  if (returnFundsBusy) return;
  if (!state.unlockedPayload || !state.envelope?.publicMetadata?.dedicatedAccountAddress) return;
  const meta = state.envelope.publicMetadata;
  const amtRaw = ($('return-funds-amount')?.value || '').trim();
  if (!meta.ownerAccountAddress) return setStatus('active-status', 'Verified pinned owner account address is required.', true);
  const returnBtn = $('btn-return-funds');
  returnFundsBusy = true;
  if (returnBtn) returnBtn.disabled = true;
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
    const maxDebit = micro + feeMicro;
    const netRemaining = spendable - maxDebit;
    const confirmed = window.confirm(
      `Confirm Owner Return of Funds on ${meta.network}:\n\n` +
        `• Pinned Owner Destination: ${meta.ownerAccountAddress}\n` +
        `• Available Spendable Balance: ${formatMicroCcd(spendable)} CCD\n` +
        `• Return Amount: ${formatMicroCcd(micro)} CCD\n` +
        `• Live Network Fee: ${formatMicroCcd(feeMicro)} CCD\n` +
        `• Maximum Debit (Amount + Fee): ${formatMicroCcd(maxDebit)} CCD\n` +
        `• Remaining Dedicated Balance: ${formatMicroCcd(netRemaining)} CCD\n` +
        `• Finality: Waits for on-chain Concordium finality before clearing pending record.\n\n` +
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
  } finally {
    returnFundsBusy = false;
    if (returnBtn) returnBtn.disabled = false;
  }
});

$('wallet-orders-refresh')?.addEventListener('click', () => {
  const result = $('wallet-order-summary');
  const payer = state.envelope?.publicMetadata?.dedicatedAccountAddress;
  const request = crypto.randomUUID();
  if (!state.unlockedPayload || !payer || state.stagedCandidate || !window.opener || window.opener.closed ||
      !isAllowedLauncherOrigin(state.launcherOrigin, state.allowedLauncherOrigins)) {
    result.textContent = 'Unlock and pair this wallet with Launch to check your orders.';
    return;
  }
  orderQuery = request;
  result.textContent = 'Checking orders…';
  notifyLauncher('WALLET_ORDER_SUMMARY', { payer, request });
  setTimeout(() => {
    if (orderQuery === request) {
      orderQuery = null;
      result.textContent = 'Reconnect the buyer account in Launch and check again.';
    }
  }, 8000);
});

// Strict origin-checked postMessage bridge for scoped autonomous order signing
window.addEventListener('message', async (event) => {
  if (!isAllowedLauncherOrigin(event.origin, state.allowedLauncherOrigins)) {
    return; // Fail closed: reject all untrusted origins!
  }
  const msg = event.data;
  if (!msg || msg.channel !== 'agent-os-wallet-signer/v1') return;
  if (msg.type === 'ORDER_SUMMARY_RESULT') {
    if (!orderQuery || msg.payload?.request !== orderQuery || !state.unlockedPayload ||
        event.source !== window.opener || event.origin !== state.launcherOrigin || !Array.isArray(msg.payload.rows)) return;
    orderQuery = null;
    const result = $('wallet-order-summary');
    result.textContent = msg.payload.rows.length ? '' : 'No orders for this payer.';
    for (const row of msg.payload.rows.slice(0, 20)) {
      const item = document.createElement('p');
      item.textContent = [row.orderId, row.status, row.paymentStatus, row.deliveryStatus].join(' · ');
      result.appendChild(item);
    }
    return;
  }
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
      const liveState = await walletRegistry.getState();
      const liveEnv = liveState.activeWallet?.envelope || null;
      const liveRev = vaultRevisionKey(liveEnv);
      const envRev = vaultRevisionKey(state.envelope);
      if (
        !state.unlockedVaultRevision ||
        liveState.activeWalletId !== state.activeWalletId ||
        liveRev !== envRev ||
        liveRev !== state.unlockedVaultRevision
      ) {
        state.activeWalletId = liveState.activeWalletId;
        state.activeWalletRecord = liveState.activeWallet;
        state.wallets = liveState.wallets;
        state.backupVerifications = liveState.verifications;
        state.registryRevision = liveState.registryRevision;
        state.envelope = liveEnv;
        lockWalletSession('Saved local vault changed in another tab');
        setStatus('setup-status', 'Saved local vault was updated in another tab. Re-unlock the current vault to continue.', true);
        return false;
      }
      return true;
    };
    if (msg.type === 'BIND_SESSION_GRANT') {
      const grantReadiness = getActiveWalletReadiness();
      if (
        !state.unlockedPayload ||
        state.stagedCandidate ||
        !grantReadiness.backupConfirmed ||
        grantReadiness.authorityPending ||
        state.envelope?.publicMetadata?.accountStatus !== 'confirmed' ||
        !state.envelope?.publicMetadata?.dedicatedAccountAddress
      ) {
        return reply(false, {
          code: grantReadiness.authorityPending ? 'AUTHORITY_PENDING' : 'WALLET_OFFLINE',
          error: grantReadiness.authorityPending
            ? 'Chain authority confirmation is still pending. Confirm on-chain 1/1 account authority before binding a session grant.'
            : 'Wallet must be unlocked, backup-verified, and active before binding a session grant.',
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
      const proofReadiness = getActiveWalletReadiness();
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
        backupVerified: Boolean(proofReadiness.backupConfirmed && !proofReadiness.authorityPending),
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
      const signReadiness = getActiveWalletReadiness();
      if (!signReadiness.backupConfirmed || signReadiness.authorityPending) {
        return reply(false, {
          code: signReadiness.authorityPending ? 'AUTHORITY_PENDING' : 'WALLET_OFFLINE',
          error: 'Dedicated payer authority is not confirmed yet; autonomous order signing is disabled.',
        });
      }
      const meta = state.envelope?.publicMetadata;
      const rec = await signScopedAuthorizedOrderInWallet(sdk, {
        unlockedSession: {
          ...(meta || {}),
          backupVerified: Boolean(signReadiness.backupConfirmed && !signReadiness.authorityPending),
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
      void walletRegistry.getState().then((liveState) => {
        const prevActiveId = state.activeWalletId;
        const prevRev = vaultRevisionKey(state.envelope);
        const latest = liveState.activeWallet?.envelope || null;
        const liveRev = vaultRevisionKey(latest);
        const activeChanged = prevActiveId !== liveState.activeWalletId || prevRev !== liveRev;

        state.activeWalletId = liveState.activeWalletId;
        state.activeWalletRecord = liveState.activeWallet;
        state.wallets = liveState.wallets;
        state.backupVerifications = liveState.verifications;
        state.registryRevision = liveState.registryRevision;
        state.envelope = latest;

        if (!activeChanged) {
          // Non-active wallet added, renamed, verified, or removed in another tab: refresh UI without locking active session.
          renderStateUi();
          syncPhase38Chrome();
          return;
        }
        // Active wallet or its vault revision changed in another tab: invalidate in-flight unlocks, grants, and stale consent!
        state.activeUnlockOpId += 1;
        state.sessionEpoch += 1;
        if (state.unlockedPayload) {
          lockWalletSession('Saved local vault updated in another tab');
          setStatus('setup-status', 'Another tab updated the active wallet. Re-enter your passphrase to unlock the current active wallet.', true);
          syncPhase38Chrome();
          return;
        }
        if (state.stagedCandidate) {
          state.stagedCandidate.replacingExisting = Boolean(latest) && !state.stagedCandidate.addSeparate;
          state.stagedCandidate.expectedPriorRevision = liveRev;
          state.stagedCandidate.expectedRegistryRevision = liveState.registryRevision;
          if ($('chk-confirm-vault-replace')) $('chk-confirm-vault-replace').checked = false;
          setStatus(
            'backup-status',
            `VAULT_CONFLICT: Another tab updated the active wallet (${describeVaultEnvelope(latest)}). Review the current saved vault and re-confirm before proceeding.`,
            true,
          );
        }
        if (state.pendingRestoreCandidate) {
          state.pendingRestoreCandidate.replacingExisting = Boolean(latest);
          state.pendingRestoreCandidate.expectedPriorRevision = liveRev;
          state.pendingRestoreCandidate.expectedRegistryRevision = liveState.registryRevision;
          state.pendingRestoreCandidate.requiresExplicitConfirm = true;
          if ($('restore-current-vault')) $('restore-current-vault').textContent = describeVaultEnvelope(latest);
          setStatus(
            'setup-status',
            `VAULT_CONFLICT: Another tab updated the active wallet (${describeVaultEnvelope(latest)}). Review and re-confirm replacement.`,
            true,
          );
        }
        renderStateUi();
        syncPhase38Chrome();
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
  const activeBadge = resolveWalletBackupVerificationBadge(
    state.activeWalletRecord || (state.envelope ? { walletId: state.activeWalletId, envelope: state.envelope } : null),
    state.backupVerifications,
  );

  if ($('entry-first-visit')) $('entry-first-visit').hidden = hasSaved || Boolean(activePayload);
  if ($('entry-returning')) $('entry-returning').hidden = !hasSaved || Boolean(activePayload);
  if (hasSaved && !activePayload) {
    if ($('returning-wallet-label')) {
      $('returning-wallet-label').textContent =
        state.activeWalletRecord?.label || state.envelope?.publicMetadata?.walletLabel || 'Saved Agent Wallet';
    }
    if ($('returning-wallet-summary')) {
      $('returning-wallet-summary').textContent = describeVaultEnvelope(state.envelope);
    }
    if ($('returning-backup-badge')) {
      $('returning-backup-badge').className = activeBadge.pillClass;
      $('returning-backup-badge').textContent = activeBadge.label;
    }
  }
  if ($('active-wallet-label') && state.activeWalletRecord) {
    $('active-wallet-label').textContent = state.activeWalletRecord.label || 'Primary Agent Wallet';
  }
  if ($('active-backup-badge')) {
    $('active-backup-badge').className = activeBadge.pillClass;
    $('active-backup-badge').textContent = activeBadge.label;
  }
  if ($('add-separate-mode-banner')) {
    $('add-separate-mode-banner').hidden = !state.addSeparateMode;
  }

  // Context sidebar (`Your agent`)
  if ($('rail-owner-status')) {
    const owner = meta?.ownerAccountAddress || ($('wallet-owner-address')?.value || '').trim();
    $('rail-owner-status').textContent = owner ? `${owner.slice(0, 8)}…${owner.slice(-6)}` : 'Not linked';
  }
  if ($('rail-wallet-status')) {
    const railReadiness = getActiveWalletReadiness();
    $('rail-wallet-status').textContent = activePayload
      ? railReadiness.authorityPending
        ? 'Unlocked (authority pending)'
        : 'Unlocked (session active)'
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
let pendingRenameTargetId = '';
let pendingRemoveTargetId = '';
let pendingRemoveIsLast = false;
let lastDialogTriggerEl = null;

function restoreDialogTriggerFocus() {
  const target = lastDialogTriggerEl;
  lastDialogTriggerEl = null;
  if (target && typeof target.focus === 'function') {
    try { target.focus(); } catch {}
  }
}

function closeMultiWalletDialogs(restoreFocus = false) {
  if ($('staged-switch-dialog')) $('staged-switch-dialog').hidden = true;
  if ($('rename-wallet-dialog')) $('rename-wallet-dialog').hidden = true;
  if ($('remove-wallet-dialog')) $('remove-wallet-dialog').hidden = true;
  pendingSwitchTargetId = '';
  pendingRenameTargetId = '';
  pendingRemoveTargetId = '';
  pendingRemoveIsLast = false;
  if (restoreFocus) restoreDialogTriggerFocus();
}

function openOneFileVerifyForWallet(walletRecord, triggerEl = null) {
  if (triggerEl) lastDialogTriggerEl = triggerEl;
  const target = walletRecord || state.activeWalletRecord || null;
  state.verifyTargetWalletId = target?.walletId || '';
  if ($('one-file-verify-target')) {
    $('one-file-verify-target').textContent = target
      ? `${target.label || 'Agent Wallet'} · ${describeVaultEnvelope(target.envelope)}`
      : 'Selected backup file (no saved wallet yet)';
  }
  if ($('one-file-verify-status')) {
    $('one-file-verify-status').className = 'wallet-status';
    $('one-file-verify-status').textContent = '';
  }
  if ($('one-file-verify-panel')) $('one-file-verify-panel').hidden = false;
  $('one-file-verify-input')?.focus?.();
}

async function refreshMultiWalletListUi() {
  const panel = $('multi-wallet-panel');
  const listEl = $('multi-wallet-list');
  const totalEl = $('multi-wallet-total');
  if (!panel || !listEl) return;
  try {
    const { wallets, verifications, total, registryRevision } = await walletRegistry.listWallets();
    state.wallets = wallets;
    state.backupVerifications = verifications;
    state.registryRevision = registryRevision;
    if (totalEl) totalEl.textContent = String(total);
    panel.hidden = total === 0;
    listEl.textContent = '';
    for (const w of wallets) {
      const row = document.createElement('div');
      row.className = 'wallet-list-item';
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', w.isActive ? 'true' : 'false');
      row.dataset.walletId = w.walletId;
      if (w.isActive) row.setAttribute('aria-current', 'true');

      const info = document.createElement('div');
      const titleRow = document.createElement('div');
      titleRow.style.display = 'flex';
      titleRow.style.alignItems = 'center';
      titleRow.style.gap = '8px';
      titleRow.style.flexWrap = 'wrap';
      const title = document.createElement('strong');
      title.textContent = w.label || 'Agent Wallet';
      const verBadgeInfo = resolveWalletBackupVerificationBadge(w, verifications);
      const verBadge = document.createElement('span');
      verBadge.className = verBadgeInfo.pillClass;
      verBadge.dataset.role = 'wallet-verify-badge';
      verBadge.textContent = verBadgeInfo.label;
      titleRow.appendChild(title);
      titleRow.appendChild(verBadge);

      const sub = document.createElement('div');
      sub.className = 'p38-muted';
      sub.style.fontSize = '13px';
      sub.textContent = describeVaultEnvelope(w.envelope);
      info.appendChild(titleRow);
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
        switchBtn.className = 'p38-btn-secondary';
        switchBtn.dataset.action = 'switch';
        switchBtn.dataset.walletId = w.walletId;
        switchBtn.textContent = 'Switch';
        switchBtn.addEventListener('click', async () => {
          closeMultiWalletDialogs();
          lastDialogTriggerEl = switchBtn;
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
          $('btn-confirm-switch-wallet')?.focus?.();
        });
        btns.appendChild(switchBtn);
      }

      const renameBtn = document.createElement('button');
      renameBtn.type = 'button';
      renameBtn.className = 'p38-btn-secondary';
      renameBtn.dataset.action = 'rename';
      renameBtn.dataset.walletId = w.walletId;
      renameBtn.textContent = 'Rename';
      renameBtn.addEventListener('click', () => {
        closeMultiWalletDialogs();
        lastDialogTriggerEl = renameBtn;
        pendingRenameTargetId = w.walletId;
        if ($('rename-wallet-target-summary')) {
          $('rename-wallet-target-summary').textContent = `${w.label} · ${describeVaultEnvelope(w.envelope)}`;
        }
        if ($('rename-wallet-input')) $('rename-wallet-input').value = w.label || '';
        if ($('rename-wallet-error')) $('rename-wallet-error').textContent = '';
        if ($('rename-wallet-dialog')) $('rename-wallet-dialog').hidden = false;
        $('rename-wallet-input')?.focus?.();
      });
      btns.appendChild(renameBtn);

      const backupBtn = document.createElement('button');
      backupBtn.type = 'button';
      backupBtn.className = 'p38-btn-secondary';
      backupBtn.dataset.action = 'backup';
      backupBtn.dataset.walletId = w.walletId;
      backupBtn.textContent = 'Backup';
      backupBtn.addEventListener('click', () => {
        downloadEncryptedBackupFile(w.envelope, w.label);
        setStatus('multi-wallet-status', `✓ Downloaded encrypted backup for "${w.label}". Click Verify to check that exact file.`);
      });
      btns.appendChild(backupBtn);

      const verifyBtn = document.createElement('button');
      verifyBtn.type = 'button';
      verifyBtn.className = 'p38-btn-secondary';
      verifyBtn.dataset.action = 'verify';
      verifyBtn.dataset.walletId = w.walletId;
      verifyBtn.textContent = 'Verify';
      verifyBtn.addEventListener('click', () => {
        openOneFileVerifyForWallet(w, verifyBtn);
      });
      btns.appendChild(verifyBtn);

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'p38-btn-danger';
      removeBtn.dataset.action = 'remove';
      removeBtn.dataset.walletId = w.walletId;
      removeBtn.textContent = 'Remove';
      removeBtn.addEventListener('click', () => {
        closeMultiWalletDialogs();
        lastDialogTriggerEl = removeBtn;
        pendingRemoveTargetId = w.walletId;
        pendingRemoveIsLast = state.wallets.length <= 1;
        if ($('remove-wallet-target-summary')) {
          $('remove-wallet-target-summary').textContent =
            `${w.label}${w.isActive ? ' (Active)' : ''} · ${describeVaultEnvelope(w.envelope)}`;
        }
        if ($('remove-last-wallet-guard')) $('remove-last-wallet-guard').hidden = !pendingRemoveIsLast;
        if ($('chk-confirm-remove-last-wallet')) $('chk-confirm-remove-last-wallet').checked = false;
        if ($('btn-confirm-remove-wallet')) $('btn-confirm-remove-wallet').disabled = pendingRemoveIsLast;
        if ($('remove-wallet-error')) $('remove-wallet-error').textContent = '';
        if ($('remove-wallet-dialog')) $('remove-wallet-dialog').hidden = false;
        (pendingRemoveIsLast ? $('chk-confirm-remove-last-wallet') : $('btn-cancel-remove-wallet'))?.focus?.();
      });
      btns.appendChild(removeBtn);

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
wirePasswordToggle('btn-toggle-restore-file-pass', 'restore-file-passphrase');

function setSetupChoiceTab(activeTabId) {
  state.restoreSelectionSeq += 1;
  invalidatePendingCandidates();
  for (const id of ['tab-restore-file', 'tab-restore-words', 'tab-restore-account']) {
    const el = $(id);
    if (el) el.setAttribute('aria-pressed', id === activeTabId ? 'true' : 'false');
  }
  if ($('restore-file-error')) $('restore-file-error').textContent = '';
  if ($('restore-words-error')) $('restore-words-error').textContent = '';
  if (activeTabId === 'tab-restore-file') {
    state.activeRestoreMethod = 'file';
    if ($('restore-panel')) $('restore-panel').hidden = false;
    if ($('restore-file-group')) $('restore-file-group').hidden = false;
    if ($('restore-words-group')) $('restore-words-group').hidden = true;
    if ($('quick-import-panel')) $('quick-import-panel').hidden = true;
    if ($('setup-new-passphrase-row')) $('setup-new-passphrase-row').hidden = true;
    if ($('restore-input')) $('restore-input').value = '';
    if ($('wallet-passphrase')) $('wallet-passphrase').value = '';
    if ($('wallet-passphrase-confirm')) $('wallet-passphrase-confirm').value = '';
    $('restore-backup-file')?.focus?.();
  } else if (activeTabId === 'tab-restore-words') {
    state.activeRestoreMethod = 'words';
    if ($('restore-panel')) $('restore-panel').hidden = false;
    if ($('restore-file-group')) $('restore-file-group').hidden = true;
    if ($('restore-words-group')) $('restore-words-group').hidden = false;
    if ($('quick-import-panel')) $('quick-import-panel').hidden = true;
    if ($('setup-new-passphrase-row')) $('setup-new-passphrase-row').hidden = false;
    if ($('restore-backup-file')) {
      $('restore-backup-file').value = '';
      if (Array.isArray($('restore-backup-file').files)) $('restore-backup-file').files = [];
    }
    if ($('restore-file-passphrase')) $('restore-file-passphrase').value = '';
    if ($('restore-file-context')) $('restore-file-context').hidden = true;
    $('restore-input')?.focus?.();
  } else {
    state.activeRestoreMethod = 'account';
    if ($('quick-import-panel')) $('quick-import-panel').hidden = false;
    if ($('restore-panel')) $('restore-panel').hidden = true;
    if ($('setup-new-passphrase-row')) $('setup-new-passphrase-row').hidden = false;
    if ($('restore-backup-file')) {
      $('restore-backup-file').value = '';
      if (Array.isArray($('restore-backup-file').files)) $('restore-backup-file').files = [];
    }
    if ($('restore-file-passphrase')) $('restore-file-passphrase').value = '';
    if ($('restore-file-context')) $('restore-file-context').hidden = true;
    if ($('restore-input')) $('restore-input').value = '';
    $('quick-import-export-file')?.focus?.();
  }
}

$('tab-restore-file')?.addEventListener('click', () => setSetupChoiceTab('tab-restore-file'));
$('tab-restore-words')?.addEventListener('click', () => setSetupChoiceTab('tab-restore-words'));
$('tab-restore-account')?.addEventListener('click', () => setSetupChoiceTab('tab-restore-account'));

$('btn-lock-during-authority')?.addEventListener('click', () => {
  lockWalletSession('Locked while authority check pending');
});

$('btn-pending-toggle-setup')?.addEventListener('click', () => {
  const secSetup = $('section-setup');
  if (secSetup) secSetup.hidden = !secSetup.hidden;
});

$('btn-pending-verify-file')?.addEventListener('click', () => {
  openOneFileVerifyForWallet(state.activeWalletRecord, $('btn-pending-verify-file'));
});

$('btn-retry-authority')?.addEventListener('click', async () => {
  const btn = $('btn-retry-authority');
  const statusEl = $('authority-pending-status');
  const opEpoch = state.sessionEpoch;
  const targetWalletId = state.activeWalletId;
  const activeEnv = state.envelope;
  const meta = activeEnv?.publicMetadata;
  if (!state.unlockedPayload || !activeEnv || !meta?.dedicatedAccountAddress) return;
  if (btn) {
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
    btn.textContent = 'Checking chain authority…';
  }
  if (statusEl) {
    statusEl.className = 'wallet-status';
    statusEl.textContent = '';
  }
  try {
    const liveState = await walletRegistry.getState();
    if (opEpoch !== state.sessionEpoch || liveState.activeWalletId !== targetWalletId) return;
    const authRes = await fetchOnChainAccountAuthority(meta.network, meta.dedicatedAccountAddress);
    if (opEpoch !== state.sessionEpoch) return;
    if (authRes.status === 'not_found') {
      throw new Error(authRes.error);
    }
    if (authRes.status !== 'ok' || !authRes.onChainAccountInfo) {
      throw new Error(authRes.error || 'Current network authority check is still unavailable.');
    }
    const thresholdCheck = checkCredentialPublicKeysThreshold(
      authRes.onChainAccountInfo,
      meta.dedicatedPublicKeyHex,
    );
    if (!thresholdCheck.ok) {
      throw new Error(`${thresholdCheck.code}: ${thresholdCheck.error}`);
    }
    const readiness = getActiveWalletReadiness();
    const existingRec = readiness.badge.record;
    if (!existingRec?.fileSha256Hex) {
      throw new Error('BACKUP_FILE_REQUIRED: Select and verify your exact .aos-vault.json backup file to complete verification.');
    }
    const nowIso = new Date().toISOString();
    const upgradedRecord = {
      ...existingRec,
      walletId: targetWalletId,
      recordKey: `${targetWalletId}:${existingRec.fileSha256Hex}`,
      verifiedAt: nowIso,
      authorityCheckedAt: nowIso,
      verificationStatus: 'verified_full',
      authorityStatus: 'confirmed',
      authorityPendingReason: '',
      source: 'exact_file_sha256_and_chain_authority',
    };
    await walletRegistry.saveBackupVerification(upgradedRecord, {
      walletId: targetWalletId,
      expectedRegistryRevision: liveState.registryRevision,
    });
    await reloadAuthoritativeWalletState();
    if (opEpoch !== state.sessionEpoch) return;
    notifySiblingTabsVaultCommitted(vaultRevisionKey(state.envelope), {
      type: 'WALLET_REGISTRY_UPDATED',
      walletId: targetWalletId,
      registryRevision: state.registryRevision,
    });
    renderStateUi();
    syncPhase38Chrome();
    setStatus(
      'active-status',
      `✓ Live ${upgradedRecord.network} 1/1 account authority confirmed for exact backup SHA-256 ${upgradedRecord.fileSha256Hex.slice(0, 12)}…!`,
    );
    notifyLauncher('WALLET_UNLOCKED', {
      publicMetadata: {
        ...state.envelope.publicMetadata,
        backupVerified: true,
      },
    });
  } catch (err) {
    if (opEpoch !== state.sessionEpoch) return;
    const msg = err instanceof Error ? err.message : String(err);
    if (statusEl) {
      statusEl.className = 'wallet-status is-err';
      statusEl.textContent = msg;
    }
    if ($('pending-authority-reason')) $('pending-authority-reason').textContent = msg;
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.removeAttribute('aria-busy');
      btn.textContent = 'Retry chain authority check';
    }
  }
});

$('btn-add-separate-wallet')?.addEventListener('click', () => {
  closeMultiWalletDialogs();
  state.addSeparateMode = true;
  if ($('section-setup')) $('section-setup').hidden = false;
  if ($('add-separate-mode-banner')) $('add-separate-mode-banner').hidden = false;
  setSetupChoiceTab('tab-restore-file');
  if ($('wallet-label-input')) $('wallet-label-input').value = '';
  setStatus('setup-status', 'Adding a separate named wallet — your existing active wallet stays untouched.');
  $('section-setup')?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
  $('wallet-label-input')?.focus?.();
});

$('btn-cancel-add-separate')?.addEventListener('click', () => {
  // Cancel reads and authority lookups even before a candidate or a write exists.
  state.restoreSelectionSeq += 1;
  state.addSeparateMode = false;
  if ($('add-separate-mode-banner')) $('add-separate-mode-banner').hidden = true;
  if (state.stagedCandidate?.addSeparate) {
    state.sessionEpoch += 1;
    invalidatePendingCandidates();
  }
  if (state.pendingRestoreCandidate) {
    invalidatePendingCandidates();
  }
  clearSensitiveUiState();
  setStatus('setup-status', 'Cancelled adding a separate wallet. Existing saved wallet remains unchanged.');
  renderStateUi();
  syncPhase38Chrome();
});

$('chk-confirm-remove-last-wallet')?.addEventListener('change', (e) => {
  if ($('btn-confirm-remove-wallet') && pendingRemoveIsLast) {
    $('btn-confirm-remove-wallet').disabled = !Boolean(e.target?.checked);
  }
});

$('btn-confirm-rename-wallet')?.addEventListener('click', async () => {
  const btn = $('btn-confirm-rename-wallet');
  const input = $('rename-wallet-input');
  const errEl = $('rename-wallet-error');
  const newLabel = (input?.value || '').trim();
  if (!pendingRenameTargetId) return;
  if (!newLabel) {
    if (errEl) errEl.textContent = 'Enter a non-empty wallet name.';
    input?.focus?.();
    return;
  }
  if (btn) btn.disabled = true;
  try {
    const updated = await walletRegistry.renameWallet(pendingRenameTargetId, newLabel, {
      expectedRegistryRevision: state.registryRevision,
    });
    await reloadAuthoritativeWalletState();
    notifySiblingTabsVaultCommitted(vaultRevisionKey(state.envelope), {
      type: 'WALLET_REGISTRY_UPDATED',
      walletId: updated.walletId,
      registryRevision: state.registryRevision,
    });
    closeMultiWalletDialogs();
    setStatus('multi-wallet-status', `✓ Renamed wallet to "${updated.label}".`);
    renderStateUi();
    syncPhase38Chrome();
  } catch (err) {
    if (errEl) errEl.textContent = err instanceof Error ? err.message : String(err);
  } finally {
    if (btn) btn.disabled = false;
  }
});

$('btn-cancel-rename-wallet')?.addEventListener('click', () => {
  closeMultiWalletDialogs(true);
  setStatus('multi-wallet-status', 'Cancelled rename. Existing wallet name unchanged.');
});

$('btn-confirm-remove-wallet')?.addEventListener('click', async () => {
  const btn = $('btn-confirm-remove-wallet');
  const errEl = $('remove-wallet-error');
  if (!pendingRemoveTargetId) return;
  const confirmLast = Boolean($('chk-confirm-remove-last-wallet')?.checked);
  if (pendingRemoveIsLast && !confirmLast) {
    if (errEl) errEl.textContent = 'Confirm that your encrypted backup is saved before removing the last wallet.';
    $('chk-confirm-remove-last-wallet')?.focus?.();
    return;
  }
  if (btn) btn.disabled = true;
  try {
    const res = await walletRegistry.removeWallet(pendingRemoveTargetId, {
      confirmLastWallet: confirmLast,
      expectedRegistryRevision: state.registryRevision,
    });
    await reloadAuthoritativeWalletState();
    if (res.removedWasActive) {
      revokeSessionGrants();
      lockWalletSession('Active wallet removed');
    }
    notifySiblingTabsVaultCommitted(vaultRevisionKey(state.envelope), {
      type: res.removedWasActive ? 'ACTIVE_WALLET_SWITCHED' : 'WALLET_REGISTRY_UPDATED',
      walletId: res.activeWalletId || '',
      previousWalletId: res.removedWalletId,
      registryRevision: res.registryRevision,
    });
    closeMultiWalletDialogs();
    setStatus(
      'multi-wallet-status',
      res.remainingCount > 0
        ? `✓ Removed wallet. ${res.remainingCount} saved wallet(s) remaining.`
        : '✓ Removed last saved wallet from this browser.',
    );
    renderStateUi();
    syncPhase38Chrome();
    await refreshMultiWalletListUi();
  } catch (err) {
    if (errEl) errEl.textContent = err instanceof Error ? err.message : String(err);
  } finally {
    if (btn) btn.disabled = false;
  }
});

$('btn-cancel-remove-wallet')?.addEventListener('click', () => {
  closeMultiWalletDialogs(true);
  setStatus('multi-wallet-status', 'Cancelled removal. Existing saved wallet remains intact.');
});

$('btn-entry-have-backup')?.addEventListener('click', () => {
  if ($('section-setup')) $('section-setup').hidden = false;
  setSetupChoiceTab('tab-restore-file');
});

$('btn-entry-unlock-saved')?.addEventListener('click', () => {
  lastDialogTriggerEl = $('btn-entry-unlock-saved');
  if ($('unlock-single-panel')) $('unlock-single-panel').hidden = false;
  if ($('unlock-context-label')) {
    $('unlock-context-label').textContent =
      state.activeWalletRecord?.label || state.envelope?.publicMetadata?.walletLabel || 'Primary Agent Wallet';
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
  state.addSeparateMode = Boolean(state.envelope);
  if ($('section-setup')) $('section-setup').hidden = false;
  if ($('add-separate-mode-banner')) $('add-separate-mode-banner').hidden = !state.addSeparateMode;
  setSetupChoiceTab('tab-restore-file');
});

$('btn-unlock-single-cancel')?.addEventListener('click', () => {
  // Cancel any in-flight PBKDF2 unlock so delayed completion can never reopen the wallet!
  state.activeUnlockOpId += 1;
  state.sessionEpoch += 1;
  if ($('unlock-single-panel')) $('unlock-single-panel').hidden = true;
  if ($('unlock-passphrase-input')) $('unlock-passphrase-input').value = '';
  if ($('unlock-single-error')) $('unlock-single-error').textContent = '';
  restoreDialogTriggerFocus();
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
    const ok = await unlockSavedVaultWithPassphrase(pass);
    if (ok && state.unlockedPayload) {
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

$('btn-open-one-file-verify')?.addEventListener('click', () => openOneFileVerifyForWallet(state.activeWalletRecord, $('btn-open-one-file-verify')));
$('btn-unlock-single-verify')?.addEventListener('click', () => openOneFileVerifyForWallet(state.activeWalletRecord, $('btn-unlock-single-verify')));
$('btn-active-verify-backup')?.addEventListener('click', () => openOneFileVerifyForWallet(state.activeWalletRecord, $('btn-active-verify-backup')));
$('btn-one-file-verify-close')?.addEventListener('click', () => {
  if ($('one-file-verify-panel')) $('one-file-verify-panel').hidden = true;
  if ($('one-file-verify-pass')) $('one-file-verify-pass').value = '';
  state.verifyTargetWalletId = '';
  restoreDialogTriggerFocus();
});

$('btn-one-file-verify-run')?.addEventListener('click', async () => {
  const btn = $('btn-one-file-verify-run');
  const fileEl = $('one-file-verify-input');
  const passEl = $('one-file-verify-pass');
  const statusEl = $('one-file-verify-status');
  const file = fileEl?.files?.[0];
  const pass = passEl?.value || '';
  if (!file) {
    if (statusEl) {
      statusEl.className = 'wallet-status is-err';
      statusEl.textContent = 'Select a .aos-vault.json backup file first.';
    }
    return;
  }
  if (!pass) {
    if (statusEl) {
      statusEl.className = 'wallet-status is-err';
      statusEl.textContent = 'Enter the backup passphrase to verify.';
    }
    passEl?.focus?.();
    return;
  }
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Verifying…';
  }
  try {
    const liveState = await walletRegistry.getState();
    const targetWallet =
      (state.verifyTargetWalletId && liveState.wallets.find((w) => w.walletId === state.verifyTargetWalletId)) ||
      liveState.activeWallet ||
      null;
    const rawBackupBytes = await readBackupFileBytes(file);
    let parsedPreview;
    try {
      parsedPreview = JSON.parse(decodeBackupFile(rawBackupBytes));
    } catch {
      throw new Error('INVALID_BACKUP_JSON: Selected file is not valid JSON.');
    }
    const targetEnv = targetWallet?.envelope || null;
    const expectedNetwork = targetEnv?.publicMetadata?.network || parsedPreview?.publicMetadata?.network || null;
    const dedicatedAddr =
      targetEnv?.publicMetadata?.dedicatedAccountAddress || parsedPreview?.publicMetadata?.dedicatedAccountAddress || '';
    const isFinalized =
      (targetEnv?.publicMetadata?.accountStatus || parsedPreview?.publicMetadata?.accountStatus) === 'confirmed';

    let onChainAccountInfo = null;
    let authorityCheckError = '';
    if (isFinalized && dedicatedAddr && expectedNetwork) {
      const authRes = await fetchOnChainAccountAuthority(expectedNetwork, dedicatedAddr);
      if (authRes.status === 'not_found') {
        throw new Error(authRes.error);
      }
      if (authRes.status === 'ok') {
        onChainAccountInfo = authRes.onChainAccountInfo;
      } else {
        authorityCheckError = authRes.error;
      }
    }

    const fileSha256Hex = await computeBackupFileDigestHex(rawBackupBytes);
    const priorExactRecord = await walletRegistry.getBackupVerification(
      fileSha256Hex,
      targetWallet?.walletId || '',
    );
    const res = await verifyBackupFileFullMatch({
      rawBackupBytes,
      passphrase: pass,
      activeEnvelope: targetEnv,
      walletId: targetWallet?.walletId || '',
      expectedNetwork,
      onChainAccountInfo,
      authorityCheckError,
    });
    await walletRegistry.saveBackupVerification(res.verificationRecord, {
      walletId: targetWallet?.walletId || '',
      expectedRegistryRevision: liveState.registryRevision,
    });
    const persistedExact = await walletRegistry.getBackupVerification(
      res.fileSha256Hex,
      targetWallet?.walletId || '',
    );
    if (!persistedExact || persistedExact.fileSha256Hex !== res.fileSha256Hex) {
      throw new Error('BACKUP_VERIFICATION_PERSIST_CHECK_FAILED: Could not read back exact-file verification record.');
    }
    await reloadAuthoritativeWalletState();
    notifySiblingTabsVaultCommitted(vaultRevisionKey(state.envelope), {
      type: 'WALLET_REGISTRY_UPDATED',
      walletId: targetWallet?.walletId || '',
      registryRevision: state.registryRevision,
    });
    const priorHint = priorExactRecord ? ' (previously checked file re-confirmed)' : '';
    if (statusEl) {
      statusEl.className = 'wallet-status';
      if (persistedExact.verificationStatus === 'verified_full') {
        statusEl.textContent = res.legacyUnverifiedFlag
          ? `✓ Verified (exact file SHA-256 ${persistedExact.fileSha256Hex.slice(0, 12)}… + live ${persistedExact.network} account authority confirmed${priorHint}). Legacy backupVerified:false file verified intact without modifying your file.`
          : `✓ Verified (exact file SHA-256 ${persistedExact.fileSha256Hex.slice(0, 12)}… + live ${persistedExact.network} account authority confirmed${priorHint}).`;
      } else {
        statusEl.textContent = `⚠ Exact file SHA-256 ${persistedExact.fileSha256Hex.slice(0, 12)}… decrypted and matched ${targetWallet ? `"${targetWallet.label}"` : 'backup'}${priorHint}, but live chain authority check is pending (${res.authorityPendingReason}).`;
      }
    }
    if (passEl) passEl.value = '';
    renderStateUi();
    syncPhase38Chrome();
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
              registryRevision: committed.registryRevision,
            }),
          );
          ch.close();
        }
      } catch {}
    });
    await reloadAuthoritativeWalletState();
    lockWalletSession('Switched active wallet');
    closeMultiWalletDialogs();
    setStatus('multi-wallet-status', `✓ Switched active wallet to ${res.wallet.label}. Unlock with its passphrase to continue.`);
    syncPhase38Chrome();
  } catch (err) {
    await reloadAuthoritativeWalletState().catch(() => {});
    setStatus('multi-wallet-status', err instanceof Error ? err.message : String(err), true);
    syncPhase38Chrome();
  } finally {
    if (btn) btn.disabled = false;
  }
});

$('btn-cancel-switch-wallet')?.addEventListener('click', () => {
  walletRegistry.cancelStagedSwitch();
  closeMultiWalletDialogs(true);
  setStatus('multi-wallet-status', 'Cancelled wallet switch. Active wallet and session grants remain unchanged.');
});

window.addEventListener('keydown', (e) => {
  if (e?.key !== 'Escape') return;
  if ($('staged-switch-dialog') && !$('staged-switch-dialog').hidden) {
    $('btn-cancel-switch-wallet')?.click?.();
  } else if ($('rename-wallet-dialog') && !$('rename-wallet-dialog').hidden) {
    $('btn-cancel-rename-wallet')?.click?.();
  } else if ($('remove-wallet-dialog') && !$('remove-wallet-dialog').hidden) {
    $('btn-cancel-remove-wallet')?.click?.();
  } else if ($('one-file-verify-panel') && !$('one-file-verify-panel').hidden) {
    $('btn-one-file-verify-close')?.click?.();
  } else if ($('unlock-single-panel') && !$('unlock-single-panel').hidden) {
    $('btn-unlock-single-cancel')?.click?.();
  }
});

$('btn-resume-launch-handoff')?.addEventListener('click', () => {
  let rawResume = null;
  let validResume = null;
  try {
    rawResume = globalThis.sessionStorage?.getItem(RESUME_SESSION_KEY) || null;
    if (rawResume) {
      validResume = parseMobileResumeState(rawResume, state.allowedLauncherOrigins);
    }
  } catch {
    validResume = null;
  }
  const expired = Boolean(state.handoffExpired || (rawResume && !validResume));
  if (expired) {
    try { globalThis.sessionStorage?.removeItem(RESUME_SESSION_KEY); } catch {}
  }
  const targetOrigin =
    (validResume?.launcherOrigin && isAllowedLauncherOrigin(validResume.launcherOrigin, state.allowedLauncherOrigins)
      ? validResume.launcherOrigin
      : state.launcherOrigin && isAllowedLauncherOrigin(state.launcherOrigin, state.allowedLauncherOrigins)
        ? state.launcherOrigin
        : 'https://agent-os-protocol.com');
  // Strictly secret-free return URL (zero passphrases, keys, nonces, or session tokens in query params!)
  const qs = new URLSearchParams({
    walletResume: expired ? 'expired' : 'ready',
  });
  const net = validResume?.network || state.envelope?.publicMetadata?.network || '';
  if (!expired && (net === 'ccd:mainnet' || net === 'ccd:testnet')) {
    qs.set('network', net);
  }
  window.location.assign(`${targetOrigin}/launch/?${qs.toString()}`);
});

$('btn-dismiss-resume')?.addEventListener('click', () => {
  try { globalThis.sessionStorage?.removeItem(RESUME_SESSION_KEY); } catch {}
  if ($('handoff-recovery-panel')) $('handoff-recovery-panel').hidden = true;
});

void boot().then(() => syncPhase38Chrome());
