// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Turnkey On-Chain `ConcordiumNodeBuyerProofChainVerifier` (Phase 30 / AO-30A).
 *
 * Implements the mandatory `ConcordiumBuyerProofChainVerifier` callback required by
 * `verifyConcordiumBuyerProofEnvelope()` (`x402-foundation/x402#4182`) with strict
 * fail-closed on-chain verification:
 *  1. SSRF-guarded Concordium node HTTP gateway (or custom gRPC/provider adapter)
 *  2. Active on-chain account credential lookup (`credentialActive`, non-revoked, non-expired)
 *  3. Account ownership (v1 `payer-account`) or CIS-8 external key registration (v2 `payer-key` / `origin+payer`)
 *  4. Verified on-chain `ipIdentity` (`credentialIdentityProviderIndex`) extraction
 *  5. Cryptographic ZKP presentation verification hook against Concordium chain global parameters
 */

import { isIP } from 'node:net';
import type { ConcordiumZkpAtomicStatement } from './identity-evidence-bridge.js';
import {
  derivePayerAddressFromBuyerProofKey,
  type ConcordiumBuyerProofChainVerificationResult,
  type ConcordiumBuyerProofChainVerifier,
  type ConcordiumBuyerProofInfo,
  type X402AcceptedBuyerProof,
  type X402BuyerProofMinimumLevel,
} from './x402-buyer-requirements.js';

export const BUYER_PROOF_NODE_URL_UNSAFE_CODE = 'BUYER_PROOF_NODE_URL_UNSAFE' as const;
export const BUYER_PROOF_NODE_UNREACHABLE_CODE = 'BUYER_PROOF_NODE_UNREACHABLE' as const;
export const BUYER_PROOF_ACCOUNT_NOT_FOUND_CODE = 'BUYER_PROOF_ACCOUNT_NOT_FOUND' as const;
export const BUYER_PROOF_CREDENTIAL_INACTIVE_CODE = 'BUYER_PROOF_CREDENTIAL_INACTIVE' as const;
export const BUYER_PROOF_BINDING_MISMATCH_CODE = 'BUYER_PROOF_BINDING_MISMATCH' as const;
export const BUYER_PROOF_PRESENTATION_INVALID_CODE = 'BUYER_PROOF_PRESENTATION_INVALID' as const;

export interface ConcordiumOnChainCredentialRecord {
  /** Hex-encoded credential registration ID (credId). */
  credId: string;
  /** On-chain Identity Provider index (`ipIdentity`). */
  ipIdentity: number;
  /** Active (non-revoked) flag from Concordium chain state. */
  active: boolean;
  /** Optional `YYYYMM` validity end (`validTo`) on chain. */
  validToYyyymm?: string;
}

export interface ConcordiumOnChainAccountRecord {
  accountAddress: string;
  credentials: ConcordiumOnChainCredentialRecord[];
}

export interface ConcordiumCis8BindingRecord {
  publicKeyHex: string;
  credId: string;
  accountAddress?: string;
  stillBound: boolean;
}

export interface ConcordiumChainGlobalParameters {
  network: 'mainnet' | 'testnet';
  genesisHash?: string;
  onChainCommitmentKey?: string;
  bulletproofGenerators?: string;
}

/**
 * Pluggable transport backing `createConcordiumNodeBuyerProofChainVerifier`.
 * Integrators can pass either an HTTP Concordium node URL (`nodeBaseUrl`) or a
 * custom Concordium gRPC v2 adapter implementing these three lookups.
 */
export interface ConcordiumBuyerProofChainDataProvider {
  getGlobalParameters(network: 'mainnet' | 'testnet'): Promise<ConcordiumChainGlobalParameters>;
  getAccountCredentials(
    network: 'mainnet' | 'testnet',
    accountAddress: string,
  ): Promise<ConcordiumOnChainAccountRecord | null>;
  getCis8Binding?(
    network: 'mainnet' | 'testnet',
    publicKeyHex: string,
  ): Promise<ConcordiumCis8BindingRecord | null>;
}

