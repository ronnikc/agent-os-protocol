// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Hybrid Post-Quantum Key Encapsulation (`x25519-mlkem768-v1`, Open Protocol v1.2 — AO-26C).
 *
 * Eliminates Harvest-Now, Decrypt-Later (HNDL) exposure across Workstation Bridge pairing,
 * E2EE Sync key wrapping, and Mobile Companion bootstrap by combining:
 *   1. Classical `X25519` ECDH shared secret (32 bytes, Node native crypto)
 *   2. Post-Quantum `ML-KEM-768` (NIST FIPS-203) shared secret (32 bytes via pluggable provider)
 *   3. Domain-separated `HKDF-SHA256` transcript combiner binding both public keys & ciphertexts
 *   4. Authenticated `AES-256-GCM` encryption (96-bit random IV + AAD)
 *
 * Compromise of either X25519 OR ML-KEM-768 alone never compromises the derived session key.
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} from 'node:crypto';

export const HYBRID_KEM_PROTOCOL = 'x25519-mlkem768-v1' as const;
export const HYBRID_KEM_DOMAIN_PREFIX = 'agent-os-hybrid-kem-v1:' as const;
export const KEM_DOWNGRADE_REJECTED_CODE = 'KEM_DOWNGRADE_REJECTED' as const;
export const KEM_DECAPSULATION_FAILED_CODE = 'KEM_DECAPSULATION_FAILED' as const;

export interface HybridKemMlKemProvider {
  readonly algorithm: 'ML-KEM-768';
  readonly nistFips: 'FIPS-203';
  readonly providerId: string;
  keygen(seed?: Uint8Array): { publicKey: Uint8Array; secretKey: Uint8Array };
  encapsulate(peerPublicKey: Uint8Array): { cipherText: Uint8Array; sharedSecret: Uint8Array };
  decapsulate(cipherText: Uint8Array, secretKey: Uint8Array): Uint8Array;
}

export interface HybridKemPublicBundle {
  protocol: typeof HYBRID_KEM_PROTOCOL;
  x25519PublicKeyDerBase64Url: string;
  mlKem768PublicKeyBase64Url: string;
}

export interface HybridKemKeyPair {
  publicBundle: HybridKemPublicBundle;
  x25519PrivateKeyDerBase64Url: string;
  mlKem768SecretKey: Uint8Array;
}

export interface HybridKemEncryptedEnvelope {
  protocol: typeof HYBRID_KEM_PROTOCOL;
  context: string;
  ephemeralX25519PublicKeyDerBase64Url: string;
  mlKem768CiphertextBase64Url: string;
  ivBase64Url: string;
  authTagBase64Url: string;
  ciphertextBase64Url: string;
  transcriptSha256: string;
}

function sha256Buf(parts: readonly Buffer[]): Buffer {
  const h = createHash('sha256');
  for (const p of parts) h.update(p);
  return h.digest();
}

/** Generates a combined `X25519 + ML-KEM-768` recipient keypair. */
export function generateHybridKemKeyPair(mlKem: HybridKemMlKemProvider): HybridKemKeyPair {
  const x25519 = generateKeyPairSync('x25519');
  const x25519PubDer = x25519.publicKey.export({ type: 'spki', format: 'der' });
  const x25519PrivDer = x25519.privateKey.export({ type: 'pkcs8', format: 'der' });
  const mlKp = mlKem.keygen();
  return {
    publicBundle: {
      protocol: HYBRID_KEM_PROTOCOL,
      x25519PublicKeyDerBase64Url: x25519PubDer.toString('base64url'),
      mlKem768PublicKeyBase64Url: Buffer.from(mlKp.publicKey).toString('base64url'),
    },
    x25519PrivateKeyDerBase64Url: x25519PrivDer.toString('base64url'),
    mlKem768SecretKey: mlKp.secretKey,
  };
}

/**
 * Validates negotiated KEM protocol fail-closed: when `requireHybridKem` is true, any
 * classical-only proposal (`x25519`, `ecdh`, empty) is refused with `KEM_DOWNGRADE_REJECTED`.
 */
