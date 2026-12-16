#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Standalone Isolated Concordium Treasury Signer Daemon (`bin/agent-os-treasury-signer.mjs`).
 *
 * Security Architecture (root-owned release under `/opt/agent-os-treasury/`, running as `agentos-treasury`):
 *  - Encrypted keystore (AES-256-GCM + scrypt N=32768) stored OUTSIDE git checkout, web root, and PM2.
 *  - `init-authority` generates the isolated Ed25519 Payout Authority keypair (private key sealed for
 *    `agentos-payout`, public key pinned in the treasury signer). PM2 / web / deploy users NEVER hold
 *    this key and NEVER belong to the signer socket group.
 *  - `init` refuses to overwrite an existing keystore, prompts privately via hidden TTY, verifies
 *    local Ed25519 proof-of-possession AND finalized on-chain Concordium account credentials & 1/1
 *    thresholds via gRPC BEFORE sealing (mode `0600`).
 *  - `serve` unlocks via `systemd` `CREDENTIALS_DIRECTORY/treasury_passphrase`, persists every signed
 *    payout + deterministic Concordium `txHash` + used `approvalNonce` atomically into systemd
 *    `StateDirectory` (`payout-journal.json`, mode `0600`) across restarts, and exposes ONLY:
 *      - `POST /v1/challenge`   — zero-value domain-separated readiness proof
 *      - `POST /v1/sign-payout` — structured CCD transfer signing requiring a valid, single-use
 *        Ed25519 Payout Authority signature (`agent-os-payout-auth-v2:<digest>`)
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  scryptSync,
  sign as cryptoSign,
  verify as cryptoVerify,
} from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import {
  AccountAddress,
  AccountTransactionType,
  CcdAmount,
  SequenceNumber,
  TransactionExpiry,
  buildAccountSigner,
  getAccountTransactionHash,
  signTransaction,
} from '@concordium/web-sdk';

const SCRYPT_N = 32768;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;
const ALLOWED_PURPOSES = new Set(['owner_withdrawal', 'seller_settlement', 'external_merchant_order']);
const DEFAULT_GRPC_HOST = {
  'ccd:mainnet': 'grpc.mainnet.concordium.software',
  'ccd:testnet': 'grpc.testnet.concordium.com',
};

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith('--')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(a);
    }
  }
  return { positionals, flags };
}

let nonTtyLinesPromise = null;
let nonTtyLineCursor = 0;

function readNextNonTtyLine() {
  if (!nonTtyLinesPromise) {
    nonTtyLinesPromise = new Promise((resolve) => {
      const lines = [];
      const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
      rl.on('line', (line) => lines.push(line));
      rl.on('close', () => resolve(lines));
    });
  }
  return nonTtyLinesPromise.then((lines) => String(lines[nonTtyLineCursor++] ?? '').trim());
}

