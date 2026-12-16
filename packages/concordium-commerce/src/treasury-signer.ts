// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Isolated Treasury Signer Client & Protocol (`@agent-os-protocol/concordium-commerce`, v5.0.0).
 *
 * Security invariants:
 *  - ZERO signing keys, wallet exports, passphrases, or hardcoded treasury addresses live here.
 *  - Connects strictly via non-secret `AGENT_OS_ALLOWANCE_TREASURY_SIGNER_REF` pointing to an
 *    isolated Unix domain socket (`unix:///run/agent-os-treasury/signer.sock`) or loopback-only
 *    signer endpoint (`http://127.0.0.1:<port>`). Non-loopback remote hosts are rejected fail-closed!
 *  - Startup verification runs a zero-value domain-separated challenge signed by the treasury signer
 *    and verified cryptographically + against finalized on-chain Concordium account credentials before
 *    the treasury deposit address is ever displayed to depositors.
 *  - Every payout request carries structured authorization fields (`payoutId`, `purpose`, `destination`,
 *    `amountAtomic`, `feePayer`, `estimatedFeeAtomic`, `network`, `nonce`, `authorizationDigest`).
 *    Arbitrary signing requests are rejected by both client and daemon.
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  sign as cryptoSign,
  verify as cryptoVerify,
} from 'node:crypto';
import { request as httpRequest } from 'node:http';
import {
  AccountAddress,
  AccountTransactionType,
  CcdAmount,
  SequenceNumber,
  TransactionExpiry,
  getAccountTransactionHash,
  type AccountTransaction,
  type AccountTransactionSignature,
} from '@concordium/web-sdk';
import {
  assertValidConcordiumAccountAddress,
  normalizeConcordiumNetwork,
  verifyConcordiumAccountAndKey,
  type ConcordiumAccountCredentialSnapshot,
  type ConcordiumChainNetwork,
  type ConcordiumChainReaderOptions,
} from './concordium-chain-reader.js';

export const TREASURY_SIGNER_ERROR_CODES = {
  SIGNER_UNCONFIGURED: 'TREASURY_SIGNER_UNCONFIGURED',
  SIGNER_REF_UNSAFE: 'TREASURY_SIGNER_REF_UNSAFE',
  CHALLENGE_FAILED: 'TREASURY_SIGNER_CHALLENGE_FAILED',
  ONCHAIN_CREDENTIAL_MISMATCH: 'TREASURY_SIGNER_ONCHAIN_CREDENTIAL_MISMATCH',
  PAYOUT_REQUEST_INVALID: 'TREASURY_SIGNER_PAYOUT_REQUEST_INVALID',
  SIGNER_REFUSED: 'TREASURY_SIGNER_REFUSED',
} as const;

export type TreasuryPayoutPurpose = 'owner_withdrawal' | 'seller_settlement' | 'external_merchant_order';

export interface ParsedTreasurySignerRef {
  kind: 'unix' | 'loopback-http';
  socketPath?: string;
  host?: string;
  port?: number;
  basePath: string;
}

/**
 * Parses `AGENT_OS_ALLOWANCE_TREASURY_SIGNER_REF` strictly.
 * Allows ONLY local Unix sockets (`unix:///...`) or loopback HTTP (`http://127.0.0.1:<port>` / `http://[::1]:<port>`).
 */