export function assertHybridKemNegotiation(
  proposedProtocol: string | undefined,
  options: { requireHybridKem?: boolean } = {},
): { ok: true; protocol: typeof HYBRID_KEM_PROTOCOL } | { ok: false; code: typeof KEM_DOWNGRADE_REJECTED_CODE; reason: string } {
  const norm = String(proposedProtocol ?? '').trim();
  if (norm === HYBRID_KEM_PROTOCOL) {
    return { ok: true, protocol: HYBRID_KEM_PROTOCOL };
  }
  if (options.requireHybridKem !== false) {
    return {
      ok: false,
      code: KEM_DOWNGRADE_REJECTED_CODE,
      reason: `Hybrid KEM ${HYBRID_KEM_PROTOCOL} required; rejected downgraded protocol "${norm || '<empty>'}".`,
    };
  }
  return {
    ok: false,
    code: KEM_DOWNGRADE_REJECTED_CODE,
    reason: `Unsupported KEM protocol "${norm}".`,
  };
}

function deriveHybridSessionKey(params: {
  ssClassical: Buffer;
  ssPq: Buffer;
  peerX25519Pub: Buffer;
  ephemeralX25519Pub: Buffer;
  peerMlKemPub: Buffer;
  mlKemCiphertext: Buffer;
  context: string;
}): { sessionKey: Buffer; transcriptSha256: string } {
  const transcriptHash = sha256Buf([
    Buffer.from(HYBRID_KEM_PROTOCOL, 'utf8'),
    params.peerX25519Pub,
    params.ephemeralX25519Pub,
    params.peerMlKemPub,
    params.mlKemCiphertext,
    Buffer.from(params.context, 'utf8'),
  ]);
  const ikm = Buffer.concat([params.ssClassical, params.ssPq]);
  const info = Buffer.from(`${HYBRID_KEM_DOMAIN_PREFIX}${params.context}`, 'utf8');
  const sessionKey = Buffer.from(hkdfSync('sha256', ikm, transcriptHash, info, 32));
  return { sessionKey, transcriptSha256: transcriptHash.toString('hex') };
}

/**
 * Seals plaintext to a recipient's `HybridKemPublicBundle` using `X25519 + ML-KEM-768 -> HKDF-SHA256 -> AES-256-GCM`.
 */
