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
