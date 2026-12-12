// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Concordium Account Signature Verification for `DecisionReceipt` (`@agent-os-protocol/concordium-commerce`).
 *
 * Verifies non-custodial Concordium Browser Wallet / AccountSigner signatures over
 * `canonicalDecisionReceiptBytes(receipt.payload)` against on-chain or offline-cached
 * `AccountInfo` credentials and thresholds via `@concordium/web-sdk`.
 */

import {
  AccountAddress,
  verifyAccountSignature,
  type AccountInfo,
  type AccountTransactionSignature,
} from '@concordium/web-sdk';
import {
  canonicalDecisionReceiptBytes,
  computeDecisionReceiptPayloadDigest,
  PQ_COSIGNATURE_DOMAIN_PREFIX,
  verifyPqArtifactCosignature,
  type DecisionReceipt,
  type DecisionReceiptValidationResult,
  type HybridDecisionReceipt,
  type PqAlgorithm,
  type PqNistFips,
  type PqVerificationFailureCode,
  type VerifyPqCosignatureOptions,
} from '@agent-os-protocol/protocol-core';

export const CONCORDIUM_PUBLIC_GRPC_ENDPOINTS = {
  mainnet: 'grpc.mainnet.concordium.software:20000',
  testnet: 'grpc.testnet.concordium.com:20000',
} as const;

export type ConcordiumAccountInfoSnapshot = Pick<
  AccountInfo,
  'accountAddress' | 'accountThreshold' | 'accountCredentials'
>;

export interface ConcordiumOnChainAccountResolverOptions {
  /** Concordium network preset (`mainnet` default, or `testnet`). */
  network?: 'mainnet' | 'testnet';
  /** Optional custom gRPC v2 `host:port` override (defaults to public Concordium gRPC node). */
  nodeAddress?: string;
  /** Whether to connect over TLS (defaults strictly to `true`). */
  useTls?: boolean;
}

function parseGrpcEndpoint(raw: string): { host: string; port: number } {
  const cleaned = raw.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  const idx = cleaned.lastIndexOf(':');
  if (idx > 0) {
    const host = cleaned.slice(0, idx);
    const port = Number(cleaned.slice(idx + 1));
    if (host && Number.isInteger(port) && port > 0 && port <= 65535) {
      return { host, port };
    }
  }
  return { host: cleaned, port: 20000 };
}

/**
 * Creates a live on-chain Concordium gRPC v2 `AccountInfo` resolver suitable for passing
 * directly to `AgentOsGovernanceBridge({ trustedConcordiumAccounts, resolveConcordiumAccountInfo })`.
 *
 * Fetches fresh on-chain credential keys & thresholds at verification time (handling key rotation
 * automatically) and fails closed by returning `null` if the address is invalid or unreachable.
 */
export function createConcordiumOnChainAccountResolver(
  options: ConcordiumOnChainAccountResolverOptions = {},
): (accountAddress: string) => Promise<ConcordiumAccountInfoSnapshot | null> {
  const network = options.network === 'testnet' ? 'testnet' : 'mainnet';
  const endpoint =
    options.nodeAddress?.trim() ||
    (network === 'testnet'
      ? process.env.AGENT_OS_CONCORDIUM_NODE_TESTNET?.trim()
      : process.env.AGENT_OS_CONCORDIUM_NODE_MAINNET?.trim()) ||
    CONCORDIUM_PUBLIC_GRPC_ENDPOINTS[network];
  const { host, port } = parseGrpcEndpoint(endpoint);
  const useTls = options.useTls !== false;

  type GrpcClientLike = { getAccountInfo(addr: AccountAddress.Type): Promise<ConcordiumAccountInfoSnapshot> };
  let clientPromise: Promise<GrpcClientLike> | null = null;

  const getClient = async (): Promise<GrpcClientLike> => {
    if (!clientPromise) {
      clientPromise = (async () => {
        const [{ ConcordiumGRPCNodeClient }, grpc] = await Promise.all([
          import('@concordium/web-sdk/nodejs'),
          import('@grpc/grpc-js'),
        ]);
        const creds = useTls
          ? grpc.credentials.createSsl()
          : grpc.credentials.createInsecure();
        return new ConcordiumGRPCNodeClient(host, port, creds) as unknown as GrpcClientLike;
      })();
    }
    return clientPromise;
  };

  return async (accountAddress: string): Promise<ConcordiumAccountInfoSnapshot | null> => {
    let parsedAddr: AccountAddress.Type;
    try {
      parsedAddr = AccountAddress.fromBase58(accountAddress.trim());
    } catch {
      return null;
    }
    try {
      const client = await getClient();
      return await client.getAccountInfo(parsedAddr);
    } catch {
      return null;
    }
  };
}