/**
 * Cryptographic ZKP presentation verifier against Concordium chain global parameters
 * and the verified on-chain credential record. Must return `true` strictly when the
 * Bulletproof/Groth16 presentation verifies under `expectedChallenge`.
 */
export type ConcordiumZkpPresentationCryptoResult =
  | boolean
  | {
      valid: boolean;
      /**
       * Verified Concordium ZKP atomic statements cryptographically extracted from the verified
       * presentation. Returning these binds statement coverage directly to the verified proof.
       */
      verifiedStatements?: readonly ConcordiumZkpAtomicStatement[];
      reason?: string;
    };

export type ConcordiumZkpPresentationCryptoVerifier = (params: {
  proofInfo: ConcordiumBuyerProofInfo;
  expectedChallenge: string;
  globalParameters: ConcordiumChainGlobalParameters;
  credential: ConcordiumOnChainCredentialRecord;
}) => Promise<ConcordiumZkpPresentationCryptoResult> | ConcordiumZkpPresentationCryptoResult;

export interface ConcordiumNodeBuyerProofChainVerifierOptions {
  /** Concordium node HTTP gateway base URL (e.g. `https://wallet-proxy.mainnet.concordium.software`). */
  nodeBaseUrl?: string;
  /** Custom Concordium chain data provider (e.g. gRPC v2 wrapper or test double). */
  dataProvider?: ConcordiumBuyerProofChainDataProvider;
  /** Mandatory cryptographic ZKP presentation verifier callback (fails closed if omitted). */
  verifyPresentation: ConcordiumZkpPresentationCryptoVerifier;
  /** Allow loopback `http://127.0.0.1` / `http://localhost` for local testing. Default: false. */
  allowLoopbackHttp?: boolean;
  /** Optional custom `fetch` implementation for HTTP mode. */
  fetchFn?: typeof fetch;
  /** Request timeout in ms (default 8000). */
  timeoutMs?: number;
  /** Optional clock override for `validToYyyymm` checks. */
  now?: () => Date;
  /**
   * Optional explicit operator-configured mapping from Concordium `ipIdentity` to a formal
   * trust-framework assurance level (e.g. `{ framework: "eidas", level: "substantial" }`).
   * Unmapped IdPs are never implicitly credited with a framework assurance level.
   */
  issuerAssuranceByIdp?: Readonly<Record<number, X402BuyerProofMinimumLevel>>;
}

function isPrivateOrMetadataHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1') return true;
  if (h === '169.254.169.254' || h === 'metadata.google.internal') return true;
  if (isIP(h) === 4) {
    const parts = h.split('.').map(Number);
    if (parts[0] === 10) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 0) return true;
  }
  if (isIP(h) === 6 && (h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80'))) {
    return true;
  }
  return false;
}

export function validateConcordiumNodeUrl(
  rawUrl: string,
  options: { allowLoopbackHttp?: boolean } = {},
): { ok: true; normalizedUrl: string } | { ok: false; code: string; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return {
      ok: false,
      code: BUYER_PROOF_NODE_URL_UNSAFE_CODE,
      reason: `Invalid Concordium node URL: "${rawUrl}".`,
    };
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  if (parsed.protocol === 'https:') {
    if (isPrivateOrMetadataHost(host) && !(options.allowLoopbackHttp && isLoopback)) {
      return {
        ok: false,
        code: BUYER_PROOF_NODE_URL_UNSAFE_CODE,
        reason: `Refusing private/metadata Concordium node host "${host}".`,
      };
    }
    return { ok: true, normalizedUrl: parsed.toString().replace(/\/+$/, '') };
  }
  if (parsed.protocol === 'http:' && options.allowLoopbackHttp && isLoopback) {
    return { ok: true, normalizedUrl: parsed.toString().replace(/\/+$/, '') };
  }
  return {
    ok: false,
    code: BUYER_PROOF_NODE_URL_UNSAFE_CODE,
    reason: `Concordium node URL must use https:// (got "${parsed.protocol}").`,
  };
}

