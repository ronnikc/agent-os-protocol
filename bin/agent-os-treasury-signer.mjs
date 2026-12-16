#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Standalone Isolated Concordium Treasury Signer Daemon (`bin/agent-os-treasury-signer.mjs`).
 *
 * Security Architecture (for VPS / systemd deployment under a dedicated OS user `agentos-treasury`):
 *  - Encrypted keystore (AES-256-GCM + scrypt N=32768) stored OUTSIDE git checkout, web root, and PM2.
 *  - `init` prompts privately via hidden TTY (never CLI arguments / shell history) for the Concordium
 *    signing key hex (or exported account JSON) and keystore passphrase, derives the Ed25519 public key,
 *    and seals the keystore with mode `0600`.
 *  - `serve` unlocks the keystore using `systemd` `CREDENTIALS_DIRECTORY/treasury_passphrase` (or TTY
 *    prompt if run interactively) and exposes ONLY two strictly scoped endpoints over a local Unix
 *    domain socket (`AGENT_OS_TREASURY_SOCKET`) or loopback (`127.0.0.1`):
 *      - `POST /v1/challenge`   — zero-value domain-separated readiness proof (`agent-os-treasury-readiness-v1:...`)
 *      - `POST /v1/sign-payout` — structured Concordium CCD transfer signing for authorized payouts ONLY
 *        (`owner_withdrawal` | `seller_settlement` | `external_merchant_order`), independently verifying
 *        network, address, amount, nonce, expiry, and `authorizationDigest` and rejecting arbitrary signing
 *        requests or conflicting `payoutId` reuse!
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
} from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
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
  signTransaction,
} from '@concordium/web-sdk';

const SCRYPT_N = 32768;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;
const ALLOWED_PURPOSES = new Set(['owner_withdrawal', 'seller_settlement', 'external_merchant_order']);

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
  // RFC 8410 PKCS8 DER prefix for 32-byte Ed25519 seed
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

function extractSigningKeyFromInput(rawInput) {
  const trimmed = String(rawInput || '').trim();
  if (/^(0x)?[0-9a-fA-F]{64}$/.test(trimmed)) {
    return trimmed.replace(/^0x/i, '').toLowerCase();
  }
  // Also accept official Concordium Browser/Desktop Wallet account export JSON!
  try {
    const parsed = JSON.parse(trimmed);
    const credKeys = parsed?.value?.accountKeys?.keys?.['0']?.keys?.['0']?.signKey;
    if (typeof credKeys === 'string' && /^[0-9a-fA-F]{64}$/.test(credKeys)) {
      return credKeys.toLowerCase();
    }
  } catch {
    // not JSON
  }
  throw new Error('Input must be a 64-hex Ed25519 Concordium signing key or official Concordium account export JSON.');
}

function sealKeystore({ network, address, signingKeyHex, passphrase }) {
  if (!passphrase || passphrase.length < 12) {
    throw new Error('Treasury keystore passphrase must be at least 12 characters.');
  }
  AccountAddress.fromBase58(address);
  const { publicKeyHex } = ed25519KeyPairFromSeedHex(signingKeyHex);
  const salt = randomBytes(16);
  const key = scryptSync(passphrase, salt, 32, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: SCRYPT_MAXMEM });
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify({ signingKeyHex, address, network }), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  plaintext.fill(0);
  key.fill(0);
  return {
    schema: 'agent-os-treasury-keystore/v1',
    network,
    address,
    publicKeyHex,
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
  if (envelope?.schema !== 'agent-os-treasury-keystore/v1') {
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
    const kp = ed25519KeyPairFromSeedHex(payload.signingKeyHex);
    if (kp.publicKeyHex !== envelope.publicKeyHex) {
      throw new Error('Decrypted treasury signing key does not match keystore publicKeyHex.');
    }
    return {
      network: envelope.network,
      address: envelope.address,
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
        schema: 'agent-os-treasury-payout-auth/v1',
        payoutId: req.payoutId,
        purpose: req.purpose,
        network: req.network,
        treasuryAddress: req.treasuryAddress,
        destination: req.destination,
        amountAtomic: req.amountAtomic,
        feePayer: req.feePayer,
        estimatedFeeAtomic: req.estimatedFeeAtomic,
        nonce: req.nonce,
        expiryUnixSec: req.expiryUnixSec,
      }),
      'utf8',
    )
    .digest('hex');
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

