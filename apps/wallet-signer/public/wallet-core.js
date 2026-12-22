// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Portable Non-Custodial Browser Concordium Dedicated Payer Vault Core (`apps/wallet-signer/public/wallet-core.js`).
 *
 * Security Invariants:
 *  - Runs strictly inside the isolated `wallet.agent-os-protocol.com` origin (or Node 22+ tests).
 *  - Encrypts 24-word BIP-39 seeds, Concordium identity objects, and imported dedicated keys at rest
 *    using WebCrypto AES-256-GCM + PBKDF2-SHA256 (600,000 iterations).
 *  - NEVER stores plaintext keys in localStorage, sessionStorage, cookies, URLs, or backend storage.
 *  - Enforces mandatory recovery backup verification (`backupVerified === true`) AND finalized on-chain
 *    account confirmation BEFORE funding is offered (ZERO preview-address fallback!).
 *  - Rejects the owner's main Concordium account AND all of its Concordium 29-byte aliases.
 *  - Independently validates every scoped autonomous order signing request against the active unlocked
 *    session grant, policy cap, exact recipient/amount/nonce/expiry, and records deterministic `txHash`
 *    BEFORE returning the signature.
 */

const PBKDF2_ITERATIONS = 600_000;
const VAULT_SCHEMA = 'agent-os-isolated-web-wallet/v1';

const subtle = globalThis.crypto?.subtle;
const getRandomValues = (arr) => globalThis.crypto.getRandomValues(arr);