function promptSecret(promptText) {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY) {
      readNextNonTtyLine().then(resolve);
      return;
    }
    process.stderr.write(promptText);
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const onData = (ch) => {
      if (ch === '\r' || ch === '\n' || ch === '\u0004') {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.removeListener('data', onData);
        process.stderr.write('\n');
        resolve(value.trim());
      } else if (ch === '\u0003') {
        stdin.setRawMode(false);
        process.exit(130);
      } else if (ch === '\u007f' || ch === '\b') {
        value = value.slice(0, -1);
      } else {
        value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

function ed25519KeyPairFromSeedHex(seedHex) {
  const clean = String(seedHex || '').trim().toLowerCase().replace(/^0x/, '');
  if (!/^[0-9a-f]{64}$/.test(clean)) {
    throw new Error('Concordium Ed25519 signing key must be exactly 32 bytes (64 hex characters).');
  }
  const pkcs8Prefix = Buffer.from('302e020100300506032b657004220420', 'hex');
  const privKeyObj = createPrivateKey({
    key: Buffer.concat([pkcs8Prefix, Buffer.from(clean, 'hex')]),
    format: 'der',
    type: 'pkcs8',
  });
  const pubDer = createPublicKey(privKeyObj).export({ format: 'der', type: 'spki' });
  const publicKeyHex = Buffer.from(pubDer).subarray(-32).toString('hex');
  return { privateKeyHex: clean, privKeyObj, publicKeyHex };
}

function verifyRawEd25519Hex(publicKeyHex, message, signatureHex) {
  try {
    const pubRaw = Buffer.from(String(publicKeyHex || '').trim().toLowerCase().replace(/^0x/, ''), 'hex');
    const sigRaw = Buffer.from(String(signatureHex || '').trim().toLowerCase().replace(/^0x/, ''), 'hex');
    if (pubRaw.length !== 32 || sigRaw.length !== 64) return false;
    const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
    const keyObj = createPublicKey({ key: Buffer.concat([spkiPrefix, pubRaw]), format: 'der', type: 'spki' });
    return cryptoVerify(null, Buffer.from(message, 'utf8'), keyObj, sigRaw);
  } catch {
    return false;
  }
}

function extractSigningKeyFromInput(rawInput) {
  const trimmed = String(rawInput || '').trim();
  if (/^(0x)?[0-9a-fA-F]{64}$/.test(trimmed)) {
    return trimmed.replace(/^0x/i, '').toLowerCase();
  }
  try {
    const parsed = JSON.parse(trimmed);
    const creds = parsed?.value?.accountKeys?.keys;
    if (creds && typeof creds === 'object') {
      const credIndices = Object.keys(creds);
      if (credIndices.length !== 1) {
        throw new Error('Unsupported multi-credential export layout: treasury account must use a single active credential.');
      }
      const credObj = creds[credIndices[0]];
      const keyIndices = Object.keys(credObj?.keys || {});
      if (keyIndices.length !== 1) {
        throw new Error('Unsupported multi-key credential layout: treasury account must use a single Ed25519 signing key.');
      }
      const signKey = credObj.keys[keyIndices[0]]?.signKey;
      if (typeof signKey === 'string' && /^[0-9a-fA-F]{64}$/.test(signKey)) {
        return signKey.toLowerCase();
      }
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Unsupported ')) throw err;
  }
  throw new Error('Input must be a 64-hex Ed25519 Concordium signing key or single-key Concordium account export JSON.');
}

async function verifyFinalizedOnChainAccount(network, address, expectedPublicKeyHex) {
  const { ConcordiumGRPCNodeClient, credentials } = await import('@concordium/web-sdk/nodejs');
  const grpcHost = process.env.AGENT_OS_CONCORDIUM_GRPC_HOST?.trim() || DEFAULT_GRPC_HOST[network];
  const grpcPort = Number(process.env.AGENT_OS_CONCORDIUM_GRPC_PORT || 20000);
  const client = new ConcordiumGRPCNodeClient(grpcHost, grpcPort, credentials.createSsl());
  const info = await client.getAccountInfo(AccountAddress.fromBase58(address));
  const accountThreshold = info?.accountThreshold;
  if (typeof accountThreshold !== 'number' || !Number.isInteger(accountThreshold) || accountThreshold < 1) {
    throw new Error('On-chain account is missing valid accountThreshold metadata; refusing to seal.');
  }
  if (accountThreshold !== 1) {
    throw new Error(`Unsupported accountThreshold=${accountThreshold} (must be 1 for single-key treasury signer).`);
  }
  const accountCreds = info?.accountCredentials || {};
  for (const [cIdxStr, credObj] of Object.entries(accountCreds)) {
    const cpk = credObj?.value?.contents?.credentialPublicKeys;
    if (!cpk) continue;
    if (typeof cpk.threshold !== 'number' || !Number.isInteger(cpk.threshold) || cpk.threshold < 1) {
      throw new Error(`Credential ${cIdxStr} is missing valid threshold metadata; refusing to seal.`);
    }
    for (const [kIdxStr, keyObj] of Object.entries(cpk.keys || {})) {
      if (typeof keyObj?.verifyKey === 'string' && keyObj.verifyKey.toLowerCase() === expectedPublicKeyHex) {
        if (cpk.threshold !== 1) {
          throw new Error(`Matched key on credential ${cIdxStr} has threshold=${cpk.threshold} (must be 1).`);
        }
        return {
          credentialIndex: Number(cIdxStr),
          keyIndex: Number(kIdxStr),
          accountThreshold,
          credentialThreshold: cpk.threshold,
        };
      }
    }
  }
  throw new Error(`Derived signing public key does not match any active finalized credential on ${network}.`);
}

function sealKeystore({ network, address, signingKeyHex, passphrase, authorityPublicKeyHex }) {
  if (!passphrase || passphrase.length < 12) {
    throw new Error('Treasury keystore passphrase must be at least 12 characters.');
  }
  AccountAddress.fromBase58(address);
  const kp = ed25519KeyPairFromSeedHex(signingKeyHex);
  // Local proof-of-possession check before sealing
  const popMsg = `agent-os-treasury-init-pop-v1:${network}:${randomBytes(16).toString('hex')}`;
  const popSig = cryptoSign(null, Buffer.from(popMsg, 'utf8'), kp.privKeyObj).toString('hex');
  if (!verifyRawEd25519Hex(kp.publicKeyHex, popMsg, popSig)) {
    throw new Error('Local Ed25519 proof-of-possession check failed.');
  }
  if (authorityPublicKeyHex && !/^[0-9a-f]{64}$/i.test(authorityPublicKeyHex)) {
    throw new Error('authorityPublicKeyHex must be 64 hex characters.');
  }
  const salt = randomBytes(16);
  const key = scryptSync(passphrase, salt, 32, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: SCRYPT_MAXMEM });
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(
    JSON.stringify({
      signingKeyHex,
      address,
      network,
      authorityPublicKeyHex: authorityPublicKeyHex ? authorityPublicKeyHex.toLowerCase() : undefined,
    }),
    'utf8',
  );
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  plaintext.fill(0);
  key.fill(0);
  return {
    schema: 'agent-os-treasury-keystore/v2',
    network,
    address,
    publicKeyHex: kp.publicKeyHex,
    authorityPublicKeyHex: authorityPublicKeyHex ? authorityPublicKeyHex.toLowerCase() : undefined,
    createdAt: new Date().toISOString(),
    kdf: { algorithm: 'scrypt', N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, saltHex: salt.toString('hex') },
    cipher: {
      algorithm: 'aes-256-gcm',
      ivHex: iv.toString('hex'),
      authTagHex: authTag.toString('hex'),
      ciphertextHex: encrypted.toString('hex'),
    },
  };
}

function unsealKeystore(envelope, passphrase) {
  if (envelope?.schema !== 'agent-os-treasury-keystore/v1' && envelope?.schema !== 'agent-os-treasury-keystore/v2') {
    throw new Error('Invalid treasury keystore schema.');
  }
  const key = scryptSync(passphrase, Buffer.from(envelope.kdf.saltHex, 'hex'), 32, {
    N: envelope.kdf.N,
    r: envelope.kdf.r,
    p: envelope.kdf.p,
    maxmem: SCRYPT_MAXMEM,
  });
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.cipher.ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(envelope.cipher.authTagHex, 'hex'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(envelope.cipher.ciphertextHex, 'hex')),
    decipher.final(),
  ]);
  key.fill(0);
  try {
    const payload = JSON.parse(decrypted.toString('utf8'));
    if (payload.address !== envelope.address || payload.network !== envelope.network) {
      throw new Error('Decrypted treasury identity fields do not match keystore header.');
    }
    const kp = ed25519KeyPairFromSeedHex(payload.signingKeyHex);
    if (kp.publicKeyHex !== envelope.publicKeyHex) {
      throw new Error('Decrypted treasury signing key does not match keystore publicKeyHex.');
    }
    return {
      network: payload.network,
      address: payload.address,
      authorityPublicKeyHex: payload.authorityPublicKeyHex || envelope.authorityPublicKeyHex || undefined,
      ...kp,
    };
  } finally {
    decrypted.fill(0);
  }
}