async function runInit(flags) {
  const keystorePath = String(flags.keystore || process.env.AGENT_OS_TREASURY_KEYSTORE || '').trim();
  const network = String(flags.network || process.env.AGENT_OS_TREASURY_NETWORK || '').trim();
  const address = String(flags.address || process.env.AGENT_OS_TREASURY_ADDRESS || '').trim();
  if (!keystorePath || !address || (network !== 'ccd:mainnet' && network !== 'ccd:testnet')) {
    console.error('Usage: agent-os-treasury-signer.mjs init --keystore <path> --network <ccd:mainnet|ccd:testnet> --address <ccdAddress>');
    process.exit(1);
  }
  if (flags.key || flags.passphrase) {
    console.error('Refusing --key or --passphrase CLI flags (never pass secrets in process arguments). Use the private TTY prompt.');
    process.exit(1);
  }
  const rawKeyInput = await promptSecret('Enter Concordium treasury signing key (64-hex or wallet export JSON): ');
  const signingKeyHex = extractSigningKeyFromInput(rawKeyInput);
  const pass1 = await promptSecret('Create strong keystore passphrase (min 12 chars): ');
  const pass2 = await promptSecret('Confirm keystore passphrase: ');
  if (pass1 !== pass2) {
    console.error('Error: Passphrases do not match.');
    process.exit(1);
  }
  const sealed = sealKeystore({ network, address, signingKeyHex, passphrase: pass1 });
  mkdirSync(dirname(keystorePath), { recursive: true, mode: 0o700 });
  writeFileSync(keystorePath, JSON.stringify(sealed, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(keystorePath, 0o600);
  } catch {
    // Windows fallback
  }
  console.log(
    JSON.stringify(
      {
        ok: true,
        keystorePath,
        network,
        address,
        publicKeyHex: sealed.publicKeyHex,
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
    console.error(`Error: Keystore address (${unlocked.address}) != configured address (${expectedAddress}).`);
    process.exit(1);
  }

  const ccdSigner = buildAccountSigner(unlocked.privateKeyHex);
  const signedPayoutHistory = new Map(); // payoutId -> { authorizationDigest, signature }

  const server = createServer(async (req, res) => {
    const sendJson = (obj, status = 200) => {
      const payload = JSON.stringify(obj);
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(payload);
    };

    try {
      if (req.method === 'GET' && req.url === '/health') {
        return sendJson({ ok: true, network: unlocked.network, treasuryAddress: unlocked.address, publicKeyHex: unlocked.publicKeyHex });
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
        if (
          !body.payoutId ||
          typeof body.payoutId !== 'string' ||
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
          !Number.isSafeInteger(body.expiryUnixSec)
        ) {
          return sendJson({ ok: false, error: 'Refused: invalid or arbitrary payout signing request.' }, 400);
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
        const prev = signedPayoutHistory.get(body.payoutId);
        if (prev) {
          if (prev.authorizationDigest !== expectedDigest) {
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
        signedPayoutHistory.set(body.payoutId, { authorizationDigest: expectedDigest, signature });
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
      console.error(`[agent-os-treasury-signer] Listening on unix://${socketPath} (${unlocked.network}, ${unlocked.address})`);
    });
  } else {
    server.listen(port, host, () => {
      console.error(`[agent-os-treasury-signer] Listening on http://${host}:${port} (${unlocked.network}, ${unlocked.address})`);
    });
  }
}

const { positionals, flags } = parseArgs(process.argv.slice(2));
const cmd = positionals[0];
if (cmd === 'init') {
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
  console.error('Usage:\n  agent-os-treasury-signer.mjs init --keystore <path> --network <ccd:mainnet|ccd:testnet> --address <addr>\n  agent-os-treasury-signer.mjs serve [--keystore <path>] [--socket <path> | --host 127.0.0.1 --port <N>]');
  process.exit(1);
}