export function parseTreasurySignerRef(rawRef: string): ParsedTreasurySignerRef {
  const ref = String(rawRef || '').trim();
  if (!ref) {
    throw new Error(
      `${TREASURY_SIGNER_ERROR_CODES.SIGNER_UNCONFIGURED}: Explicit AGENT_OS_ALLOWANCE_TREASURY_SIGNER_REF is required.`,
    );
  }
  if (ref.startsWith('unix://')) {
    const socketPath = ref.slice('unix://'.length).trim();
    if (!socketPath || (!socketPath.startsWith('/') && !socketPath.startsWith('\\\\.\\pipe\\'))) {
      throw new Error(`${TREASURY_SIGNER_ERROR_CODES.SIGNER_REF_UNSAFE}: Invalid Unix socket/pipe path in signer ref.`);
    }
    return { kind: 'unix', socketPath, basePath: '' };
  }
  let u: URL;
  try {
    u = new URL(ref);
  } catch {
    throw new Error(`${TREASURY_SIGNER_ERROR_CODES.SIGNER_REF_UNSAFE}: Unparseable treasury signer ref.`);
  }
  if (u.protocol !== 'http:') {
    throw new Error(`${TREASURY_SIGNER_ERROR_CODES.SIGNER_REF_UNSAFE}: Only unix:// or loopback http://127.0.0.1 signer refs are allowed.`);
  }
  const host = u.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]' && host !== '::1') {
    throw new Error(
      `${TREASURY_SIGNER_ERROR_CODES.SIGNER_REF_UNSAFE}: Treasury signer endpoint must be local loopback (got "${u.hostname}").`,
    );
  }
  const port = Number(u.port || 80);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${TREASURY_SIGNER_ERROR_CODES.SIGNER_REF_UNSAFE}: Invalid loopback port in treasury signer ref.`);
  }
  return {
    kind: 'loopback-http',
    host: host === 'localhost' ? '127.0.0.1' : host.replace(/^\[|\]$/g, ''),
    port,
    basePath: u.pathname.replace(/\/+$/, ''),
  };
}

export function buildTreasuryChallengeDomainMessage(input: {
  network: ConcordiumChainNetwork;
  treasuryAddress: string;
  challengeNonceHex: string;
}): string {
  return `agent-os-treasury-readiness-v1:${input.network}:${input.treasuryAddress}:${input.challengeNonceHex}`;
}

export function computeTreasuryPayoutAuthorizationDigest(req: {
  payoutId: string;
  purpose: TreasuryPayoutPurpose;
  sourceRecordId?: string;
  network: ConcordiumChainNetwork;
  treasuryAddress: string;
  destination: string;
  amountAtomic: string;
  feePayer: 'buyer' | 'operator';
  estimatedFeeAtomic: string;
  nonce: string;
  expiryUnixSec: number;
  approvalNonce?: string;
  approvalExpiresAt?: number;
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        schema: 'agent-os-treasury-payout-auth/v2',
        payoutId: req.payoutId,
        purpose: req.purpose,
        sourceRecordId: req.sourceRecordId ?? req.payoutId,
        network: req.network,
        treasuryAddress: req.treasuryAddress,
        destination: req.destination,
        amountAtomic: req.amountAtomic,
        feePayer: req.feePayer,
        estimatedFeeAtomic: req.estimatedFeeAtomic,
        nonce: req.nonce,
        expiryUnixSec: req.expiryUnixSec,
        approvalNonce: req.approvalNonce ?? '',
        approvalExpiresAt: req.approvalExpiresAt ?? 0,
      }),
      'utf8',
    )
    .digest('hex');
}

/** Generates an Ed25519 Payout Authority keypair (32-byte raw seed hex + 32-byte raw pubkey hex). */
export function generateTreasuryPayoutAuthorityKeyPair(): { privateKeyHex: string; publicKeyHex: string } {
  const seed = randomBytes(32);
  const pkcs8Prefix = Buffer.from('302e020100300506032b657004220420', 'hex');
  const privKeyObj = createPrivateKey({
    key: Buffer.concat([pkcs8Prefix, seed]),
    format: 'der',
    type: 'pkcs8',
  });
  const pubDer = createPublicKey(privKeyObj).export({ format: 'der', type: 'spki' });
  const publicKeyHex = Buffer.from(pubDer).subarray(-32).toString('hex');
  return { privateKeyHex: seed.toString('hex'), publicKeyHex };
}

/** Signs a canonical payout authorization digest using the isolated Payout Authority Ed25519 private key. */
export function signTreasuryPayoutAuthorization(authorizationDigestHex: string, authorityPrivateKeyHex: string): string {
  const clean = String(authorityPrivateKeyHex || '').trim().toLowerCase().replace(/^0x/, '');
  if (!/^[0-9a-f]{64}$/.test(clean)) {
    throw new Error(`${TREASURY_SIGNER_ERROR_CODES.PAYOUT_REQUEST_INVALID}: Authority signing key must be 32 bytes hex.`);
  }
  const pkcs8Prefix = Buffer.from('302e020100300506032b657004220420', 'hex');
  const privKeyObj = createPrivateKey({
    key: Buffer.concat([pkcs8Prefix, Buffer.from(clean, 'hex')]),
    format: 'der',
    type: 'pkcs8',
  });
  return cryptoSign(null, Buffer.from(`agent-os-payout-auth-v2:${authorizationDigestHex}`, 'utf8'), privKeyObj).toString('hex');
}

/** Verifies an Ed25519 Payout Authority signature over a payout authorization digest. */
export function verifyTreasuryPayoutAuthorization(
  authorizationDigestHex: string,
  authorityPublicKeyHex: string,
  authoritySignatureHex: string,
): boolean {
  return verifyRawEd25519Hex(
    authorityPublicKeyHex,
    `agent-os-payout-auth-v2:${authorizationDigestHex}`,
    authoritySignatureHex,
  );
}

export interface TreasuryChallengeResponse {
  ok: true;
  network: ConcordiumChainNetwork;
  treasuryAddress: string;
  publicKeyHex: string;
  challengeMessage: string;
  ed25519SignatureHex: string;
  verifiedAt: string;
}

export interface TreasuryReadinessVerification {
  verified: boolean;
  network: ConcordiumChainNetwork;
  treasuryAddress: string;
  publicKeyHex?: string;
  accountThreshold?: number;
  credentialThreshold?: number;
  matchedCredentialIndex?: number;
  matchedKeyIndex?: number;
  singleKeySufficient: boolean;
  verifiedAt: string;
  reason: string;
}

export interface TreasuryPayoutSignRequest {
  payoutId: string;
  purpose: TreasuryPayoutPurpose;
  sourceRecordId: string;
  network: ConcordiumChainNetwork;
  treasuryAddress: string;
  destination: string;
  amountAtomic: string;
  feePayer: 'buyer' | 'operator';
  estimatedFeeAtomic: string;
  nonce: string;
  expiryUnixSec: number;
  approvalNonce: string;
  approvalExpiresAt: number;
  authorizationDigest: string;
  authoritySignatureHex: string;
}

export interface TreasuryPayoutSignResponse {
  ok: true;
  payoutId: string;
  network: ConcordiumChainNetwork;
  treasuryAddress: string;
  destination: string;
  amountAtomic: string;
  nonce: string;
  expiryUnixSec: number;
  authorizationDigest: string;
  txHash?: string;
  signature: AccountTransactionSignature;
}

function verifyRawEd25519Hex(publicKeyHex: string, message: string, signatureHex: string): boolean {
  try {
    const pubRaw = Buffer.from(publicKeyHex, 'hex');
    const sigRaw = Buffer.from(signatureHex, 'hex');
    if (pubRaw.length !== 32 || sigRaw.length !== 64) return false;
    // RFC 8410 SPKI DER prefix for 32-byte Ed25519 public key
    const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
    const keyObj = createPublicKey({ key: Buffer.concat([spkiPrefix, pubRaw]), format: 'der', type: 'spki' });
    return cryptoVerify(null, Buffer.from(message, 'utf8'), keyObj, sigRaw);
  } catch {
    return false;
  }
}

function postJsonToParsedRef<T>(
  parsed: ParsedTreasurySignerRef,
  routePath: string,
  payload: unknown,
  timeoutMs = 10_000,
): Promise<{ status: number; body: T }> {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(payload), 'utf8');
    const req = httpRequest(
      {
        ...(parsed.kind === 'unix'
          ? { socketPath: parsed.socketPath }
          : { host: parsed.host, port: parsed.port }),
        path: `${parsed.basePath}${routePath}`,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': String(data.byteLength),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.from(c)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            const parsedBody = JSON.parse(text) as T;
            resolve({ status: res.statusCode ?? 500, body: parsedBody });
          } catch {
            reject(new Error(`Treasury signer returned non-JSON response (HTTP ${res.statusCode}).`));
          }
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error('Treasury signer request timed out.'));
    });
    req.on('error', (err) => reject(err));
    req.write(data);
    req.end();
  });
}

export interface TreasurySignerTransport {
  challenge(req: { network: ConcordiumChainNetwork; treasuryAddress: string; challengeNonceHex: string }): Promise<TreasuryChallengeResponse>;
  signPayout(req: TreasuryPayoutSignRequest): Promise<TreasuryPayoutSignResponse>;
}

/**
 * Client for communicating with the isolated Concordium treasury signer daemon.
 */
export class TreasurySignerClient {
  private readonly parsedRef?: ParsedTreasurySignerRef;
  private readonly customTransport?: TreasurySignerTransport;
  private readonly authorityPrivateKeyHex?: string;
  private readonly readerOpts: ConcordiumChainReaderOptions;
  private readonly accountSnapshotReader?: (
    network: ConcordiumChainNetwork,
    address: string,
  ) => Promise<ConcordiumAccountCredentialSnapshot | null>;

  constructor(options: {
    signerRef?: string;
    transport?: TreasurySignerTransport;
    authorityPrivateKeyHex?: string;
    readerOpts?: ConcordiumChainReaderOptions;
    accountSnapshotReader?: (
      network: ConcordiumChainNetwork,
      address: string,
    ) => Promise<ConcordiumAccountCredentialSnapshot | null>;
  }) {
    if (options.transport) {
      this.customTransport = options.transport;
    } else if (options.signerRef) {
      this.parsedRef = parseTreasurySignerRef(options.signerRef);
    } else {
      throw new Error(`${TREASURY_SIGNER_ERROR_CODES.SIGNER_UNCONFIGURED}: signerRef or transport is required.`);
    }
    this.authorityPrivateKeyHex = options.authorityPrivateKeyHex?.trim() || undefined;
    this.readerOpts = options.readerOpts ?? {};
    this.accountSnapshotReader = options.accountSnapshotReader;
  }

  /**
   * Startup / post-rotation zero-value verification:
   *  1. Sends fresh random domain-separated challenge to the isolated treasury signer.
   *  2. Cryptographically verifies Ed25519 signature over the exact challenge.
   *  3. Verifies finalized on-chain Concordium account credentials & signature threshold.
   */
  async verifyStartupReadiness(
    networkInput: string,
    treasuryAddressInput: string,
  ): Promise<TreasuryReadinessVerification> {
    const network = normalizeConcordiumNetwork(networkInput);
    const treasuryAddress = assertValidConcordiumAccountAddress(treasuryAddressInput);
    const challengeNonceHex = randomBytes(32).toString('hex');
    const expectedMessage = buildTreasuryChallengeDomainMessage({ network, treasuryAddress, challengeNonceHex });
    const nowIso = new Date().toISOString();

    let resp: TreasuryChallengeResponse;
    try {
      if (this.customTransport) {
        resp = await this.customTransport.challenge({ network, treasuryAddress, challengeNonceHex });
      } else {
        const res = await postJsonToParsedRef<TreasuryChallengeResponse & { error?: string }>(
          this.parsedRef!,
          '/v1/challenge',
          { network, treasuryAddress, challengeNonceHex },
        );
        if (res.status !== 200 || !res.body?.ok) {
          return {
            verified: false,
            network,
            treasuryAddress,
            singleKeySufficient: false,
            verifiedAt: nowIso,
            reason: `${TREASURY_SIGNER_ERROR_CODES.CHALLENGE_FAILED}: ${res.body?.error || `HTTP ${res.status}`}`,
          };
        }
        resp = res.body;
      }
    } catch (err) {
      return {
        verified: false,
        network,
        treasuryAddress,
        singleKeySufficient: false,
        verifiedAt: nowIso,
        reason: `${TREASURY_SIGNER_ERROR_CODES.CHALLENGE_FAILED}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (
      resp.network !== network ||
      resp.treasuryAddress !== treasuryAddress ||
      resp.challengeMessage !== expectedMessage ||
      !verifyRawEd25519Hex(resp.publicKeyHex, expectedMessage, resp.ed25519SignatureHex)
    ) {
      return {
        verified: false,
        network,
        treasuryAddress,
        publicKeyHex: resp.publicKeyHex,
        singleKeySufficient: false,
        verifiedAt: nowIso,
        reason: `${TREASURY_SIGNER_ERROR_CODES.CHALLENGE_FAILED}: Signer challenge signature or domain binding verification failed.`,
      };
    }

    const onChain = await verifyConcordiumAccountAndKey(network, treasuryAddress, resp.publicKeyHex, {
      ...this.readerOpts,
      accountSnapshotReader: this.accountSnapshotReader,
    });
    if (!onChain.verified || !onChain.singleKeySufficient) {
      return {
        verified: false,
        network,
        treasuryAddress,
        publicKeyHex: resp.publicKeyHex,
        accountThreshold: onChain.accountThreshold,
        credentialThreshold: onChain.credentialThreshold,
        matchedCredentialIndex: onChain.matchedCredentialIndex,
        matchedKeyIndex: onChain.matchedKeyIndex,
        singleKeySufficient: onChain.singleKeySufficient,
        verifiedAt: nowIso,
        reason: `${TREASURY_SIGNER_ERROR_CODES.ONCHAIN_CREDENTIAL_MISMATCH}: ${onChain.reason}`,
      };
    }

    return {
      verified: true,
      network,
      treasuryAddress,
      publicKeyHex: resp.publicKeyHex,
      accountThreshold: onChain.accountThreshold,
      credentialThreshold: onChain.credentialThreshold,
      matchedCredentialIndex: onChain.matchedCredentialIndex,
      matchedKeyIndex: onChain.matchedKeyIndex,
      singleKeySufficient: true,
      verifiedAt: nowIso,
      reason: `Verified isolated treasury signer & finalized ${network} credentials for ${treasuryAddress}.`,
    };
  }

  /**
   * Requests a strictly-validated Concordium transfer signature for a specific authorized payout.
   * Rejects malformed addresses, non-positive amounts, or mismatched authorization digests before calling signer.
   */
  async signAuthorizedPayout(input: {
    payoutId: string;
    purpose: TreasuryPayoutPurpose;
    sourceRecordId?: string;
    network: ConcordiumChainNetwork;
    treasuryAddress: string;
    destination: string;
    amountAtomic: string;
    feePayer: 'buyer' | 'operator';
    estimatedFeeAtomic: string;
    nonce: bigint;
    expiryUnixSec?: number;
    authorityPrivateKeyHex?: string;
  }): Promise<{
    transaction: AccountTransaction;
    signature: AccountTransactionSignature;
    txHash: string;
    authorizationDigest: string;
  }> {
    const network = normalizeConcordiumNetwork(input.network);
    const treasuryAddress = assertValidConcordiumAccountAddress(input.treasuryAddress);
    const destination = assertValidConcordiumAccountAddress(input.destination);
    if (!input.payoutId?.trim()) {
      throw new Error(`${TREASURY_SIGNER_ERROR_CODES.PAYOUT_REQUEST_INVALID}: payoutId is required.`);
    }
    if (!['owner_withdrawal', 'seller_settlement', 'external_merchant_order'].includes(input.purpose)) {
      throw new Error(`${TREASURY_SIGNER_ERROR_CODES.PAYOUT_REQUEST_INVALID}: Unsupported payout purpose.`);
    }
    if (!/^\d+$/.test(input.amountAtomic) || BigInt(input.amountAtomic) <= 0n) {
      throw new Error(`${TREASURY_SIGNER_ERROR_CODES.PAYOUT_REQUEST_INVALID}: amountAtomic must be positive integer.`);
    }
    if (!/^\d+$/.test(input.estimatedFeeAtomic)) {
      throw new Error(`${TREASURY_SIGNER_ERROR_CODES.PAYOUT_REQUEST_INVALID}: estimatedFeeAtomic must be non-negative integer.`);
    }
    const authPrivKey = input.authorityPrivateKeyHex?.trim() || this.authorityPrivateKeyHex;
    if (!authPrivKey && !this.customTransport) {
      throw new Error(
        `${TREASURY_SIGNER_ERROR_CODES.SIGNER_REFUSED}: Isolated Payout Authority signing key is required to authorize treasury payouts.`,
      );
    }
    const expiryUnixSec = input.expiryUnixSec ?? Math.floor(Date.now() / 1000) + 600;
    const approvalNonce = randomBytes(16).toString('hex');
    const approvalExpiresAt = Math.floor(Date.now() / 1000) + 300;
    const sourceRecordId = (input.sourceRecordId || input.payoutId).trim();
    const authorizationDigest = computeTreasuryPayoutAuthorizationDigest({
      payoutId: input.payoutId.trim(),
      purpose: input.purpose,
      sourceRecordId,
      network,
      treasuryAddress,
      destination,
      amountAtomic: input.amountAtomic,
      feePayer: input.feePayer,
      estimatedFeeAtomic: input.estimatedFeeAtomic,
      nonce: input.nonce.toString(),
      expiryUnixSec,
      approvalNonce,
      approvalExpiresAt,
    });
    const authoritySignatureHex = authPrivKey
      ? signTreasuryPayoutAuthorization(authorizationDigest, authPrivKey)
      : '';
    const reqPayload: TreasuryPayoutSignRequest = {
      payoutId: input.payoutId.trim(),
      purpose: input.purpose,
      sourceRecordId,
      network,
      treasuryAddress,
      destination,
      amountAtomic: input.amountAtomic,
      feePayer: input.feePayer,
      estimatedFeeAtomic: input.estimatedFeeAtomic,
      nonce: input.nonce.toString(),
      expiryUnixSec,
      approvalNonce,
      approvalExpiresAt,
      authorizationDigest,
      authoritySignatureHex,
    };

    let signed: TreasuryPayoutSignResponse;
    if (this.customTransport) {
      signed = await this.customTransport.signPayout(reqPayload);
    } else {
      const res = await postJsonToParsedRef<TreasuryPayoutSignResponse & { error?: string }>(
        this.parsedRef!,
        '/v1/sign-payout',
        reqPayload,
      );
      if (res.status !== 200 || !res.body?.ok) {
        throw new Error(
          `${TREASURY_SIGNER_ERROR_CODES.SIGNER_REFUSED}: ${res.body?.error || `Treasury signer refused payout (HTTP ${res.status})`}`,
        );
      }
      signed = res.body;
    }

    if (signed.authorizationDigest !== reqPayload.authorizationDigest || signed.payoutId !== reqPayload.payoutId) {
      throw new Error(`${TREASURY_SIGNER_ERROR_CODES.SIGNER_REFUSED}: Signer response authorization digest mismatch.`);
    }

    const transaction: AccountTransaction = {
      header: {
        expiry: TransactionExpiry.fromEpochSeconds(BigInt(expiryUnixSec)),
        nonce: SequenceNumber.create(input.nonce),
        sender: AccountAddress.fromBase58(treasuryAddress),
      },
      payload: {
        amount: CcdAmount.fromMicroCcd(BigInt(input.amountAtomic)),
        toAddress: AccountAddress.fromBase58(destination),
      },
      type: AccountTransactionType.Transfer,
    };

    const txHash = getAccountTransactionHash(transaction, signed.signature).toString();
    if (signed.txHash && signed.txHash.toLowerCase() !== txHash.toLowerCase()) {
      throw new Error(`${TREASURY_SIGNER_ERROR_CODES.SIGNER_REFUSED}: Signer returned txHash mismatch.`);
    }

    return {
      transaction,
      signature: signed.signature,
      txHash,
      authorizationDigest: reqPayload.authorizationDigest,
    };
  }
}