export interface VerifyConcordiumDecisionReceiptOptions {
  /** Optional expected SHA-256 hex digest of the canonical terms shown before signing. */
  expectedTermsDigest?: string;
  /** Optional expected Base58 Concordium account address. */
  expectedAccountAddress?: string;
}

function parseAccountSignatureMap(receipt: DecisionReceipt): AccountTransactionSignature | null {
  const fromMeta = receipt.metadata?.account_signature;
  if (fromMeta && typeof fromMeta === 'object' && !Array.isArray(fromMeta)) {
    return fromMeta as AccountTransactionSignature;
  }
  const raw = typeof receipt.signature === 'string' ? receipt.signature.trim() : '';
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as AccountTransactionSignature;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Cryptographically verify a `concordium-account` `DecisionReceipt` against a Concordium
 * `AccountInfo` snapshot (on-chain gRPC lookup or offline fixture).
 */
export async function verifyDecisionReceiptConcordium(
  receipt: DecisionReceipt,
  accountInfo: Pick<AccountInfo, 'accountAddress' | 'accountThreshold' | 'accountCredentials'>,
  options: VerifyConcordiumDecisionReceiptOptions = {},
): Promise<DecisionReceiptValidationResult> {
  if (!receipt || receipt.signer?.scheme !== 'concordium-account') {
    return { valid: false, reason: 'NOT_CONCORDIUM_ACCOUNT_RECEIPT' };
  }

  let signerAddr: AccountAddress.Type;
  try {
    signerAddr = AccountAddress.fromBase58(receipt.signer.id);
  } catch {
    return { valid: false, reason: 'INVALID_CONCORDIUM_ACCOUNT_ADDRESS' };
  }

  if (options.expectedAccountAddress) {
    try {
      const expectedAddr = AccountAddress.fromBase58(options.expectedAccountAddress);
      if (expectedAddr.address !== signerAddr.address) {
        return { valid: false, reason: 'SIGNER_ACCOUNT_MISMATCH' };
      }
    } catch {
      return { valid: false, reason: 'INVALID_EXPECTED_ACCOUNT_ADDRESS' };
    }
  }

  if (accountInfo.accountAddress) {
    const infoAddr =
      typeof accountInfo.accountAddress === 'string'
        ? accountInfo.accountAddress
        : accountInfo.accountAddress.address;
    if (infoAddr !== signerAddr.address) {
      return { valid: false, reason: 'ACCOUNT_INFO_ADDRESS_MISMATCH' };
    }
  }

  if (
    options.expectedTermsDigest &&
    receipt.payload.terms_digest !== options.expectedTermsDigest.toLowerCase()
  ) {
    return { valid: false, reason: 'TERMS_DIGEST_MISMATCH' };
  }

  const expectedPayloadDigest = computeDecisionReceiptPayloadDigest(receipt.payload);
  if (receipt.payload_digest !== expectedPayloadDigest) {
    return { valid: false, reason: 'PAYLOAD_DIGEST_MISMATCH' };
  }

  const sigMap = parseAccountSignatureMap(receipt);
  if (!sigMap) {
    return { valid: false, reason: 'INVALID_CONCORDIUM_SIGNATURE_MAP' };
  }

  try {
    const bytes = canonicalDecisionReceiptBytes(receipt.payload);
    const ok = await verifyAccountSignature(bytes, sigMap, accountInfo as AccountInfo);
    return ok ? { valid: true } : { valid: false, reason: 'INVALID_CONCORDIUM_SIGNATURE' };
  } catch {
    return { valid: false, reason: 'CONCORDIUM_VERIFY_ERROR' };
  }
}

export const CONCORDIUM_PQ_MEMO_PREFIX = 'agent-os:pq-receipt:' as const;
export const CONCORDIUM_MAX_MEMO_BYTES = 256 as const;

/** Crypto-agile dispatch tag for Concordium L1 account verify keys (`ed25519` today; reserved hook for future L1 PQ upgrades). */
export type ConcordiumAccountKeyScheme = 'ed25519' | 'ml-dsa-65-future';

export interface ConcordiumPqCommitment {
  schema: 'agent-os-concordium-pq-commitment/v1.2';
  concordiumAccountAddress: string;
  classicalPayloadDigest: string;
  pqAlgorithm: PqAlgorithm;
  pqNistFips: PqNistFips;
  pqKeySha256: string;
  memoText: string;
}

/**
 * Resolves the active Concordium L1 verify-key scheme for an `AccountInfo` snapshot.
 * Concordium L1 accounts use `ed25519` today; this crypto-agile dispatch point lets future
 * Concordium L1 PQ account upgrades slot in cleanly without breaking receipt formats.
 */
export function resolveConcordiumAccountKeyScheme(
  _accountInfo: Pick<AccountInfo, 'accountCredentials'>,
): ConcordiumAccountKeyScheme {
  return 'ed25519';
}

/**
 * Formats a compact on-chain Concordium memo commitment (`53` ASCII bytes, strictly <= 256 bytes)
 * binding both the classical `DecisionReceipt` payload digest and the SHA-256 fingerprint of the
 * Post-Quantum public key (`pqKeySha256`).
 */
export function formatConcordiumPqMemo(payloadDigest: string, pqKeySha256: string): string {
  const normPayload = payloadDigest.trim().toLowerCase();
  const normPqKey = pqKeySha256.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(normPayload)) {
    throw new Error('INVALID_PAYLOAD_DIGEST_HEX');
  }
  if (!/^[a-f0-9]{64}$/.test(normPqKey)) {
    throw new Error('INVALID_PQ_KEY_SHA256_HEX');
  }
  const memo = `${CONCORDIUM_PQ_MEMO_PREFIX}${normPayload.slice(0, 16)}:${normPqKey.slice(0, 16)}`;
  if (Buffer.byteLength(memo, 'utf8') > CONCORDIUM_MAX_MEMO_BYTES) {
    throw new Error('CONCORDIUM_MEMO_EXCEEDS_256_BYTES');
  }
  return memo;
}