function computeExpectedDigest(req) {
  return createHash('sha256')
    .update(
      JSON.stringify({
        schema: 'agent-os-treasury-payout-auth/v2',
        payoutId: req.payoutId,
        purpose: req.purpose,
        sourceRecordId: req.sourceRecordId,
        network: req.network,
        treasuryAddress: req.treasuryAddress,
        destination: req.destination,
        amountAtomic: req.amountAtomic,
        feePayer: req.feePayer,
        estimatedFeeAtomic: req.estimatedFeeAtomic,
        nonce: req.nonce,
        expiryUnixSec: req.expiryUnixSec,
        approvalNonce: req.approvalNonce,
        approvalExpiresAt: req.approvalExpiresAt,
      }),
      'utf8',
    )
    .digest('hex');
}

function loadPersistentJournal(journalPath) {
  if (!journalPath || !existsSync(journalPath)) {
    return { payouts: new Map(), usedApprovalNonces: new Map() };
  }
  const raw = JSON.parse(readFileSync(journalPath, 'utf8'));
  const payouts = new Map();
  const usedApprovalNonces = new Map();
  for (const [k, v] of Object.entries(raw?.payouts || {})) {
    payouts.set(k, v);
  }
  for (const [k, v] of Object.entries(raw?.usedApprovalNonces || {})) {
    usedApprovalNonces.set(k, v);
  }
  return { payouts, usedApprovalNonces };
}

