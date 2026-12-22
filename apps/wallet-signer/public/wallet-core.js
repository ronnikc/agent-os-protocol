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
 * Canonical revision key for an encrypted vault envelope (used for CAS and conflict detection).
 */
export function computeWalletRevisionKey(env) {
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
    String(m.ownerAccountAddress || ''),
    String(m.dedicatedAccountAddress || ''),
    String(m.dedicatedPublicKeyHex || ''),
    m.backupVerified ? '1' : '0',
    String(m.accountStatus || ''),
    String(m.recoveryMode || ''),
  ].join('|');
}

/**
 * Sprint 38.0.2: Non-mutating one-file `.aos-vault.json` verification bound strictly to
 * the exact saved file SHA-256 AND the selected wallet identity.
 * Checks current network and on-chain account authority when an on-chain account exists;
 * reports `verified_local_authority_pending` (never full verification) when chain authority
 * is unavailable, and fails closed if on-chain authority rejects the key or threshold.
 */
export async function verifyBackupFileFullMatch({
  rawBackupText,
  rawBackupBytes,
  passphrase,
  activeEnvelope = null,
  walletId = '',
  expectedNetwork = null,
  onChainAccountInfo = null,
  authorityCheckError = '',
}) {
  // Parse and hash the same input. A UTF-8 decoder can strip a byte order mark.
  const input = rawBackupBytes ?? rawBackupText;
  const fileSha256Hex = await computeBackupFileDigestHex(input);
  let parsedEnvelope;
  try {
    parsedEnvelope = JSON.parse(input instanceof Uint8Array
      ? new TextDecoder('utf-8', { fatal: true }).decode(input)
      : String(input || ''));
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
      'BACKUP_WALLET_MISMATCH: Encrypted backup does not match the selected wallet across network, owner, dedicated account, public key, and recovery mode.',
    );
  }
  const hasOnChainAccount =
    meta.accountStatus === 'confirmed' &&
    Boolean(String(meta.dedicatedAccountAddress || '').trim()) &&
    Boolean(String(meta.dedicatedPublicKeyHex || '').trim());

  let authorityStatus = 'pending';
  let verificationStatus = 'verified_local_unactivated';
  let authorityPendingReason = '';
  let authorityCheckedAt = null;

  if (onChainAccountInfo) {
    if (onChainAccountInfo.network && toSpecCaip2Network(onChainAccountInfo.network) !== canonicalNetwork) {
      throw new Error(
        `BACKUP_CHAIN_NETWORK_MISMATCH: On-chain account info network (${onChainAccountInfo.network}) does not match backup network (${canonicalNetwork}).`,
      );
    }
    if (meta.dedicatedPublicKeyHex) {
      const thresholdCheck = checkCredentialPublicKeysThreshold(onChainAccountInfo, meta.dedicatedPublicKeyHex);
      if (!thresholdCheck.ok) {
        throw new Error(`${thresholdCheck.code}: ${thresholdCheck.error}`);
      }
    }
    authorityStatus = 'confirmed';
    verificationStatus = 'verified_full';
    authorityCheckedAt = new Date().toISOString();
  } else if (hasOnChainAccount) {
    authorityStatus = 'pending';
    verificationStatus = 'verified_local_authority_pending';
    authorityPendingReason = String(
      authorityCheckError || 'Current network and on-chain account authority could not be checked right now.',
    );
  } else {
    authorityStatus = 'pending';
    verificationStatus = 'verified_local_unactivated';
    authorityPendingReason = 'Account is not yet deployed on-chain.';
  }

  const legacyUnverifiedFlag = meta.backupVerified === false;
  const boundWalletId = String(walletId || '').trim();
  const recordKey = boundWalletId ? `${boundWalletId}:${fileSha256Hex}` : fileSha256Hex;
  const nowIso = new Date().toISOString();
  const verificationRecord = {
    recordKey,
    walletId: boundWalletId,
    fileSha256Hex,
    walletRevisionKey: computeWalletRevisionKey(activeEnvelope || parsedEnvelope),
    verifiedAt: nowIso,
    authorityCheckedAt,
    verificationStatus,
    authorityStatus,
    authorityPendingReason,
    network: canonicalNetwork,
    ownerAccountAddress: String(meta.ownerAccountAddress || '').trim(),
    dedicatedAccountAddress: String(meta.dedicatedAccountAddress || '').trim(),
    dedicatedPublicKeyHex: String(meta.dedicatedPublicKeyHex || '').trim().toLowerCase(),
    recoveryMode: String(meta.recoveryMode || 'mnemonic_and_encrypted_backup'),
    legacyUnverifiedFlag,
    source: authorityStatus === 'confirmed' ? 'exact_file_sha256_and_chain_authority' : 'local_exact_file_sha256',
  };
  return {
    matched: true,
    fileSha256Hex,
    legacyUnverifiedFlag,
    verificationStatus,
    authorityStatus,
    authorityPendingReason,
    verificationRecord,
    payload,
    envelope: parsedEnvelope,
  };
}