/**
 * Builds an Open Protocol v1.2 `ConcordiumPqCommitment` ready for on-chain memo anchoring
 * and off-chain schema validation (`spec/v1.2/schemas/concordium-pq-commitment.schema.json`).
 */
export function buildConcordiumPqCommitment(input: {
  concordiumAccountAddress: string;
  classicalPayloadDigest: string;
  pqAlgorithm: PqAlgorithm;
  pqKeySha256: string;
}): ConcordiumPqCommitment {
  const addr = AccountAddress.fromBase58(input.concordiumAccountAddress.trim()).address;
  const pqNistFips: PqNistFips = input.pqAlgorithm === 'SLH-DSA-SHA2-128s' ? 'FIPS-205' : 'FIPS-204';
  const memoText = formatConcordiumPqMemo(input.classicalPayloadDigest, input.pqKeySha256);
  return {
    schema: 'agent-os-concordium-pq-commitment/v1.2',
    concordiumAccountAddress: addr,
    classicalPayloadDigest: input.classicalPayloadDigest.trim().toLowerCase(),
    pqAlgorithm: input.pqAlgorithm,
    pqNistFips,
    pqKeySha256: input.pqKeySha256.trim().toLowerCase(),
    memoText,
  };
}

export interface VerifyConcordiumHybridDecisionReceiptOptions
  extends VerifyConcordiumDecisionReceiptOptions,
    VerifyPqCosignatureOptions {
  /** Optional single expected `pqKeySha256` commitment (e.g. anchored on-chain in a Concordium memo or CIS-4 credential). */
  expectedPqKeySha256?: string;
}