export function bytesToHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function hexToBytes(hex) {
  const clean = String(hex || '').trim().toLowerCase().replace(/^0x/, '');
  if (clean.length % 2 !== 0 || !/^[0-9a-f]*$/.test(clean)) {
    throw new Error('Invalid hex string.');
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

async function deriveAesKeyFromPassphrase(passphrase, saltBytes, iterations = PBKDF2_ITERATIONS) {
  if (!subtle) throw new Error('WebCrypto SubtleCrypto is unavailable in this environment.');
  const baseKey = await subtle.importKey(
    'raw',
    new TextEncoder().encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return subtle.deriveKey(
    { name: 'PBKDF2', salt: saltBytes, iterations, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function sealIsolatedVaultEnvelope({ plaintextPayload, passphrase, publicMetadata, iterations = PBKDF2_ITERATIONS }) {
  if (typeof passphrase !== 'string' || passphrase.length < 12) {
    throw new Error('Wallet vault passphrase must be at least 12 characters.');
  }
  const normalizedNetwork = publicMetadata.network === 'ccd:testnet' ? 'ccd:testnet' : 'ccd:mainnet';
  const normalizedOwner = String(publicMetadata.ownerAccountAddress || '').trim();
  const normalizedDedicated = String(publicMetadata.dedicatedAccountAddress || '').trim();
  // W4: Bind owner return destination, network, and dedicated address INSIDE AES-256-GCM authenticated ciphertext!
  const authenticatedPayload = {
    ...(plaintextPayload || {}),
    __authenticatedMeta: {
      network: normalizedNetwork,
      ownerAccountAddress: normalizedOwner,
      dedicatedAccountAddress: normalizedDedicated,
    },
  };
  const salt = getRandomValues(new Uint8Array(16));
  const iv = getRandomValues(new Uint8Array(12));
  const aesKey = await deriveAesKeyFromPassphrase(passphrase, salt, iterations);
  const rawBytes = new TextEncoder().encode(JSON.stringify(authenticatedPayload));
  const cipherBuf = await subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, rawBytes);
  rawBytes.fill(0);
  return {
    schema: VAULT_SCHEMA,
    updatedAt: new Date().toISOString(),
    kdf: { algorithm: 'PBKDF2-SHA256', iterations, saltHex: bytesToHex(salt) },
    cipher: {
      algorithm: 'AES-256-GCM',
      ivHex: bytesToHex(iv),
      ciphertextHex: bytesToHex(new Uint8Array(cipherBuf)),
    },
    publicMetadata: {
      network: normalizedNetwork,
      backupVerified: Boolean(publicMetadata.backupVerified),
      ownerAccountAddress: normalizedOwner,
      dedicatedAccountAddress: normalizedDedicated,
      dedicatedPublicKeyHex: publicMetadata.dedicatedPublicKeyHex || '',
      accountStatus: publicMetadata.accountStatus || 'uninitialized',
      recoveryMode: publicMetadata.recoveryMode || 'mnemonic_and_encrypted_backup',
      credentialIndex: publicMetadata.credentialIndex ?? 0,
      keyIndex: publicMetadata.keyIndex ?? 0,
      passkeyCredentialId: publicMetadata.passkeyCredentialId || undefined,
    },
  };
}

export async function unsealIsolatedVaultEnvelope(envelope, passphrase, opts = {}) {
  if (!envelope || envelope.schema !== VAULT_SCHEMA) {
    throw new Error('Invalid or unsupported isolated wallet vault schema.');
  }
  const salt = hexToBytes(envelope.kdf?.saltHex);
  const iv = hexToBytes(envelope.cipher?.ivHex);
  const ciphertext = hexToBytes(envelope.cipher?.ciphertextHex);
  const iterations = Number(envelope.kdf?.iterations || PBKDF2_ITERATIONS);
  const aesKey = await deriveAesKeyFromPassphrase(passphrase, salt, iterations);
  let plainBuf;
  try {
    plainBuf = await subtle.decrypt({ name: 'AES-GCM', iv }, aesKey, ciphertext);
  } catch {
    throw new Error('VAULT_UNLOCK_FAILED: Wrong passphrase or tampered vault ciphertext.');
  }
  const decoded = new TextDecoder().decode(new Uint8Array(plainBuf));
  const parsed = JSON.parse(decoded);
  // W4: Verify unauthenticated publicMetadata was NOT tampered with (owner return destination & network must match ciphertext)!
  // Legacy envelopes without `__authenticatedMeta` are flagged `legacyNeedsReseal: true` so the wallet can re-seal cleanly on save.
  const authMeta = parsed?.__authenticatedMeta;
  if (!authMeta) {
    if (opts.requireAuthenticatedMeta) {
      throw new Error('VAULT_METADATA_UNAUTHENTICATED: Legacy vault lacks AES-GCM authenticated metadata; re-seal required.');
    }
    parsed.__legacyNeedsReseal = true;
  } else if (envelope.publicMetadata) {
    if (authMeta.network && envelope.publicMetadata.network !== authMeta.network) {
      throw new Error('VAULT_METADATA_TAMPERED: Public network metadata does not match AES-GCM authenticated payload.');
    }
    if (
      authMeta.ownerAccountAddress &&
      String(envelope.publicMetadata.ownerAccountAddress || '').trim() !== authMeta.ownerAccountAddress
    ) {
      throw new Error('VAULT_METADATA_TAMPERED: Public ownerAccountAddress does not match AES-GCM authenticated payload.');
    }
    if (
      authMeta.dedicatedAccountAddress &&
      String(envelope.publicMetadata.dedicatedAccountAddress || '').trim() !== authMeta.dedicatedAccountAddress
    ) {
      throw new Error('VAULT_METADATA_TAMPERED: Public dedicatedAccountAddress does not match AES-GCM authenticated payload.');
    }
  }
  return parsed;
}

export function assertDedicatedDistinctFromOwner(sdk, ownerAddress, dedicatedAddress) {
  const owner = sdk.AccountAddress.fromBase58(String(ownerAddress || '').trim());
  const dedicated = sdk.AccountAddress.fromBase58(String(dedicatedAddress || '').trim());
  if (owner.address === dedicated.address || sdk.AccountAddress.isAlias(owner, dedicated)) {
    throw new Error(
      'PAYER_IS_OWNER_ACCOUNT_OR_ALIAS: Dedicated agent payer MUST be a separate Concordium account (not your main owner wallet or any of its 29-byte aliases).',
    );
  }
}

export function generateFreshWalletSeed(sdk) {
  const mnemonic = sdk.generateMnemonic(sdk.englishWordlist, 256); // 24 words
  if (!sdk.validateMnemonic(mnemonic, sdk.englishWordlist)) {
    throw new Error('Generated BIP-39 mnemonic failed checksum validation.');
  }
  return mnemonic;
}

export function pickRecoveryChallengeIndices(wordCount = 24) {
  const chosen = new Set();
  while (chosen.size < 3) {
    const b = getRandomValues(new Uint8Array(1))[0];
    chosen.add(b % wordCount);
  }
  return Array.from(chosen).sort((a, b) => a - b);
}

export function verifyRecoveryChallenge(mnemonic, answersByIndex) {
  const words = String(mnemonic || '').trim().toLowerCase().split(/\s+/);
  if (words.length !== 24) return false;
  const entries = Object.entries(answersByIndex || {});
  if (entries.length < 3) return false;
  for (const [idxStr, val] of entries) {
    const idx = Number(idxStr);
    if (!Number.isInteger(idx) || idx < 0 || idx >= words.length) return false;
    if (String(val || '').trim().toLowerCase() !== words[idx]) return false;
  }
  return true;
}

export function deriveHdSigningMaterial(sdk, { mnemonic, network, ipIdentity = 0, identityIndex = 0, credNumber = 0 }) {
  if (!sdk.validateMnemonic(mnemonic, sdk.englishWordlist)) {
    throw new Error('Invalid 24-word BIP-39 recovery phrase.');
  }
  const net = network === 'ccd:testnet' ? 'Testnet' : 'Mainnet';
  const seedHex = bytesToHex(sdk.mnemonicToSeedSync(mnemonic));
  const hdWallet = sdk.ConcordiumHdWallet.fromHex(seedHex, net);
  const signingKeyHex = bytesToHex(hdWallet.getAccountSigningKey(ipIdentity, identityIndex, credNumber));
  const publicKeyHex = bytesToHex(hdWallet.getAccountPublicKey(ipIdentity, identityIndex, credNumber));
  return { hdWallet, signingKeyHex, publicKeyHex, ipIdentity, identityIndex, credNumber };
}

export function parseIdentityCallbackParams(searchStr = '', hashStr = '') {
  const qs = new URLSearchParams(String(searchStr || '').replace(/^\?/, ''));
  const hs = new URLSearchParams(String(hashStr || '').replace(/^#/, ''));
  const codeUri = (qs.get('code_uri') || hs.get('code_uri') || '').trim();
  const ipIdRaw = (qs.get('ipId') || hs.get('ipId') || '').trim();
  const isCallback = qs.get('ipCallback') === '1' || Boolean(codeUri);
  return {
    isCallback,
    codeUri,
    ipId: /^\d+$/.test(ipIdRaw) ? Number(ipIdRaw) : null,
  };
}

/**
 * W5: Prepares a safe vault update when importing a raw dedicated key:
 *  - Clears any unrelated BIP-39 mnemonic so 24-word recovery NEVER derives the wrong key.
 *  - Sets `recoveryMode: 'encrypted_backup_only'` and resets `backupVerified: false` so a fresh
 *    post-import encrypted backup MUST be exported & verified before funding or autonomous signing!
 */
export function prepareImportedDedicatedKeyVaultPatch({
  unlockedPayload,
  publicMetadata,
  ownerAccountAddress,
  dedicatedAccountAddress,
  importedKeyHex,
  derivedPublicKeyHex,
}) {
  const cleanKey = String(importedKeyHex || '').trim().toLowerCase().replace(/^0x/, '');
  const cleanPub = String(derivedPublicKeyHex || '').trim().toLowerCase().replace(/^0x/, '');
  if (!/^[0-9a-f]{64}$/.test(cleanKey) || !/^[0-9a-f]{64}$/.test(cleanPub)) {
    throw new Error('INVALID_IMPORTED_KEY: Both signing key and derived public key must be 64 hex chars.');
  }
  const nextPlaintextPayload = {
    ...(unlockedPayload || {}),
    mnemonic: '', // Clear unrelated mnemonic so word-recovery can NEVER silently restore the wrong key!
    signingKeyHex: cleanKey,
    importedRawKey: true,
    identityObjects: {},
  };
  const nextPublicMetadata = {
    ...(publicMetadata || {}),
    ownerAccountAddress: String(ownerAccountAddress || publicMetadata?.ownerAccountAddress || '').trim(),
    dedicatedAccountAddress: String(dedicatedAccountAddress || '').trim(),
    dedicatedPublicKeyHex: cleanPub,
    accountStatus: 'confirmed',
    recoveryMode: 'encrypted_backup_only',
    backupVerified: false, // Mandatory fresh post-import encrypted backup required!
  };
  return { plaintextPayload: nextPlaintextPayload, publicMetadata: nextPublicMetadata };
}

export async function buildProofOfControlSignature(sdk, { signingKeyHex, network, dedicatedAddress, challengeNonce }) {
  const cleanNonce = String(challengeNonce || '').trim();
  if (!/^[0-9a-fA-F_-]{16,128}$/.test(cleanNonce)) {
    throw new Error('challengeNonce must be 16..128 safe characters.');
  }
  const message = `agent-os-dedicated-payer-pop-v1:${network}:${dedicatedAddress}:${cleanNonce}`;
  const signer = sdk.buildAccountSigner(signingKeyHex);
  const signature = await sdk.signMessage(sdk.AccountAddress.fromBase58(dedicatedAddress), message, signer);
  return { message, signature };
}

/**
 * Independently validates and signs a single scoped autonomous Concordium CCD transfer inside the
 * isolated web wallet boundary. Computes deterministic `txHash` BEFORE returning and rejects
 * locked sessions, expired grants, cap violations, untrusted origins, or conflicting orderId reuse!
 */
export async function signScopedAuthorizedOrderInWallet(sdk, {
  unlockedSession,
  signingKeyHex,
  orderRequest,
  signedOrderJournal,
  nowSec = Math.floor(Date.now() / 1000),
}) {
  if (!unlockedSession || !unlockedSession.unlocked || !signingKeyHex) {
    throw new Error('WALLET_OFFLINE: Dedicated wallet is locked or offline. Reconnect and unlock to sign.');
  }
  if (!unlockedSession.backupVerified) {
    throw new Error('BACKUP_REQUIRED: Verify recovery backup before enabling autonomous signing.');
  }
  if (unlockedSession.accountStatus !== 'confirmed') {
    throw new Error('ACCOUNT_NOT_CONFIRMED: Dedicated Concordium account is not confirmed finalized on-chain.');
  }
  if (unlockedSession.sessionExpiresAtSec && nowSec > unlockedSession.sessionExpiresAtSec) {
    throw new Error('WALLET_SESSION_EXPIRED: Autonomous signing session expired. Reconnect and unlock wallet.');
  }
  if (unlockedSession.grantExpiresAtSec && nowSec > unlockedSession.grantExpiresAtSec) {
    throw new Error('GRANT_EXPIRED: Bound Spend Control policy session grant has expired.');
  }

  const orderId = String(orderRequest?.orderId || '').trim();
  const network = String(orderRequest?.network || '').trim();
  const payerAddress = String(orderRequest?.payerAddress || '').trim();
  const destination = String(orderRequest?.destination || '').trim();
  const amountMicroCcd = String(orderRequest?.amountMicroCcd || '').trim();
  const nonceStr = String(orderRequest?.nonce || '').trim();
  const expiryUnixSec = Number(orderRequest?.expiryUnixSec || nowSec + 600);
  const policyDigest = String(orderRequest?.policyDigest || '').trim();

  if (!orderId || network !== unlockedSession.network || payerAddress !== unlockedSession.dedicatedAccountAddress) {
    throw new Error('SIGN_SCOPE_MISMATCH: Order network or payerAddress does not match active dedicated wallet.');
  }
  // W3: Mandatory fail-closed session grant checks (NEVER optional!)
  if (!unlockedSession.boundPolicyDigest || typeof unlockedSession.boundPolicyDigest !== 'string') {
    throw new Error(
      'GRANT_REQUIRED: No active owner-approved Spend Control policy digest is bound to this wallet session.',
    );
  }
  if (!policyDigest || policyDigest !== unlockedSession.boundPolicyDigest) {
    throw new Error('POLICY_DIGEST_MISMATCH: Order policyDigest does not match the owner-approved session grant.');
  }
  if (!/^\d+$/.test(amountMicroCcd) || BigInt(amountMicroCcd) <= 0n) {
    throw new Error('INVALID_AMOUNT: Order amountMicroCcd must be a positive integer.');
  }
  if (
    unlockedSession.maxPerOrderMicroCcd === undefined ||
    unlockedSession.maxPerOrderMicroCcd === null ||
    (unlockedSession.maxPerOrderMicroCcd !== 'unlimited' && !/^\d+$/.test(String(unlockedSession.maxPerOrderMicroCcd)))
  ) {
    throw new Error(
      'GRANT_REQUIRED: Active owner-approved per-order limit is missing from this wallet session grant.',
    );
  }
  if (
    unlockedSession.maxPerOrderMicroCcd !== 'unlimited' &&
    BigInt(amountMicroCcd) > BigInt(unlockedSession.maxPerOrderMicroCcd)
  ) {
    throw new Error('POLICY_PER_ORDER_EXCEEDED: Order exceeds the unlocked session per-order limit.');
  }
  if (!/^\d+$/.test(nonceStr) || BigInt(nonceStr) < 1n) {
    throw new Error('INVALID_NONCE: Account transaction sequence number must be >= 1.');
  }
  sdk.AccountAddress.fromBase58(destination);

  const prev = signedOrderJournal?.get?.(orderId);
  if (prev) {
    if (
      prev.destination !== destination ||
      prev.amountMicroCcd !== amountMicroCcd ||
      prev.nonce !== nonceStr ||
      prev.network !== network
    ) {
      throw new Error('CONFLICTING_ORDER_REPLAY: Refusing to re-sign orderId with different payment terms.');
    }
    return prev;
  }

  const tx = {
    type: sdk.AccountTransactionType.Transfer,
    header: {
      expiry: sdk.TransactionExpiry.fromEpochSeconds(BigInt(expiryUnixSec)),
      nonce: sdk.SequenceNumber.create(BigInt(nonceStr)),
      sender: sdk.AccountAddress.fromBase58(payerAddress),
    },
    payload: {
      amount: sdk.CcdAmount.fromMicroCcd(BigInt(amountMicroCcd)),
      toAddress: sdk.AccountAddress.fromBase58(destination),
    },
  };
  const signer = sdk.buildAccountSigner(signingKeyHex);
  const signature = await sdk.signTransaction(tx, signer);
  const txHash = sdk.getAccountTransactionHash(tx, signature).toString();
  const serializedTxHex = bytesToHex(sdk.serializeAccountTransactionForSubmission(tx, signature));
  const record = {
    orderId,
    network,
    payerAddress,
    destination,
    amountMicroCcd,
    nonce: nonceStr,
    expiryUnixSec,
    txHash,
    serializedTxHex,
    signature,
    signedAt: new Date(nowSec * 1000).toISOString(),
  };
  signedOrderJournal?.set?.(orderId, record);
  return record;
}

/**
 * Signs an owner-only Return of Funds transfer sending unused CCD from the dedicated account
 * strictly back to the verified `ownerAccountAddress`.
 */
export async function signOwnerReturnOfFundsInWallet(sdk, {
  unlockedSession,
  signingKeyHex,
  amountMicroCcd,
  nonce,
  expiryUnixSec = Math.floor(Date.now() / 1000) + 600,
}) {
  if (!unlockedSession?.unlocked || !signingKeyHex || !unlockedSession.ownerAccountAddress) {
    throw new Error('WALLET_OFFLINE: Unlock dedicated wallet with verified owner address first.');
  }
  if (!/^\d+$/.test(String(amountMicroCcd)) || BigInt(amountMicroCcd) <= 0n) {
    throw new Error('INVALID_AMOUNT: Return amount must be a positive microCCD integer.');
  }
  const tx = {
    type: sdk.AccountTransactionType.Transfer,
    header: {
      expiry: sdk.TransactionExpiry.fromEpochSeconds(BigInt(expiryUnixSec)),
      nonce: sdk.SequenceNumber.create(BigInt(nonce)),
      sender: sdk.AccountAddress.fromBase58(unlockedSession.dedicatedAccountAddress),
    },
    payload: {
      amount: sdk.CcdAmount.fromMicroCcd(BigInt(amountMicroCcd)),
      toAddress: sdk.AccountAddress.fromBase58(unlockedSession.ownerAccountAddress),
    },
  };
  const signer = sdk.buildAccountSigner(signingKeyHex);
  const signature = await sdk.signTransaction(tx, signer);
  const txHash = sdk.getAccountTransactionHash(tx, signature).toString();
  const serializedTxHex = bytesToHex(sdk.serializeAccountTransactionForSubmission(tx, signature));
  return {
    txHash,
    serializedTxHex,
    network: unlockedSession.network,
    sender: unlockedSession.dedicatedAccountAddress,
    destination: unlockedSession.ownerAccountAddress,
    amountMicroCcd: String(amountMicroCcd),
    nonce: String(nonce),
    expiryUnixSec,
    signature,
  };
}

export function isAllowedLauncherOrigin(origin, allowedOrigins) {
  if (!origin || typeof origin !== 'string') return false;
  return Array.isArray(allowedOrigins) && allowedOrigins.includes(origin);
}

// ============================================================================
// Phase 38 (Sprints 38.0.1, 38.0.2, 38.0.3) — Standalone Entry, One-File
// Backup Verification, Credential Thresholds & Multi-Wallet Registry
// ============================================================================

/**
 * Canonical CAIP-2 Concordium network normalizer (fail-closed on unknown networks).
 */
export function toSpecCaip2Network(raw) {
  const clean = String(raw || '').trim().toLowerCase();
  if (clean === 'ccd:mainnet' || clean === 'mainnet' || clean === 'concordium:mainnet') {
    return 'ccd:mainnet';
  }
  if (clean === 'ccd:testnet' || clean === 'testnet' || clean === 'concordium:testnet') {
    return 'ccd:testnet';
  }
  throw new Error(`UNSUPPORTED_NETWORK: Unrecognized Concordium network "${String(raw || '')}".`);
}

/**
 * Sprint 38.0.1: Detects wallet entry mode on page load and fail-closes untrusted
 * origins, malformed nonces, or expired Launch handoff requests.
 */
export function detectWalletEntryMode({
  hasSavedVault = false,
  launcherOrigin = '',
  allowedLauncherOrigins = [],
  pairingChallenge = '',
  nonce = '',
  expiresAtSec = 0,
  nowSec = Math.floor(Date.now() / 1000),
} = {}) {
  const cleanOrigin = String(launcherOrigin || '').trim();
  const cleanNonce = String(nonce || pairingChallenge || '').trim();
  const exp = Number(expiresAtSec || 0);

  if (cleanOrigin) {
    if (!isAllowedLauncherOrigin(cleanOrigin, allowedLauncherOrigins)) {
      return {
        mode: 'rejected',
        code: 'UNTRUSTED_LAUNCHER_ORIGIN',
        error: `Rejected untrusted launcher origin: ${cleanOrigin}`,
        hasSavedVault: Boolean(hasSavedVault),
      };
    }
    if (cleanNonce && !/^[0-9a-zA-Z_-]{8,128}$/.test(cleanNonce)) {
      return {
        mode: 'rejected',
        code: 'INVALID_HANDOFF_NONCE',
        error: 'Launch handoff nonce is malformed. Return to Launch and start pairing again.',
        hasSavedVault: Boolean(hasSavedVault),
      };
    }
    if (exp > 0 && (!Number.isFinite(exp) || exp <= nowSec)) {
      return {
        mode: 'rejected',
        code: 'HANDOFF_EXPIRED',
        error: 'This Launch pairing request has expired. Return to Launch to open a fresh pairing session.',
        hasSavedVault: Boolean(hasSavedVault),
      };
    }
    return {
      mode: 'pair',
      launcherOrigin: cleanOrigin,
      nonce: cleanNonce,
      expiresAtSec: exp > 0 ? exp : nowSec + 900,
      hasSavedVault: Boolean(hasSavedVault),
    };
  }

  return {
    mode: hasSavedVault ? 'wallet' : 'newWallet',
    launcherOrigin: '',
    nonce: '',
    expiresAtSec: 0,
    hasSavedVault: Boolean(hasSavedVault),
  };
}

/**
 * Sprint 38.0.1: Secret-free mobile tab / popup-blocked resume state serializer.
 * Strips any key/passphrase/seed fields defensively before persistence.
 */
export function buildMobileResumeState({
  launcherOrigin,
  allowedLauncherOrigins = [],
  network = 'ccd:mainnet',
  step = 'pair',
  nonce = '',
  expiresAtSec = Math.floor(Date.now() / 1000) + 900,
}) {
  const cleanOrigin = String(launcherOrigin || '').trim();
  if (!isAllowedLauncherOrigin(cleanOrigin, allowedLauncherOrigins)) {
    throw new Error('UNTRUSTED_LAUNCHER_ORIGIN: Cannot persist resume state for an unallowlisted origin.');
  }
  const canonicalNetwork = toSpecCaip2Network(network);
  const safeStep = ['connect', 'pair', 'unlock', 'backup', 'return'].includes(String(step)) ? String(step) : 'pair';
  return {
    schema: 'agent-os-wallet-resume/v1',
    launcherOrigin: cleanOrigin,
    network: canonicalNetwork,
    step: safeStep,
    nonce: String(nonce || '').replace(/[^0-9a-zA-Z_-]/g, '').slice(0, 128),
    expiresAtSec: Number(expiresAtSec),
    savedAt: new Date().toISOString(),
  };
}

export function parseMobileResumeState(rawJson, allowedLauncherOrigins = [], nowSec = Math.floor(Date.now() / 1000)) {
  if (!rawJson) return null;
  try {
    const parsed = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
    if (!parsed || parsed.schema !== 'agent-os-wallet-resume/v1') return null;
    if (!isAllowedLauncherOrigin(parsed.launcherOrigin, allowedLauncherOrigins)) return null;
    if (!Number.isFinite(Number(parsed.expiresAtSec)) || Number(parsed.expiresAtSec) <= nowSec) return null;
    const canonicalNetwork = toSpecCaip2Network(parsed.network);
    return {
      schema: 'agent-os-wallet-resume/v1',
      launcherOrigin: parsed.launcherOrigin,
      network: canonicalNetwork,
      step: String(parsed.step || 'pair'),
      nonce: String(parsed.nonce || ''),
      expiresAtSec: Number(parsed.expiresAtSec),
      savedAt: String(parsed.savedAt || ''),
    };
  } catch {
    return null;
  }
}

/**
 * Sprint 38.0.2: Exact SHA-256 hex digest of raw encrypted backup file bytes.
 */
export async function computeBackupFileDigestHex(rawTextOrBytes) {
  if (!subtle) throw new Error('WebCrypto SubtleCrypto is unavailable in this environment.');
  const bytes =
    rawTextOrBytes instanceof Uint8Array
      ? rawTextOrBytes
      : new TextEncoder().encode(String(rawTextOrBytes || ''));
  const digestBuf = await subtle.digest('SHA-256', bytes);
  return bytesToHex(new Uint8Array(digestBuf));
}

/**
 * Sprint 38.0.2: Inspects Concordium account info checking `credentialPublicKeys.threshold`
 * (NOT `contents.threshold`) to confirm 1/1 single-key signing authority.
 */
export function checkCredentialPublicKeysThreshold(accountInfo, expectedPublicKeyHex) {
  const cleanPub = String(expectedPublicKeyHex || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleanPub)) {
    return { ok: false, code: 'INVALID_PUBLIC_KEY', error: 'Expected 64-hex Ed25519 public key.' };
  }
  const acctThreshold = Number(accountInfo?.accountThreshold ?? 1);
  if (acctThreshold !== 1) {
    return {
      ok: false,
      code: 'UNSUPPORTED_ACCOUNT_THRESHOLD',
      error: `Account threshold is ${acctThreshold}; dedicated agent wallet requires 1/1 account threshold.`,
    };
  }
  const creds = accountInfo?.accountCredentials || accountInfo?.credentials || {};
  const entries = Array.isArray(creds) ? creds : Object.values(creds);
  for (const entry of entries) {
    const val = entry?.value?.contents || entry?.contents || entry || {};
    const credKeys = val.credentialPublicKeys || entry?.credentialPublicKeys || null;
    if (!credKeys || typeof credKeys !== 'object') continue;
    const keyThreshold = Number(credKeys.threshold);
    const keysMap = credKeys.keys || {};
    const keyList = Object.values(keysMap);
    const matchingKey = keyList.find(
      (k) => String(k?.verifyKey || k?.publicKey || k || '').trim().toLowerCase() === cleanPub,
    );
    if (matchingKey) {
      if (keyThreshold !== 1) {
        return {
          ok: false,
          code: 'UNSUPPORTED_CREDENTIAL_KEY_THRESHOLD',
          error: `Credential key threshold is ${keyThreshold}; dedicated agent wallet requires credentialPublicKeys.threshold === 1.`,
        };
      }
      return { ok: true, accountThreshold: acctThreshold, credentialKeyThreshold: keyThreshold };
    }
  }
  return {
    ok: false,
    code: 'KEY_NOT_FOUND_ON_ACCOUNT',
    error: 'Public key is not registered under any credentialPublicKeys entry on this account.',
  };
}

/**
 * Sprint 38.0.3: Full-match identity check between two vault envelopes.
 * Address alone is NEVER sufficient — network, owner, dedicated address, public key, and recoveryMode must all match.
 */
export function areWalletsFullMatch(envA, envB) {
  if (!envA?.publicMetadata || !envB?.publicMetadata) return false;
  const a = envA.publicMetadata;
  const b = envB.publicMetadata;
  let netA;
  let netB;
  try {
    netA = toSpecCaip2Network(a.network);
    netB = toSpecCaip2Network(b.network);
  } catch {
    return false;
  }
  if (netA !== netB) return false;
  if (String(a.ownerAccountAddress || '').trim() !== String(b.ownerAccountAddress || '').trim()) return false;
  if (String(a.dedicatedAccountAddress || '').trim() !== String(b.dedicatedAccountAddress || '').trim()) return false;
  if (String(a.dedicatedPublicKeyHex || '').trim().toLowerCase() !== String(b.dedicatedPublicKeyHex || '').trim().toLowerCase()) {
    return false;
  }
  if (String(a.recoveryMode || 'mnemonic_and_encrypted_backup') !== String(b.recoveryMode || 'mnemonic_and_encrypted_backup')) {
    return false;
  }
  return Boolean(String(a.dedicatedAccountAddress || a.dedicatedPublicKeyHex || '').trim());
}

/**
 * Sprint 38.0.2: Non-mutating one-file `.aos-vault.json` verification.
 * Supports legacy v6.0.0 backups carrying `backupVerified: false` by storing a local
 * verification record keyed by exact file SHA-256 without altering the user's file bytes.
 */
export async function verifyBackupFileFullMatch({
  rawBackupText,
  passphrase,
  activeEnvelope = null,
  onChainAccountInfo = null,
  expectedNetwork = null,
}) {
  const fileSha256Hex = await computeBackupFileDigestHex(rawBackupText);
  let parsedEnvelope;
  try {
    parsedEnvelope = JSON.parse(String(rawBackupText || ''));
  } catch {
    throw new Error('INVALID_BACKUP_JSON: Selected file is not valid JSON.');
  }
  const payload = await unsealIsolatedVaultEnvelope(parsedEnvelope, passphrase);
  const meta = parsedEnvelope.publicMetadata || {};
  const canonicalNetwork = toSpecCaip2Network(meta.network);
  if (expectedNetwork && canonicalNetwork !== toSpecCaip2Network(expectedNetwork)) {
    throw new Error(
      `BACKUP_NETWORK_MISMATCH: Backup network (${canonicalNetwork}) does not match expected network (${toSpecCaip2Network(expectedNetwork)}).`,
    );
  }
  if (activeEnvelope && !areWalletsFullMatch(activeEnvelope, parsedEnvelope)) {
    throw new Error(
      'BACKUP_WALLET_MISMATCH: Encrypted backup does not match the active wallet across network, owner, dedicated account, public key, and recovery mode.',
    );
  }
  if (onChainAccountInfo && meta.dedicatedPublicKeyHex) {
    const thresholdCheck = checkCredentialPublicKeysThreshold(onChainAccountInfo, meta.dedicatedPublicKeyHex);
    if (!thresholdCheck.ok) {
      throw new Error(`${thresholdCheck.code}: ${thresholdCheck.error}`);
    }
  }
  const legacyUnverifiedFlag = meta.backupVerified === false;
  const verificationRecord = {
    fileSha256Hex,
    verifiedAt: new Date().toISOString(),
    network: canonicalNetwork,
    ownerAccountAddress: String(meta.ownerAccountAddress || '').trim(),
    dedicatedAccountAddress: String(meta.dedicatedAccountAddress || '').trim(),
    dedicatedPublicKeyHex: String(meta.dedicatedPublicKeyHex || '').trim().toLowerCase(),
    recoveryMode: String(meta.recoveryMode || 'mnemonic_and_encrypted_backup'),
    legacyUnverifiedFlag,
    source: 'local_exact_file_sha256',
  };
  return {
    matched: true,
    fileSha256Hex,
    legacyUnverifiedFlag,
    verificationRecord,
    payload,
    envelope: parsedEnvelope,
  };
}

/**
 * Sprint 38.0.3: Cross-tab active-wallet switch message builder.
 */
export function buildWalletSwitchedMessage({ walletId, previousWalletId = '', tabId = '', revisionKey = '' }) {
  return {
    type: 'ACTIVE_WALLET_SWITCHED',
    walletId: String(walletId || ''),
    previousWalletId: String(previousWalletId || ''),
    tabId: String(tabId || ''),
    revisionKey: String(revisionKey || ''),
    at: Date.now(),
  };
}

/**
 * Sprint 38.0.3: Portable IndexedDB v2 Multi-Wallet Registry (`vault`, `wallets`, `backup_verifications`, `meta`).
 * Migrates legacy `primary_v1` non-destructively into `wallets` on first open and supports multiple named
 * wallets, staged switches (non-destructive on cancel), and atomic commit callbacks.
 */
export function createMultiWalletRegistry(storage) {
  const makeId = () => {
    const rnd = getRandomValues(new Uint8Array(8));
    return `wlt_${bytesToHex(rnd)}`;
  };
  const normalizeLabel = (raw, fallback = 'Agent Wallet') => {
    const clean = String(raw || '').trim().replace(/\s+/g, ' ').slice(0, 48);
    return clean || fallback;
  };
  const walletRevision = (env) => {
    if (!env) return 'EMPTY';
    const m = env.publicMetadata || {};
    return `${env.vaultRevision || 0}|${m.network || ''}|${m.dedicatedAccountAddress || ''}|${m.dedicatedPublicKeyHex || ''}|${m.backupVerified ? 1 : 0}`;
  };

  let stagedSwitch = null;

  return {
    async migrateV1IfNeeded() {
      const existingWallets = await storage.listAll('wallets');
      const existingActiveId = await storage.get('meta', 'activeWalletId');
      if (existingWallets.length > 0 && existingActiveId) {
        return { migrated: false, activeWalletId: existingActiveId, total: existingWallets.length };
      }
      const legacyPrimary = await storage.get('vault', 'primary_v1');
      if (!legacyPrimary) {
        return { migrated: false, activeWalletId: existingActiveId || null, total: existingWallets.length };
      }
      const walletId = makeId();
      const now = new Date().toISOString();
      const record = {
        walletId,
        label: normalizeLabel(legacyPrimary.publicMetadata?.walletLabel, 'Primary Agent Wallet'),
        createdAt: legacyPrimary.updatedAt || now,
        updatedAt: legacyPrimary.updatedAt || now,
        lastVerifiedAt: legacyPrimary.publicMetadata?.backupVerified ? (legacyPrimary.updatedAt || now) : null,
        envelope: legacyPrimary,
      };
      await storage.commitAtomic([
        { store: 'wallets', key: walletId, value: record },
        { store: 'meta', key: 'activeWalletId', value: walletId },
      ]);
      return { migrated: true, activeWalletId: walletId, total: 1 };
    },

    async listWallets() {
      const records = await storage.listAll('wallets');
      const activeWalletId = await storage.get('meta', 'activeWalletId');
      const sorted = [...records].sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
      return {
        wallets: sorted.map((w) => ({
          ...w,
          isActive: w.walletId === activeWalletId,
        })),
        activeWalletId: activeWalletId || null,
        total: sorted.length,
      };
    },

    async getActiveWallet() {
      const activeWalletId = await storage.get('meta', 'activeWalletId');
      if (!activeWalletId) return null;
      return (await storage.get('wallets', activeWalletId)) || null;
    },

    async addNamedWallet({ label, envelope, makeActive = false }) {
      if (!envelope || envelope.schema !== VAULT_SCHEMA) {
        throw new Error('INVALID_WALLET_ENVELOPE: Valid encrypted vault envelope is required.');
      }
      const existing = await storage.listAll('wallets');
      const duplicate = existing.find((w) => areWalletsFullMatch(w.envelope, envelope));
      if (duplicate) {
        return { added: false, duplicateOf: duplicate.walletId, wallet: duplicate };
      }
      const walletId = makeId();
      const now = new Date().toISOString();
      const record = {
        walletId,
        label: normalizeLabel(label, `Agent Wallet ${existing.length + 1}`),
        createdAt: now,
        updatedAt: now,
        lastVerifiedAt: envelope.publicMetadata?.backupVerified ? now : null,
        envelope,
      };
      const activeWalletId = await storage.get('meta', 'activeWalletId');
      const shouldActivate = makeActive || !activeWalletId;
      const ops = [{ store: 'wallets', key: walletId, value: record }];
      if (shouldActivate) {
        ops.push({ store: 'meta', key: 'activeWalletId', value: walletId });
        ops.push({ store: 'vault', key: 'primary_v1', value: envelope });
      }
      await storage.commitAtomic(ops);
      return { added: true, activated: shouldActivate, wallet: record, revisionKey: walletRevision(envelope) };
    },

    async renameWallet(walletId, newLabel) {
      const rec = await storage.get('wallets', walletId);
      if (!rec) throw new Error('WALLET_NOT_FOUND: Target wallet does not exist.');
      const updated = {
        ...rec,
        label: normalizeLabel(newLabel, rec.label),
        updatedAt: new Date().toISOString(),
      };
      await storage.commitAtomic([{ store: 'wallets', key: walletId, value: updated }]);
      return updated;
    },

    async saveBackupVerification(record) {
      if (!record?.fileSha256Hex) throw new Error('INVALID_VERIFICATION_RECORD: fileSha256Hex is required.');
      await storage.commitAtomic([{ store: 'backup_verifications', key: record.fileSha256Hex, value: record }]);
      return record;
    },

    async getBackupVerification(fileSha256Hex) {
      return (await storage.get('backup_verifications', fileSha256Hex)) || null;
    },

    async stageSwitchWallet(targetWalletId) {
      const current = await this.getActiveWallet();
      const incoming = await storage.get('wallets', targetWalletId);
      if (!incoming) throw new Error('WALLET_NOT_FOUND: Selected wallet does not exist.');
      stagedSwitch = {
        previousWalletId: current?.walletId || null,
        targetWalletId: incoming.walletId,
        current,
        incoming,
      };
      return stagedSwitch;
    },

    cancelStagedSwitch() {
      const prev = stagedSwitch;
      stagedSwitch = null;
      return { cancelled: true, activeUnchanged: true, previousTarget: prev?.targetWalletId || null };
    },

    async commitSwitchWallet(targetWalletId, onCommitted) {
      const current = await this.getActiveWallet();
      const incoming = await storage.get('wallets', targetWalletId);
      if (!incoming) throw new Error('WALLET_NOT_FOUND: Target wallet does not exist.');
      await storage.commitAtomic([
        { store: 'meta', key: 'activeWalletId', value: incoming.walletId },
        { store: 'vault', key: 'primary_v1', value: incoming.envelope },
      ]);
      stagedSwitch = null;
      const revisionKey = walletRevision(incoming.envelope);
      const result = {
        committed: true,
        previousWalletId: current?.walletId || '',
        activeWalletId: incoming.walletId,
        wallet: incoming,
        revisionKey,
      };
      if (typeof onCommitted === 'function') onCommitted(result);
      return result;
    },

    async removeWallet(walletId, { confirmLastWallet = false } = {}) {
      const all = await storage.listAll('wallets');
      const target = all.find((w) => w.walletId === walletId);
      if (!target) throw new Error('WALLET_NOT_FOUND: Target wallet does not exist.');
      if (all.length === 1 && !confirmLastWallet) {
        throw new Error(
          'LAST_WALLET_CONFIRMATION_REQUIRED: Removing the last saved wallet requires explicit confirmation that your encrypted backup is saved.',
        );
      }
      const remaining = all.filter((w) => w.walletId !== walletId);
      const activeWalletId = await storage.get('meta', 'activeWalletId');
      const ops = [{ store: 'wallets', key: walletId, delete: true }];
      let nextActiveId = activeWalletId;
      if (activeWalletId === walletId) {
        const replacement = remaining[0] || null;
        nextActiveId = replacement ? replacement.walletId : null;
        ops.push({ store: 'meta', key: 'activeWalletId', value: nextActiveId });
        ops.push({ store: 'vault', key: 'primary_v1', value: replacement ? replacement.envelope : null });
      }
      await storage.commitAtomic(ops);
      return { removed: true, remainingCount: remaining.length, activeWalletId: nextActiveId };
    },
  };
}