function extractProofCredentialId(proofInfo: ConcordiumBuyerProofInfo): string | null {
  const vc = proofInfo.presentation?.verifiableCredential?.[0] as Record<string, unknown> | undefined;
  if (!vc || typeof vc !== 'object') return null;
  const direct = vc.credId ?? vc.credentialId ?? vc.id;
  if (typeof direct === 'string' && direct.trim()) {
    return direct.trim().replace(/^did:ccd:[^:]+:cred:/i, '');
  }
  const subject = vc.credentialSubject as Record<string, unknown> | undefined;
  if (subject && typeof subject.credId === 'string' && subject.credId.trim()) {
    return subject.credId.trim();
  }
  return null;
}

function isCredentialWithinValidity(cred: ConcordiumOnChainCredentialRecord, now: Date): boolean {
  if (!cred.active) return false;
  if (!cred.validToYyyymm) return true;
  if (!/^\d{6}$/.test(cred.validToYyyymm)) return false;
  const currentYyyymm = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  return cred.validToYyyymm >= currentYyyymm;
}

function createHttpChainDataProvider(
  normalizedBaseUrl: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
): ConcordiumBuyerProofChainDataProvider {
  async function getJson<T>(path: string): Promise<{ status: number; body: T | null }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchFn(`${normalizedBaseUrl}${path}`, {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: controller.signal,
      });
      if (res.status === 404) return { status: 404, body: null };
      if (!res.ok) {
        throw new Error(`${BUYER_PROOF_NODE_UNREACHABLE_CODE}: Concordium node returned HTTP ${res.status} for ${path}`);
      }
      return { status: res.status, body: (await res.json()) as T };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async getGlobalParameters(network) {
      const { body } = await getJson<Partial<ConcordiumChainGlobalParameters>>(
        `/v2/global?network=${encodeURIComponent(network)}`,
      );
      if (!body) {
        throw new Error(`${BUYER_PROOF_NODE_UNREACHABLE_CODE}: Missing global parameters from Concordium node.`);
      }
      return {
        network,
        genesisHash: body.genesisHash,
        onChainCommitmentKey: body.onChainCommitmentKey,
        bulletproofGenerators: body.bulletproofGenerators,
      };
    },
    async getAccountCredentials(network, accountAddress) {
      const { status, body } = await getJson<ConcordiumOnChainAccountRecord>(
        `/v2/accounts/${encodeURIComponent(accountAddress)}?network=${encodeURIComponent(network)}`,
      );
      if (status === 404 || !body) return null;
      return body;
    },
    async getCis8Binding(network, publicKeyHex) {
      const { status, body } = await getJson<ConcordiumCis8BindingRecord>(
        `/v2/cis8/${encodeURIComponent(publicKeyHex)}?network=${encodeURIComponent(network)}`,
      );
      if (status === 404 || !body) return null;
      return body;
    },
  };
}

/**
 * Builds a turnkey, fail-closed `ConcordiumBuyerProofChainVerifier` callback that
 * plugs straight into `verifyConcordiumBuyerProofEnvelope({ chainVerifier })`.
 */