export interface ConcordiumHybridDecisionReceiptResult {
  valid: boolean;
  classicalValid: boolean;
  concordiumAccountScheme: ConcordiumAccountKeyScheme;
  hasPqCosignature: boolean;
  pqVerified: boolean;
  pqAlgorithm?: PqAlgorithm;
  pqNistFips?: PqNistFips;
  pqKeySha256?: string;
  compactMemo?: string;
  code?: PqVerificationFailureCode | string;
  reason?: string;
}

/**
 * Fail-closed Hybrid Post-Quantum verifier for Concordium Account `DecisionReceipt`s (Open Protocol v1.2).
 *
 * Requires BOTH:
 *  1. On-chain Concordium `AccountInfo` threshold signature verification (`verifyDecisionReceiptConcordium`)
 *  2. Verified `ML-DSA-65` (`FIPS-204`) or `SLH-DSA-SHA2-128s` (`FIPS-205`) `pq_cosignature` bound to
 *     `receipt.payload_digest` and any pinned `expectedPqKeySha256` / `trustedPqKeyHashes`.
 */
export async function verifyDecisionReceiptConcordiumHybrid(
  receipt: HybridDecisionReceipt,
  accountInfo: Pick<AccountInfo, 'accountAddress' | 'accountThreshold' | 'accountCredentials'>,
  options: VerifyConcordiumHybridDecisionReceiptOptions = {},
): Promise<ConcordiumHybridDecisionReceiptResult> {
  const concordiumAccountScheme = resolveConcordiumAccountKeyScheme(accountInfo);
  const classical = await verifyDecisionReceiptConcordium(receipt, accountInfo, {
    expectedTermsDigest: options.expectedTermsDigest,
    expectedAccountAddress: options.expectedAccountAddress,
  });

  if (!classical.valid) {
    return {
      valid: false,
      classicalValid: false,
      concordiumAccountScheme,
      hasPqCosignature: Boolean(receipt?.pq_cosignature),
      pqVerified: false,
      code: classical.reason ?? 'INVALID_CONCORDIUM_SIGNATURE',
      reason: classical.reason ?? 'Concordium on-chain account signature verification failed.',
    };
  }

  const mergedHashes = [
    ...(options.trustedPqKeyHashes ?? []),
    ...(options.expectedPqKeySha256 ? [options.expectedPqKeySha256] : []),
  ];

  const pqRes = await verifyPqArtifactCosignature(
    receipt.payload_digest,
    PQ_COSIGNATURE_DOMAIN_PREFIX,
    receipt.pq_cosignature,
    {
      pqProvider: options.pqProvider,
      pqProviders: options.pqProviders,
      requirePq: options.requirePq,
      trustedPqPublicKeys: options.trustedPqPublicKeys,
      trustedPqKeyHashes: mergedHashes.length > 0 ? mergedHashes : undefined,
      productionMode: options.productionMode,
    },
  );

  return {
    valid: pqRes.valid,
    classicalValid: true,
    concordiumAccountScheme,
    hasPqCosignature: pqRes.hasPqCosignature,
    pqVerified: pqRes.pqVerified,
    ...(pqRes.pqAlgorithm ? { pqAlgorithm: pqRes.pqAlgorithm } : {}),
    ...(pqRes.pqNistFips ? { pqNistFips: pqRes.pqNistFips } : {}),
    ...(pqRes.pqKeySha256 ? { pqKeySha256: pqRes.pqKeySha256 } : {}),
    ...(pqRes.pqVerified && pqRes.pqKeySha256
      ? { compactMemo: formatConcordiumPqMemo(receipt.payload_digest, pqRes.pqKeySha256) }
      : {}),
    ...(pqRes.code ? { code: pqRes.code } : {}),
    ...(pqRes.reason ? { reason: pqRes.reason } : {}),
  };
}
