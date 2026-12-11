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
  type DecisionReceipt,
  type DecisionReceiptValidationResult,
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