export function createConcordiumNodeBuyerProofChainVerifier(
  options: ConcordiumNodeBuyerProofChainVerifierOptions,
): ConcordiumBuyerProofChainVerifier {
  if (typeof options.verifyPresentation !== 'function') {
    throw new Error(
      `${BUYER_PROOF_PRESENTATION_INVALID_CODE}: createConcordiumNodeBuyerProofChainVerifier requires a verifyPresentation callback.`,
    );
  }

  let provider: ConcordiumBuyerProofChainDataProvider;
  if (options.dataProvider) {
    provider = options.dataProvider;
  } else if (options.nodeBaseUrl) {
    const check = validateConcordiumNodeUrl(options.nodeBaseUrl, {
      allowLoopbackHttp: options.allowLoopbackHttp,
    });
    if (!check.ok) {
      throw Object.assign(new Error(`${check.code}: ${check.reason}`), { code: check.code });
    }
    provider = createHttpChainDataProvider(
      check.normalizedUrl,
      options.fetchFn ?? fetch,
      options.timeoutMs ?? 8000,
    );
  } else {
    throw new Error(
      `${BUYER_PROOF_NODE_URL_UNSAFE_CODE}: Provide either nodeBaseUrl or dataProvider.`,
    );
  }

  const clock = options.now ?? (() => new Date());

  return async (params: {
    proofInfo: ConcordiumBuyerProofInfo;
    matchedEntry: X402AcceptedBuyerProof;
    expectedChallenge: string;
    paymentNetwork: string;
    payerAddress: string;
    resourceOrigin: string;
  }): Promise<ConcordiumBuyerProofChainVerificationResult> => {
    const { proofInfo, matchedEntry, expectedChallenge } = params;
    const credId = extractProofCredentialId(proofInfo);
    if (!credId) {
      return {
        presentationValid: false,
        credentialActive: false,
        accountOrCis8Bound: false,
        reason: `${BUYER_PROOF_BINDING_MISMATCH_CODE}: Presentation credential is missing credId.`,
      };
    }

    const globalParameters = await provider.getGlobalParameters(proofInfo.network);

    let resolvedAccount: ConcordiumOnChainAccountRecord | null = null;
    let accountOrCis8Bound = false;

    if (proofInfo.version === 1) {
      resolvedAccount = await provider.getAccountCredentials(proofInfo.network, proofInfo.account);
      if (!resolvedAccount) {
        return {
          presentationValid: false,
          credentialActive: false,
          accountOrCis8Bound: false,
          reason: `${BUYER_PROOF_ACCOUNT_NOT_FOUND_CODE}: Concordium account ${proofInfo.account} was not found on ${proofInfo.network}.`,
        };
      }
      accountOrCis8Bound = resolvedAccount.credentials.some(
        (c) => c.credId.toLowerCase() === credId.toLowerCase(),
      );
    } else {
      const cis8KeyObj = proofInfo.payer.key;
      if (matchedEntry.binding === 'payer-key' || cis8KeyObj !== undefined) {
        const derived = derivePayerAddressFromBuyerProofKey(params.paymentNetwork, cis8KeyObj);
        if (!derived.ok) {
          return {
            presentationValid: false,
            credentialActive: false,
            accountOrCis8Bound: false,
            reason: `${BUYER_PROOF_BINDING_MISMATCH_CODE}: ${derived.reason}`,
          };
        }
        const expectedAddr =
          derived.namespace === 'eip155' ? params.payerAddress.toLowerCase() : params.payerAddress;
        if (derived.derivedAddress !== expectedAddr) {
          return {
            presentationValid: false,
            credentialActive: false,
            accountOrCis8Bound: false,
            reason: `${BUYER_PROOF_BINDING_MISMATCH_CODE}: payer.key derives "${derived.derivedAddress}", which does not match payer.address "${expectedAddr}".`,
          };
        }
      }
      const cis8Key = cis8KeyObj?.public_key_hex?.trim();
      if (cis8Key && provider.getCis8Binding) {
        const cis8 = await provider.getCis8Binding(proofInfo.network, cis8Key);
        if (!cis8 || !cis8.stillBound || cis8.credId.toLowerCase() !== credId.toLowerCase()) {
          return {
            presentationValid: false,
            credentialActive: false,
            accountOrCis8Bound: false,
            reason: `${BUYER_PROOF_BINDING_MISMATCH_CODE}: CIS-8 key ${cis8Key} is not actively bound to credential ${credId}.`,
          };
        }
        accountOrCis8Bound = true;
        if (cis8.accountAddress) {
          resolvedAccount = await provider.getAccountCredentials(proofInfo.network, cis8.accountAddress);
        }
      } else if (matchedEntry.binding === 'payer-key') {
        return {
          presentationValid: false,
          credentialActive: false,
          accountOrCis8Bound: false,
          reason: `${BUYER_PROOF_BINDING_MISMATCH_CODE}: binding="payer-key" requires CIS-8 on-chain lookup support.`,
        };
      } else {
        // v2 origin+payer: look up account if the verifiableCredential carries an accountAddress
        const vc = proofInfo.presentation.verifiableCredential[0] as Record<string, unknown>;
        const vcAccount =
          typeof vc.accountAddress === 'string'
            ? vc.accountAddress.trim()
            : typeof (vc.credentialSubject as Record<string, unknown> | undefined)?.accountAddress === 'string'
              ? String((vc.credentialSubject as Record<string, unknown>).accountAddress).trim()
              : '';
        if (!vcAccount) {
          return {
            presentationValid: false,
            credentialActive: false,
            accountOrCis8Bound: false,
            reason: `${BUYER_PROOF_BINDING_MISMATCH_CODE}: v2 origin+payer proof must reference a verifiable Concordium accountAddress or CIS-8 key.`,
          };
        }
        resolvedAccount = await provider.getAccountCredentials(proofInfo.network, vcAccount);
        accountOrCis8Bound = Boolean(
          resolvedAccount?.credentials.some((c) => c.credId.toLowerCase() === credId.toLowerCase()),
        );
      }
    }

    if (!accountOrCis8Bound || !resolvedAccount) {
      return {
        presentationValid: false,
        credentialActive: false,
        accountOrCis8Bound: false,
        reason: `${BUYER_PROOF_BINDING_MISMATCH_CODE}: Credential ${credId} is not owned by the verified account or CIS-8 registration.`,
      };
    }

    const matchedCred = resolvedAccount.credentials.find(
      (c) => c.credId.toLowerCase() === credId.toLowerCase(),
    );
    if (!matchedCred || !isCredentialWithinValidity(matchedCred, clock())) {
      return {
        presentationValid: false,
        credentialActive: false,
        accountOrCis8Bound: true,
        credentialIdentityProviderIndex: matchedCred?.ipIdentity,
        reason: `${BUYER_PROOF_CREDENTIAL_INACTIVE_CODE}: On-chain credential ${credId} is revoked or expired.`,
      };
    }

    const rawCryptoResult = await options.verifyPresentation({
      proofInfo,
      expectedChallenge,
      globalParameters,
      credential: matchedCred,
    });
    const presentationValid =
      typeof rawCryptoResult === 'boolean' ? rawCryptoResult : Boolean(rawCryptoResult?.valid);
    const verifiedStatements =
      typeof rawCryptoResult === 'object' && rawCryptoResult !== null && Array.isArray(rawCryptoResult.verifiedStatements)
        ? rawCryptoResult.verifiedStatements
        : undefined;
    const cryptoReason =
      typeof rawCryptoResult === 'object' && rawCryptoResult !== null ? rawCryptoResult.reason : undefined;

    if (!presentationValid) {
      return {
        presentationValid: false,
        credentialActive: true,
        accountOrCis8Bound: true,
        credentialIdentityProviderIndex: matchedCred.ipIdentity,
        reason:
          cryptoReason ??
          `${BUYER_PROOF_PRESENTATION_INVALID_CODE}: Cryptographic ZKP presentation verification failed against chain global parameters.`,
      };
    }

    const mappedAssurance = options.issuerAssuranceByIdp?.[matchedCred.ipIdentity];
    return {
      presentationValid: true,
      credentialActive: true,
      accountOrCis8Bound: true,
      credentialIdentityProviderIndex: matchedCred.ipIdentity,
      ...(verifiedStatements ? { verifiedStatements } : {}),
      ...(mappedAssurance ? { issuerAssurance: mappedAssurance } : {}),
    };
  };
}