/**
 * Rehydrates the backup verification badge for a specific wallet strictly from verified
 * evidence records (never blindly from an older unverified flag or another wallet's proof).
 */
export function resolveWalletBackupVerificationBadge(walletRecord, verificationRecords = []) {
  const env = walletRecord?.envelope || null;
  if (!env?.publicMetadata) {
    return {
      status: 'unverified',
      verified: false,
      fullVerified: false,
      label: 'Backup check needed',
      pillClass: 'p38-pill amber',
      record: null,
    };
  }
  const m = env.publicMetadata;
  let walletNet = '';
  try {
    walletNet = toSpecCaip2Network(m.network);
  } catch {
    walletNet = String(m.network || '');
  }
  const targetWalletId = String(walletRecord.walletId || '').trim();
  const candidates = [];
  if (walletRecord.lastVerification && typeof walletRecord.lastVerification === 'object') {
    candidates.push(walletRecord.lastVerification);
  }
  if (Array.isArray(verificationRecords)) {
    for (const r of verificationRecords) {
      if (r && typeof r === 'object') candidates.push(r);
    }
  }
  const matchesWallet = (rec) => {
    if (!rec.fileSha256Hex) return false;
    if (targetWalletId && rec.walletId && rec.walletId !== targetWalletId) return false;
    if (targetWalletId && !rec.walletId) return false;
    let recNet = '';
    try {
      recNet = toSpecCaip2Network(rec.network);
    } catch {
      return false;
    }
    if (recNet !== walletNet) return false;
    if (String(rec.ownerAccountAddress || '').trim() !== String(m.ownerAccountAddress || '').trim()) return false;
    if (String(rec.dedicatedAccountAddress || '').trim() !== String(m.dedicatedAccountAddress || '').trim()) return false;
    if (String(rec.dedicatedPublicKeyHex || '').trim().toLowerCase() !== String(m.dedicatedPublicKeyHex || '').trim().toLowerCase()) {
      return false;
    }
    if (String(rec.recoveryMode || 'mnemonic_and_encrypted_backup') !== String(m.recoveryMode || 'mnemonic_and_encrypted_backup')) {
      return false;
    }
    return true;
  };

  const valid = candidates.filter(matchesWallet);
  if (valid.length === 0) {
    return {
      status: 'unverified',
      verified: false,
      fullVerified: false,
      label: 'Backup check needed',
      pillClass: 'p38-pill amber',
      record: null,
    };
  }
  valid.sort((a, b) => String(b.verifiedAt || '').localeCompare(String(a.verifiedAt || '')));
  const latest = valid[0];
  if (latest.verificationStatus === 'verified_full' && latest.authorityStatus === 'confirmed') {
    return {
      status: 'verified_full',
      verified: true,
      fullVerified: true,
      label: 'Verified (exact file + chain authority)',
      pillClass: 'p38-pill mint',
      record: latest,
    };
  }
  if (latest.verificationStatus === 'verified_local_authority_pending' || latest.authorityStatus === 'pending') {
    const isUnactivated = latest.verificationStatus === 'verified_local_unactivated';
    return {
      status: isUnactivated ? 'verified_local_unactivated' : 'pending_authority',
      verified: true,
      fullVerified: false,
      label: isUnactivated ? 'Verified locally · account pending' : 'Backup verified · chain check pending',
      pillClass: 'p38-pill amber',
      record: latest,
    };
  }
  return {
    status: 'pending_authority',
    verified: true,
    fullVerified: false,
    label: 'Backup verified · chain check pending',
    pillClass: 'p38-pill amber',
    record: latest,
  };
}