export function sealWithHybridKem(params: {
  plaintext: Buffer | string;
  recipient: HybridKemPublicBundle;
  mlKem: HybridKemMlKemProvider;
  context?: string;
}): HybridKemEncryptedEnvelope {
  if (params.recipient.protocol !== HYBRID_KEM_PROTOCOL) {
    throw new Error(`${KEM_DOWNGRADE_REJECTED_CODE}: recipient bundle protocol must be ${HYBRID_KEM_PROTOCOL}`);
  }
  const context = (params.context ?? 'agent-os-session').trim() || 'agent-os-session';
  const peerX25519PubBuf = Buffer.from(params.recipient.x25519PublicKeyDerBase64Url, 'base64url');
  const peerX25519Key = createPublicKey({ key: peerX25519PubBuf, format: 'der', type: 'spki' });
  const peerMlKemPub = new Uint8Array(Buffer.from(params.recipient.mlKem768PublicKeyBase64Url, 'base64url'));

  const eph = generateKeyPairSync('x25519');
  const ephPubBuf = eph.publicKey.export({ type: 'spki', format: 'der' });
  const ssClassical = diffieHellman({ privateKey: eph.privateKey, publicKey: peerX25519Key });

  const { cipherText: mlKemCt, sharedSecret: ssPq } = params.mlKem.encapsulate(peerMlKemPub);
  const mlKemCtBuf = Buffer.from(mlKemCt);

  const { sessionKey, transcriptSha256 } = deriveHybridSessionKey({
    ssClassical,
    ssPq: Buffer.from(ssPq),
    peerX25519Pub: peerX25519PubBuf,
    ephemeralX25519Pub: ephPubBuf,
    peerMlKemPub: Buffer.from(peerMlKemPub),
    mlKemCiphertext: mlKemCtBuf,
    context,
  });

  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', sessionKey, iv);
  cipher.setAAD(Buffer.from(`${HYBRID_KEM_PROTOCOL}|${context}|${transcriptSha256}`, 'utf8'));
  const ptBuf = Buffer.isBuffer(params.plaintext) ? params.plaintext : Buffer.from(params.plaintext, 'utf8');
  const encrypted = Buffer.concat([cipher.update(ptBuf), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    protocol: HYBRID_KEM_PROTOCOL,
    context,
    ephemeralX25519PublicKeyDerBase64Url: ephPubBuf.toString('base64url'),
    mlKem768CiphertextBase64Url: mlKemCtBuf.toString('base64url'),
    ivBase64Url: iv.toString('base64url'),
    authTagBase64Url: authTag.toString('base64url'),
    ciphertextBase64Url: encrypted.toString('base64url'),
    transcriptSha256,
  };
}

/**
 * Opens a `HybridKemEncryptedEnvelope` fail-closed. Fails on protocol downgrade, tampered
 * transcript/ciphertext/IV/AAD, or wrong recipient keypair.
 */
export function openWithHybridKem(params: {
  envelope: HybridKemEncryptedEnvelope;
  recipientKeyPair: HybridKemKeyPair;
  mlKem: HybridKemMlKemProvider;
  expectedContext?: string;
}): { ok: true; plaintext: Buffer } | { ok: false; code: string; reason: string } {
  const { envelope, recipientKeyPair, mlKem } = params;
  if (!envelope || envelope.protocol !== HYBRID_KEM_PROTOCOL) {
    return {
      ok: false,
      code: KEM_DOWNGRADE_REJECTED_CODE,
      reason: `Expected ${HYBRID_KEM_PROTOCOL} envelope, got ${String(envelope?.protocol ?? '<empty>')}.`,
    };
  }
  if (params.expectedContext && envelope.context !== params.expectedContext) {
    return {
      ok: false,
      code: KEM_DECAPSULATION_FAILED_CODE,
      reason: `Hybrid KEM context mismatch (expected ${params.expectedContext}, got ${envelope.context}).`,
    };
  }

  try {
    const peerX25519PubBuf = Buffer.from(recipientKeyPair.publicBundle.x25519PublicKeyDerBase64Url, 'base64url');
    const peerMlKemPubBuf = Buffer.from(recipientKeyPair.publicBundle.mlKem768PublicKeyBase64Url, 'base64url');
    const ephPubBuf = Buffer.from(envelope.ephemeralX25519PublicKeyDerBase64Url, 'base64url');
    const mlKemCtBuf = Buffer.from(envelope.mlKem768CiphertextBase64Url, 'base64url');

    const privX25519 = createPrivateKey({
      key: Buffer.from(recipientKeyPair.x25519PrivateKeyDerBase64Url, 'base64url'),
      format: 'der',
      type: 'pkcs8',
    });
    const ephPubKey = createPublicKey({ key: ephPubBuf, format: 'der', type: 'spki' });
    const ssClassical = diffieHellman({ privateKey: privX25519, publicKey: ephPubKey });
    const ssPq = mlKem.decapsulate(new Uint8Array(mlKemCtBuf), recipientKeyPair.mlKem768SecretKey);

    const { sessionKey, transcriptSha256 } = deriveHybridSessionKey({
      ssClassical,
      ssPq: Buffer.from(ssPq),
      peerX25519Pub: peerX25519PubBuf,
      ephemeralX25519Pub: ephPubBuf,
      peerMlKemPub: peerMlKemPubBuf,
      mlKemCiphertext: mlKemCtBuf,
      context: envelope.context,
    });
    if (transcriptSha256 !== envelope.transcriptSha256) {
      return {
        ok: false,
        code: KEM_DECAPSULATION_FAILED_CODE,
        reason: 'Hybrid KEM transcript SHA-256 mismatch.',
      };
    }

    const decipher = createDecipheriv(
      'aes-256-gcm',
      sessionKey,
      Buffer.from(envelope.ivBase64Url, 'base64url'),
    );
    decipher.setAAD(Buffer.from(`${HYBRID_KEM_PROTOCOL}|${envelope.context}|${transcriptSha256}`, 'utf8'));
    decipher.setAuthTag(Buffer.from(envelope.authTagBase64Url, 'base64url'));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(envelope.ciphertextBase64Url, 'base64url')),
      decipher.final(),
    ]);
    return { ok: true, plaintext };
  } catch (err) {
    return {
      ok: false,
      code: KEM_DECAPSULATION_FAILED_CODE,
      reason: err instanceof Error ? err.message : 'Hybrid KEM decapsulation failed.',
    };
  }
}