function savePersistentJournal(journalPath, payouts, usedApprovalNonces) {
  if (!journalPath) return;
  mkdirSync(dirname(journalPath), { recursive: true, mode: 0o700 });
  const payload = JSON.stringify(
    {
      schema: 'agent-os-treasury-signer-journal/v1',
      updatedAt: new Date().toISOString(),
      payouts: Object.fromEntries(payouts.entries()),
      usedApprovalNonces: Object.fromEntries(usedApprovalNonces.entries()),
    },
    null,
    2,
  );
  const tmpPath = `${journalPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmpPath, payload + '\n', { encoding: 'utf8', mode: 0o600 });
  renameSync(tmpPath, journalPath);
  try {
    chmodSync(journalPath, 0o600);
  } catch {
    // Windows fallback
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > 64 * 1024) {
        req.destroy();
        reject(new Error('Request payload too large.'));
        return;
      }
      chunks.push(Buffer.from(c));
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(new Error('Invalid JSON payload.'));
      }
    });
    req.on('error', reject);
  });
}

async function runInitAuthority(flags) {
  const outKeyPath = String(flags['out-key'] || '').trim();
  if (!outKeyPath) {
    console.error('Usage: agent-os-treasury-signer.mjs init-authority --out-key <path>');
    process.exit(1);
  }
  if (existsSync(outKeyPath)) {
    console.error(`Error: Refusing to overwrite existing authority key file at ${outKeyPath}.`);
    process.exit(1);
  }
  const seed = randomBytes(32).toString('hex');
  const kp = ed25519KeyPairFromSeedHex(seed);
  mkdirSync(dirname(outKeyPath), { recursive: true, mode: 0o700 });
  writeFileSync(outKeyPath, kp.privateKeyHex + '\n', { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(outKeyPath, 0o600);
  } catch {
    // Windows fallback
  }
  console.log(
    JSON.stringify(
      {
        ok: true,
        authorityKeyPath: outKeyPath,
        authorityPublicKeyHex: kp.publicKeyHex,
        note: 'Seal authorityKeyPath with systemd-creds encrypt for agentos-payout, remove plaintext file, and pin authorityPublicKeyHex in agentos-treasury.',
      },
      null,
      2,
    ),
  );
}

async function runInit(flags) {
  const keystorePath = String(flags.keystore || process.env.AGENT_OS_TREASURY_KEYSTORE || '').trim();
  const network = String(flags.network || process.env.AGENT_OS_TREASURY_NETWORK || '').trim();
  const address = String(flags.address || process.env.AGENT_OS_TREASURY_ADDRESS || '').trim();
  const authorityPublicKeyHex = String(
    flags['authority-pubkey'] || process.env.AGENT_OS_TREASURY_AUTHORITY_PUBKEY_HEX || '',
  )
    .trim()
    .toLowerCase();
  const skipOnlineCheck = flags['skip-online-check'] === true;

  if (!keystorePath || !address || (network !== 'ccd:mainnet' && network !== 'ccd:testnet')) {
    console.error(
      'Usage: agent-os-treasury-signer.mjs init --keystore <path> --network <ccd:mainnet|ccd:testnet> --address <ccdAddress> [--authority-pubkey <64-hex>]',
    );
    process.exit(1);
  }
  if (existsSync(keystorePath)) {
    console.error(`Error: Refusing to overwrite existing keystore at ${keystorePath}. Rotate explicitly instead.`);
    process.exit(1);
  }
  if (flags.key || flags.passphrase) {
    console.error('Refusing --key or --passphrase CLI flags (never pass secrets in process arguments). Use the private TTY prompt.');
    process.exit(1);
  }

  const rawKeyInput = await promptSecret('Enter Concordium treasury signing key (64-hex or wallet export JSON): ');
  const signingKeyHex = extractSigningKeyFromInput(rawKeyInput);
  const derived = ed25519KeyPairFromSeedHex(signingKeyHex);

  let onChainVerification = null;
  if (!skipOnlineCheck) {
    onChainVerification = await verifyFinalizedOnChainAccount(network, address, derived.publicKeyHex);
  }

  const pass1 = await promptSecret('Create strong keystore passphrase (min 12 chars): ');
  const pass2 = await promptSecret('Confirm keystore passphrase: ');
  if (pass1 !== pass2) {
    console.error('Error: Passphrases do not match.');
    process.exit(1);
  }
  const sealed = sealKeystore({
    network,
    address,
    signingKeyHex,
    passphrase: pass1,
    authorityPublicKeyHex: authorityPublicKeyHex || undefined,
  });
  mkdirSync(dirname(keystorePath), { recursive: true, mode: 0o700 });
  writeFileSync(keystorePath, JSON.stringify(sealed, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(keystorePath, 0o600);
  } catch {
    // Windows fallback
  }
  // Never emit treasury address or key material in logs!
  console.log(
    JSON.stringify(
      {
        ok: true,
        keystorePath,
        network,
        publicKeyHex: sealed.publicKeyHex,
        authorityPublicKeyPinned: Boolean(sealed.authorityPublicKeyHex),
        onChainVerified: Boolean(onChainVerification),
        credentialIndex: onChainVerification?.credentialIndex ?? null,
        keyIndex: onChainVerification?.keyIndex ?? null,
        note: 'Encrypted treasury keystore sealed (mode 0600). Next: configure systemd LoadCredentialEncrypted and start serve.',
      },
      null,
      2,
    ),
  );
}

async function runServe(flags) {
  const keystorePath = String(flags.keystore || process.env.AGENT_OS_TREASURY_KEYSTORE || '').trim();
  const expectedNetwork = String(flags.network || process.env.AGENT_OS_TREASURY_NETWORK || '').trim();
  const expectedAddress = String(flags.address || process.env.AGENT_OS_TREASURY_ADDRESS || '').trim();
  const socketPath = String(flags.socket || process.env.AGENT_OS_TREASURY_SOCKET || '').trim();
  const stateDir = String(
    flags['state-dir'] || process.env.AGENT_OS_TREASURY_STATE_DIR || process.env.STATE_DIRECTORY || '',
  ).trim();
  const host = String(flags.host || process.env.AGENT_OS_TREASURY_HOST || '127.0.0.1').trim();
  const port = Number(flags.port || process.env.AGENT_OS_TREASURY_PORT || 0);

  if (!keystorePath || !existsSync(keystorePath)) {
    console.error('Error: AGENT_OS_TREASURY_KEYSTORE file not found.');
    process.exit(1);
  }
  if (!socketPath && (!port || (host !== '127.0.0.1' && host !== '::1'))) {
    console.error('Error: Provide AGENT_OS_TREASURY_SOCKET (unix socket) or loopback --host 127.0.0.1 --port <N>.');
    process.exit(1);
  }

  let passphrase = '';
  const credDir = process.env.CREDENTIALS_DIRECTORY;
  if (credDir && existsSync(join(credDir, 'treasury_passphrase'))) {
    passphrase = readFileSync(join(credDir, 'treasury_passphrase'), 'utf8').trim();
  } else if (process.env.AGENT_OS_TREASURY_PASSPHRASE_FILE && existsSync(process.env.AGENT_OS_TREASURY_PASSPHRASE_FILE)) {
    passphrase = readFileSync(process.env.AGENT_OS_TREASURY_PASSPHRASE_FILE, 'utf8').trim();
  } else {
    passphrase = await promptSecret('Unlock treasury keystore passphrase: ');
  }

  const envelope = JSON.parse(readFileSync(keystorePath, 'utf8'));
  const unlocked = unsealKeystore(envelope, passphrase);
  passphrase = '';
  if (expectedNetwork && unlocked.network !== expectedNetwork) {
    console.error(`Error: Keystore network (${unlocked.network}) != configured network (${expectedNetwork}).`);
    process.exit(1);
  }
  if (expectedAddress && unlocked.address !== expectedAddress) {
    console.error('Error: Keystore account does not match configured operator treasury address.');
    process.exit(1);
  }

  const configuredAuthorityPubKey = String(
    flags['authority-pubkey'] ||
      process.env.AGENT_OS_TREASURY_AUTHORITY_PUBKEY_HEX ||
      unlocked.authorityPublicKeyHex ||
      '',
  )
    .trim()
    .toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(configuredAuthorityPubKey)) {
    console.error(
      'Error: Missing valid 64-hex Payout Authority public key (AGENT_OS_TREASURY_AUTHORITY_PUBKEY_HEX or keystore authorityPublicKeyHex). Refusing to start unauthenticated signer.',
    );
    process.exit(1);
  }
  if (unlocked.authorityPublicKeyHex && unlocked.authorityPublicKeyHex !== configuredAuthorityPubKey) {
    console.error('Error: Configured authority public key does not match keystore-pinned authority public key.');
    process.exit(1);
  }

  const journalPath = stateDir ? join(stateDir, 'payout-journal.json') : '';
  const journal = loadPersistentJournal(journalPath);
  const signedPayoutHistory = journal.payouts;
  const usedApprovalNonces = journal.usedApprovalNonces;

  const ccdSigner = buildAccountSigner(unlocked.privateKeyHex);

  const server = createServer(async (req, res) => {
    const sendJson = (obj, status = 200) => {
      const payload = JSON.stringify(obj);
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(payload);
    };

    try {
      if (req.method === 'GET' && req.url === '/health') {
        return sendJson({
          ok: true,
          network: unlocked.network,
          publicKeyHex: unlocked.publicKeyHex,
          authorityEnforced: true,
          durableJournal: Boolean(journalPath),
          signedPayoutCount: signedPayoutHistory.size,
        });
      }

      if (req.method === 'POST' && req.url === '/v1/challenge') {
        const body = await readJsonBody(req);
        const nonceHex = String(body.challengeNonceHex || '').trim();
        if (!/^[0-9a-f]{32,128}$/i.test(nonceHex)) {
          return sendJson({ ok: false, error: 'challengeNonceHex must be 16..64 bytes hex.' }, 400);
        }
        if (body.network !== unlocked.network || body.treasuryAddress !== unlocked.address) {
          return sendJson({ ok: false, error: 'Network or treasury address mismatch.' }, 403);
        }
        const challengeMessage = `agent-os-treasury-readiness-v1:${unlocked.network}:${unlocked.address}:${nonceHex}`;
        const sigBuf = cryptoSign(null, Buffer.from(challengeMessage, 'utf8'), unlocked.privKeyObj);
        return sendJson({
          ok: true,
          network: unlocked.network,
          treasuryAddress: unlocked.address,
          publicKeyHex: unlocked.publicKeyHex,
          challengeMessage,
          ed25519SignatureHex: sigBuf.toString('hex'),
          verifiedAt: new Date().toISOString(),
        });
      }

      if (req.method === 'POST' && req.url === '/v1/sign-payout') {
        const body = await readJsonBody(req);
        const nowSec = Math.floor(Date.now() / 1000);
        if (
          !body.payoutId ||
          typeof body.payoutId !== 'string' ||
          !body.sourceRecordId ||
          typeof body.sourceRecordId !== 'string' ||
          !ALLOWED_PURPOSES.has(body.purpose) ||
          body.network !== unlocked.network ||
          body.treasuryAddress !== unlocked.address ||
          typeof body.destination !== 'string' ||
          !/^\d+$/.test(String(body.amountAtomic || '')) ||
          BigInt(body.amountAtomic) <= 0n ||
          (body.feePayer !== 'buyer' && body.feePayer !== 'operator') ||
          !/^\d+$/.test(String(body.estimatedFeeAtomic || '')) ||
          !/^\d+$/.test(String(body.nonce || '')) ||
          BigInt(body.nonce) < 1n ||
          !Number.isSafeInteger(body.expiryUnixSec) ||
          typeof body.approvalNonce !== 'string' ||
          !/^[0-9a-f]{16,128}$/i.test(body.approvalNonce) ||
          !Number.isSafeInteger(body.approvalExpiresAt) ||
          typeof body.authoritySignatureHex !== 'string' ||
          !/^[0-9a-f]{128}$/i.test(body.authoritySignatureHex)
        ) {
          return sendJson({ ok: false, error: 'Refused: invalid or arbitrary payout signing request.' }, 400);
        }
        if (body.approvalExpiresAt < nowSec - 15 || body.approvalExpiresAt > nowSec + 600) {
          return sendJson({ ok: false, error: 'Refused: payout approval expired or outside allowed validity window.' }, 403);
        }
        try {
          AccountAddress.fromBase58(body.destination);
        } catch {
          return sendJson({ ok: false, error: 'Refused: invalid destination Concordium address.' }, 400);
        }
        const expectedDigest = computeExpectedDigest(body);
        if (body.authorizationDigest !== expectedDigest) {
          return sendJson({ ok: false, error: 'Refused: payout authorizationDigest mismatch.' }, 403);
        }
        if (
          !verifyRawEd25519Hex(
            configuredAuthorityPubKey,
            `agent-os-payout-auth-v2:${expectedDigest}`,
            body.authoritySignatureHex,
          )
        ) {
          return sendJson(
            { ok: false, error: 'Refused: independent Payout Authority signature verification failed.' },
            403,
          );
        }

        const prevNonceOwner = usedApprovalNonces.get(body.approvalNonce);
        if (prevNonceOwner && prevNonceOwner !== body.payoutId) {
          return sendJson({ ok: false, error: 'Refused: single-use approvalNonce already consumed by another payout.' }, 409);
        }

        const prev = signedPayoutHistory.get(body.payoutId);
        if (prev) {
          // Idempotent replay only if core economic terms match exactly
          if (
            prev.purpose !== body.purpose ||
            prev.sourceRecordId !== body.sourceRecordId ||
            prev.destination !== body.destination ||
            prev.amountAtomic !== body.amountAtomic ||
            prev.nonce !== body.nonce ||
            prev.expiryUnixSec !== body.expiryUnixSec
          ) {
            return sendJson({ ok: false, error: 'Refused: payoutId already signed with different terms.' }, 409);
          }
          return sendJson({
            ok: true,
            payoutId: body.payoutId,
            network: unlocked.network,
            treasuryAddress: unlocked.address,
            destination: body.destination,
            amountAtomic: body.amountAtomic,
            nonce: body.nonce,
            expiryUnixSec: body.expiryUnixSec,
            authorizationDigest: expectedDigest,
            txHash: prev.txHash,
            signature: prev.signature,
          });
        }

        const tx = {
          header: {
            expiry: TransactionExpiry.fromEpochSeconds(BigInt(body.expiryUnixSec)),
            nonce: SequenceNumber.create(BigInt(body.nonce)),
            sender: AccountAddress.fromBase58(unlocked.address),
          },
          payload: {
            amount: CcdAmount.fromMicroCcd(BigInt(body.amountAtomic)),
            toAddress: AccountAddress.fromBase58(body.destination),
          },
          type: AccountTransactionType.Transfer,
        };
        const signature = await signTransaction(tx, ccdSigner);
        const txHash = getAccountTransactionHash(tx, signature).toString();
        signedPayoutHistory.set(body.payoutId, {
          payoutId: body.payoutId,
          purpose: body.purpose,
          sourceRecordId: body.sourceRecordId,
          destination: body.destination,
          amountAtomic: body.amountAtomic,
          nonce: body.nonce,
          expiryUnixSec: body.expiryUnixSec,
          authorizationDigest: expectedDigest,
          txHash,
          signature,
          signedAt: new Date().toISOString(),
        });
        usedApprovalNonces.set(body.approvalNonce, body.payoutId);
        savePersistentJournal(journalPath, signedPayoutHistory, usedApprovalNonces);

        return sendJson({
          ok: true,
          payoutId: body.payoutId,
          network: unlocked.network,
          treasuryAddress: unlocked.address,
          destination: body.destination,
          amountAtomic: body.amountAtomic,
          nonce: body.nonce,
          expiryUnixSec: body.expiryUnixSec,
          authorizationDigest: expectedDigest,
          txHash,
          signature,
        });
      }

      return sendJson({ ok: false, error: 'Not found. Arbitrary signing endpoints do not exist.' }, 404);
    } catch (err) {
      return sendJson({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  if (socketPath) {
    if (existsSync(socketPath)) {
      try {
        unlinkSync(socketPath);
      } catch {
        // ignore
      }
    }
    server.listen(socketPath, () => {
      try {
        chmodSync(socketPath, 0o660);
      } catch {
        // ignore on Windows named pipe
      }
      console.error(
        `[agent-os-treasury-signer] Listening on unix://${socketPath} (${unlocked.network}, key=${unlocked.publicKeyHex.slice(0, 12)}…, durableJournal=${Boolean(journalPath)})`,
      );
    });
  } else {
    server.listen(port, host, () => {
      console.error(
        `[agent-os-treasury-signer] Listening on http://${host}:${port} (${unlocked.network}, key=${unlocked.publicKeyHex.slice(0, 12)}…, durableJournal=${Boolean(journalPath)})`,
      );
    });
  }
}

const { positionals, flags } = parseArgs(process.argv.slice(2));
const cmd = positionals[0];
if (cmd === 'init-authority') {
  runInitAuthority(flags).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
} else if (cmd === 'init') {
  runInit(flags).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
} else if (cmd === 'serve') {
  runServe(flags).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
} else {
  console.error(
    'Usage:\n  agent-os-treasury-signer.mjs init-authority --out-key <path>\n  agent-os-treasury-signer.mjs init --keystore <path> --network <ccd:mainnet|ccd:testnet> --address <addr> [--authority-pubkey <64-hex>]\n  agent-os-treasury-signer.mjs serve [--keystore <path>] [--state-dir <dir>] [--socket <path> | --host 127.0.0.1 --port <N>]',
  );
  process.exit(1);
}