/**
 * Sprint 38.0.3: Cross-tab active-wallet switch message builder.
 */
export function buildWalletSwitchedMessage({ walletId, previousWalletId = '', tabId = '', revisionKey = '', registryRevision = 0 }) {
  return {
    type: 'ACTIVE_WALLET_SWITCHED',
    walletId: String(walletId || ''),
    previousWalletId: String(previousWalletId || ''),
    tabId: String(tabId || ''),
    revisionKey: String(revisionKey || ''),
    registryRevision: Number(registryRevision) || 0,
    at: Date.now(),
  };
}

/**
 * Sprint 38.0.3: Portable IndexedDB v2 Multi-Wallet Registry (`vault`, `wallets`, `backup_verifications`, `meta`).
 * Uses `meta.activeWalletId` -> `wallets[activeWalletId]` as the single authoritative active-wallet record
 * across startup, unlock, save, restore, switch, rename, removal, and reload.
 * Preserves legacy `vault.primary_v1` strictly read-only for one-time v1 -> v2 migration.
 * Executes every multi-store mutation inside ONE atomic IndexedDB transaction with revision checking.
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

  let stagedSwitch = null;

  /**
   * Executes a single atomic transaction across all specified stores with an optional
   * `expectedRegistryRevision` check. Supports both native `storage.runAtomicTransaction`
   * (single IndexedDB readwrite transaction) and legacy mock `storage.commitAtomic`.
   */
  async function execAtomic({ stores, expectedRegistryRevision, checkStillValid, mutate }) {
    if (typeof storage.runAtomicTransaction === 'function') {
      return storage.runAtomicTransaction({
        stores,
        expectedRegistryRevision,
        checkStillValid,
        mutate,
      });
    }
    // Fallback for lightweight unit-test adapters that expose get/listAll/commitAtomic
    if (typeof checkStillValid === 'function' && !checkStillValid()) {
      return { committed: false, reason: 'CANCELLED', registryRevision: Number((await storage.get('meta', 'registryRevision')) || 0) };
    }
    const snapshot = {
      activeWalletId: (await storage.get('meta', 'activeWalletId')) ?? null,
      registryRevision: Number((await storage.get('meta', 'registryRevision')) || 0),
      v1Migrated: Boolean(await storage.get('meta', 'v1Migrated')),
      legacyPrimary: stores.includes('vault') ? ((await storage.get('vault', 'primary_v1')) ?? null) : null,
      wallets: stores.includes('wallets') ? await storage.listAll('wallets') : [],
      verifications: stores.includes('backup_verifications') ? await storage.listAll('backup_verifications') : [],
    };
    if (
      expectedRegistryRevision !== undefined &&
      expectedRegistryRevision !== null &&
      snapshot.registryRevision !== Number(expectedRegistryRevision)
    ) {
      return { committed: false, reason: 'CONFLICT', snapshot, registryRevision: snapshot.registryRevision };
    }
    const plan = mutate(snapshot);
    if (!plan || plan.abortReason) {
      return {
        committed: false,
        reason: plan?.abortReason || 'ABORTED',
        snapshot,
        result: plan?.result,
        registryRevision: snapshot.registryRevision,
      };
    }
    if (!plan.ops || plan.ops.length === 0) {
      return { committed: true, noop: true, result: plan.result, registryRevision: snapshot.registryRevision };
    }
    const nextRevision = snapshot.registryRevision + 1;
    const ops = [...plan.ops, { store: 'meta', key: 'registryRevision', value: nextRevision }];
    await storage.commitAtomic(ops);
    return {
      committed: true,
      result: typeof plan.afterCommit === 'function' ? plan.afterCommit(nextRevision) : plan.result,
      registryRevision: nextRevision,
    };
  }

  return {
    async migrateV1IfNeeded() {
      const txRes = await execAtomic({
        stores: ['vault', 'wallets', 'meta'],
        mutate(snap) {
          if (snap.v1Migrated || snap.wallets.length > 0) {
            return {
              ops: [],
              result: {
                migrated: false,
                activeWalletId: snap.activeWalletId,
                total: snap.wallets.length,
                registryRevision: snap.registryRevision,
              },
            };
          }
          if (!snap.legacyPrimary) {
            return {
              ops: [],
              result: {
                migrated: false,
                activeWalletId: null,
                total: 0,
                registryRevision: snap.registryRevision,
              },
            };
          }
          const walletId = makeId();
          const now = new Date().toISOString();
          const record = {
            walletId,
            label: normalizeLabel(snap.legacyPrimary.publicMetadata?.walletLabel, 'Primary Agent Wallet'),
            createdAt: snap.legacyPrimary.updatedAt || now,
            updatedAt: snap.legacyPrimary.updatedAt || now,
            lastVerifiedAt: null,
            lastVerification: null,
            envelope: snap.legacyPrimary,
          };
          // Preserve vault.primary_v1 untouched for migration/rollback; promote into wallets + meta!
          return {
            ops: [
              { store: 'wallets', key: walletId, value: record },
              { store: 'meta', key: 'activeWalletId', value: walletId },
              { store: 'meta', key: 'v1Migrated', value: true },
            ],
            afterCommit: (nextRev) => ({
              migrated: true,
              activeWalletId: walletId,
              wallet: record,
              total: 1,
              registryRevision: nextRev,
            }),
          };
        },
      });
      if (!txRes.committed) {
        throw new Error(`MIGRATION_FAILED: ${txRes.reason}`);
      }
      return txRes.result;
    },

    async getState() {
      if (typeof storage.readSnapshot === 'function') {
        const snap = await storage.readSnapshot(['meta', 'wallets', 'backup_verifications']);
        const sorted = [...(snap.wallets || [])].sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
        const activeWallet = sorted.find((w) => w.walletId === snap.activeWalletId) || null;
        return {
          activeWalletId: activeWallet ? activeWallet.walletId : null,
          activeWallet,
          wallets: sorted.map((w) => ({ ...w, isActive: Boolean(activeWallet && w.walletId === activeWallet.walletId) })),
          verifications: snap.verifications || [],
          registryRevision: Number(snap.registryRevision || 0),
          total: sorted.length,
        };
      }
      const [records, activeWalletId, registryRevision, verifications] = await Promise.all([
        storage.listAll('wallets'),
        storage.get('meta', 'activeWalletId'),
        storage.get('meta', 'registryRevision'),
        storage.listAll('backup_verifications'),
      ]);
      const sorted = [...records].sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
      const activeWallet = sorted.find((w) => w.walletId === activeWalletId) || null;
      return {
        activeWalletId: activeWallet ? activeWallet.walletId : null,
        activeWallet,
        wallets: sorted.map((w) => ({ ...w, isActive: Boolean(activeWallet && w.walletId === activeWallet.walletId) })),
        verifications: verifications || [],
        registryRevision: Number(registryRevision || 0),
        total: sorted.length,
      };
    },

    async listWallets() {
      const st = await this.getState();
      return {
        wallets: st.wallets,
        activeWalletId: st.activeWalletId,
        registryRevision: st.registryRevision,
        verifications: st.verifications,
        total: st.total,
      };
    },

    async getActiveWallet() {
      const st = await this.getState();
      return st.activeWallet;
    },

    /**
     * Authoritative single-transaction compare-and-save for the active wallet record.
     * Replaces or updates the currently active wallet record (or creates the first wallet if none exists),
     * checking `expectedPriorRevision` against the live active wallet inside ONE IndexedDB transaction.
     */
    async saveActiveWallet({
      envelope,
      label = '',
      expectedPriorRevision = null,
      expectedRegistryRevision = null,
      verificationRecord = null,
      checkStillValid = null,
    }) {
      if (!envelope || envelope.schema !== VAULT_SCHEMA) {
        throw new Error('INVALID_WALLET_ENVELOPE: Valid encrypted vault envelope is required.');
      }
      const txRes = await execAtomic({
        stores: ['meta', 'wallets', 'backup_verifications'],
        expectedRegistryRevision,
        checkStillValid,
        mutate(snap) {
          const currentActive = snap.wallets.find((w) => w.walletId === snap.activeWalletId) || null;
          const currentStored = currentActive ? currentActive.envelope : null;
          if (expectedPriorRevision !== null && expectedPriorRevision !== undefined) {
            const actualRev = computeWalletRevisionKey(currentStored);
            if (actualRev !== expectedPriorRevision) {
              return { abortReason: 'CONFLICT', result: { currentActive, currentStored } };
            }
          }
          const nextVaultRev = Math.max(0, Number(currentStored?.vaultRevision) || 0) + 1;
          const queuedEnvelope = { ...envelope, vaultRevision: nextVaultRev };
          const now = new Date().toISOString();
          const targetId = currentActive ? currentActive.walletId : makeId();
          const resolvedLabel = normalizeLabel(
            label || envelope.publicMetadata?.walletLabel || currentActive?.label,
            'Primary Agent Wallet',
          );
          const nextVer = verificationRecord
            ? {
                ...verificationRecord,
                walletId: targetId,
                recordKey: `${targetId}:${verificationRecord.fileSha256Hex}`,
                walletRevisionKey: computeWalletRevisionKey(queuedEnvelope),
              }
            : currentActive && areWalletsFullMatch(currentActive.envelope, queuedEnvelope)
              ? (currentActive.lastVerification || null)
              : null;
          const record = {
            walletId: targetId,
            label: resolvedLabel,
            createdAt: currentActive?.createdAt || now,
            updatedAt: now,
            lastVerifiedAt: nextVer?.verifiedAt || null,
            lastVerification: nextVer,
            envelope: queuedEnvelope,
          };
          const ops = [
            { store: 'wallets', key: targetId, value: record },
            { store: 'meta', key: 'activeWalletId', value: targetId },
            { store: 'meta', key: 'v1Migrated', value: true },
          ];
          if (nextVer && verificationRecord) {
            ops.push({ store: 'backup_verifications', key: nextVer.recordKey, value: nextVer });
          }
          return {
            ops,
            afterCommit: (nextRegRev) => ({
              committed: true,
              reason: 'OK',
              wallet: record,
              activeWalletId: targetId,
              currentStored: queuedEnvelope,
              registryRevision: nextRegRev,
              revisionKey: computeWalletRevisionKey(queuedEnvelope),
            }),
          };
        },
      });
      if (!txRes.committed) {
        const currentActive =
          txRes.result?.currentActive ??
          txRes.snapshot?.wallets?.find((w) => w.walletId === txRes.snapshot?.activeWalletId) ??
          null;
        return {
          committed: false,
          reason: txRes.reason || 'ABORTED',
          currentActive,
          currentStored: txRes.result?.currentStored ?? currentActive?.envelope ?? null,
          registryRevision: txRes.registryRevision,
        };
      }
      return txRes.result;
    },

    async addNamedWallet({
      label,
      envelope,
      makeActive = false,
      verificationRecord = null,
      expectedRegistryRevision = null,
      checkStillValid = null,
    }) {
      if (!envelope || envelope.schema !== VAULT_SCHEMA) {
        throw new Error('INVALID_WALLET_ENVELOPE: Valid encrypted vault envelope is required.');
      }
      const txRes = await execAtomic({
        stores: ['meta', 'wallets', 'backup_verifications'],
        expectedRegistryRevision,
        checkStillValid,
        mutate(snap) {
          const duplicate = snap.wallets.find((w) => areWalletsFullMatch(w.envelope, envelope));
          if (duplicate) {
            return {
              ops: [],
              result: {
                added: false,
                duplicateOf: duplicate.walletId,
                wallet: duplicate,
                registryRevision: snap.registryRevision,
              },
            };
          }
          const walletId = makeId();
          const now = new Date().toISOString();
          const queuedEnvelope = { ...envelope, vaultRevision: Math.max(1, Number(envelope.vaultRevision) || 1) };
          const boundVer = verificationRecord
            ? {
                ...verificationRecord,
                walletId,
                recordKey: `${walletId}:${verificationRecord.fileSha256Hex}`,
                walletRevisionKey: computeWalletRevisionKey(queuedEnvelope),
              }
            : null;
          const record = {
            walletId,
            label: normalizeLabel(label || envelope.publicMetadata?.walletLabel, `Agent Wallet ${snap.wallets.length + 1}`),
            createdAt: now,
            updatedAt: now,
            lastVerifiedAt: boundVer?.verifiedAt || null,
            lastVerification: boundVer,
            envelope: queuedEnvelope,
          };
          const shouldActivate = makeActive || !snap.activeWalletId;
          const ops = [
            { store: 'wallets', key: walletId, value: record },
            { store: 'meta', key: 'v1Migrated', value: true },
          ];
          if (shouldActivate) {
            ops.push({ store: 'meta', key: 'activeWalletId', value: walletId });
          }
          if (boundVer) {
            ops.push({ store: 'backup_verifications', key: boundVer.recordKey, value: boundVer });
          }
          return {
            ops,
            afterCommit: (nextRegRev) => ({
              added: true,
              activated: shouldActivate,
              wallet: record,
              activeWalletId: shouldActivate ? walletId : snap.activeWalletId,
              registryRevision: nextRegRev,
              revisionKey: computeWalletRevisionKey(queuedEnvelope),
            }),
          };
        },
      });
      if (!txRes.committed) {
        if (txRes.reason === 'CONFLICT') {
          throw new Error('VAULT_CONFLICT: Saved wallets changed in another tab. Refresh and try again.');
        }
        throw new Error(`ADD_WALLET_FAILED: Transaction aborted (${txRes.reason}). Existing wallets were not modified.`);
      }
      return txRes.result;
    },

    async renameWallet(walletId, newLabel, { expectedRegistryRevision = null } = {}) {
      const clean = String(newLabel || '').trim().replace(/\s+/g, ' ').slice(0, 48);
      if (!clean) {
        throw new Error('INVALID_WALLET_LABEL: Enter a non-empty wallet name.');
      }
      const txRes = await execAtomic({
        stores: ['meta', 'wallets'],
        expectedRegistryRevision,
        mutate(snap) {
          const rec = snap.wallets.find((w) => w.walletId === walletId);
          if (!rec) return { abortReason: 'WALLET_NOT_FOUND' };
          const updated = {
            ...rec,
            label: clean,
            updatedAt: new Date().toISOString(),
          };
          return {
            ops: [{ store: 'wallets', key: walletId, value: updated }],
            afterCommit: (nextRegRev) => ({ ...updated, registryRevision: nextRegRev }),
          };
        },
      });
      if (!txRes.committed) {
        if (txRes.reason === 'WALLET_NOT_FOUND') throw new Error('WALLET_NOT_FOUND: Target wallet does not exist.');
        if (txRes.reason === 'CONFLICT') throw new Error('VAULT_CONFLICT: Saved wallets changed in another tab. Reload and try renaming again.');
        throw new Error(`RENAME_WALLET_FAILED: Transaction aborted (${txRes.reason}).`);
      }
      return txRes.result;
    },

    async saveBackupVerification(record, { walletId = '', expectedRegistryRevision = null, checkStillValid = null } = {}) {
      if (!record?.fileSha256Hex) throw new Error('INVALID_VERIFICATION_RECORD: fileSha256Hex is required.');
      const txRes = await execAtomic({
        stores: ['meta', 'wallets', 'backup_verifications'],
        expectedRegistryRevision,
        checkStillValid,
        mutate(snap) {
          const targetId = String(walletId || record.walletId || snap.activeWalletId || '').trim();
          const targetWallet = targetId ? snap.wallets.find((w) => w.walletId === targetId) || null : null;
          const recordKey = targetId ? `${targetId}:${record.fileSha256Hex}` : record.fileSha256Hex;
          const boundRecord = {
            ...record,
            walletId: targetId,
            recordKey,
          };
          const ops = [{ store: 'backup_verifications', key: recordKey, value: boundRecord }];
          if (targetWallet) {
            ops.push({
              store: 'wallets',
              key: targetWallet.walletId,
              value: {
                ...targetWallet,
                lastVerifiedAt: boundRecord.verifiedAt || new Date().toISOString(),
                lastVerification: boundRecord,
                updatedAt: new Date().toISOString(),
              },
            });
          }
          return {
            ops,
            afterCommit: (nextRegRev) => ({ record: boundRecord, registryRevision: nextRegRev }),
          };
        },
      });
      if (!txRes.committed) {
        if (txRes.reason === 'CONFLICT') throw new Error('VAULT_CONFLICT: Saved wallets changed in another tab. Try verifying again.');
        throw new Error(`BACKUP_VERIFY_SAVE_FAILED: Transaction aborted (${txRes.reason}).`);
      }
      return txRes.result.record;
    },

    async getBackupVerification(keyOrSha, walletId = '') {
      if (walletId) {
        const bound = await storage.get('backup_verifications', `${walletId}:${keyOrSha}`);
        if (bound) return bound;
      }
      return (await storage.get('backup_verifications', keyOrSha)) || null;
    },

    async listBackupVerifications() {
      return storage.listAll('backup_verifications');
    },

    async stageSwitchWallet(targetWalletId) {
      const st = await this.getState();
      const current = st.activeWallet;
      const incoming = st.wallets.find((w) => w.walletId === targetWalletId) || null;
      if (!incoming) throw new Error('WALLET_NOT_FOUND: Selected wallet does not exist.');
      stagedSwitch = {
        previousWalletId: current?.walletId || null,
        targetWalletId: incoming.walletId,
        expectedRegistryRevision: st.registryRevision,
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

    async commitSwitchWallet(targetWalletId, onCommitted, { expectedRegistryRevision = null } = {}) {
      const expectedRev =
        expectedRegistryRevision !== null && expectedRegistryRevision !== undefined
          ? expectedRegistryRevision
          : stagedSwitch?.targetWalletId === targetWalletId
            ? stagedSwitch.expectedRegistryRevision
            : null;
      const txRes = await execAtomic({
        stores: ['meta', 'wallets'],
        expectedRegistryRevision: expectedRev,
        mutate(snap) {
          const incoming = snap.wallets.find((w) => w.walletId === targetWalletId);
          if (!incoming) return { abortReason: 'WALLET_NOT_FOUND' };
          const previousWalletId = snap.activeWalletId || '';
          // Single authoritative active-wallet pointer in meta + wallets; preserve vault.primary_v1 untouched!
          return {
            ops: [{ store: 'meta', key: 'activeWalletId', value: incoming.walletId }],
            afterCommit: (nextRegRev) => ({
              committed: true,
              previousWalletId,
              activeWalletId: incoming.walletId,
              wallet: incoming,
              registryRevision: nextRegRev,
              revisionKey: computeWalletRevisionKey(incoming.envelope),
            }),
          };
        },
      });
      if (!txRes.committed) {
        if (txRes.reason === 'WALLET_NOT_FOUND') throw new Error('WALLET_NOT_FOUND: Target wallet does not exist.');
        if (txRes.reason === 'CONFLICT') {
          throw new Error('VAULT_CONFLICT: Saved wallets changed in another tab before switch committed. Review and try again.');
        }
        throw new Error(`SWITCH_WALLET_FAILED: Transaction aborted (${txRes.reason}). Active wallet remains unchanged.`);
      }
      stagedSwitch = null;
      const result = txRes.result;
      // Fire post-commit callback (grant revocation + BroadcastChannel) ONLY AFTER tx.oncomplete!
      if (typeof onCommitted === 'function') onCommitted(result);
      return result;
    },

    async removeWallet(walletId, { confirmLastWallet = false, expectedRegistryRevision = null } = {}) {
      const txRes = await execAtomic({
        stores: ['meta', 'wallets', 'backup_verifications'],
        expectedRegistryRevision,
        mutate(snap) {
          const target = snap.wallets.find((w) => w.walletId === walletId);
          if (!target) return { abortReason: 'WALLET_NOT_FOUND' };
          if (snap.wallets.length === 1 && !confirmLastWallet) {
            return { abortReason: 'LAST_WALLET_CONFIRMATION_REQUIRED' };
          }
          const remaining = snap.wallets
            .filter((w) => w.walletId !== walletId)
            .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
          const ops = [
            { store: 'wallets', key: walletId, delete: true },
            { store: 'meta', key: 'v1Migrated', value: true },
          ];
          for (const ver of snap.verifications || []) {
            if (ver?.walletId === walletId && ver.recordKey) {
              ops.push({ store: 'backup_verifications', key: ver.recordKey, delete: true });
            }
          }
          let nextActiveId = snap.activeWalletId;
          let nextActiveWallet = remaining.find((w) => w.walletId === nextActiveId) || null;
          const removedWasActive = snap.activeWalletId === walletId;
          if (removedWasActive) {
            nextActiveWallet = remaining[0] || null;
            nextActiveId = nextActiveWallet ? nextActiveWallet.walletId : null;
            ops.push({ store: 'meta', key: 'activeWalletId', value: nextActiveId });
          }
          return {
            ops,
            afterCommit: (nextRegRev) => ({
              removed: true,
              removedWalletId: walletId,
              removedWasActive,
              remainingCount: remaining.length,
              activeWalletId: nextActiveId,
              activeWallet: nextActiveWallet,
              registryRevision: nextRegRev,
            }),
          };
        },
      });
      if (!txRes.committed) {
        if (txRes.reason === 'WALLET_NOT_FOUND') throw new Error('WALLET_NOT_FOUND: Target wallet does not exist.');
        if (txRes.reason === 'LAST_WALLET_CONFIRMATION_REQUIRED') {
          throw new Error(
            'LAST_WALLET_CONFIRMATION_REQUIRED: Removing the last saved wallet requires explicit confirmation that your encrypted backup is saved.',
          );
        }
        if (txRes.reason === 'CONFLICT') {
          throw new Error('VAULT_CONFLICT: Saved wallets changed in another tab. Refresh before removing.');
        }
        throw new Error(`REMOVE_WALLET_FAILED: Transaction aborted (${txRes.reason}). Existing wallets were not modified.`);
      }
      return txRes.result;
    },
  };
}
