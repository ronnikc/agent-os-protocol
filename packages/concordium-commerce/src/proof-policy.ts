// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Composable Concordium counterparty identity and zero-knowledge proof policy
 * hooks for x402 payment preflight and self-hosted facilitators.
 *
 * Allows resource servers and self-hosted facilitators to report or enforce:
 * - Seller on-chain Concordium credential validity (identity provider & expiry)
 * - Seller Agent Registry binding (`verified-agent`)
 * - Seller domain-bound zero-knowledge proofs (`/.well-known/concordium-proof.json`)
 * - Buyer zero-knowledge proofs requested via `quote.extra.buyerProof` (e.g. `["adult"]`, `["eu"]`)
 */

import { AccountAddress, type AccountInfo } from '@concordium/web-sdk';
import type { FacilitatorPolicyHook, FacilitatorPolicyResult } from './facilitator.js';

export type CounterpartyIdentityStatus =
  | 'verified-agent'
  | 'identity-backed'
  | 'expired'
  | 'not-read';

export type SellerPolicyMode = 'report' | 'identity' | 'verified-agent' | 'proof';

export interface AccountCredentialSummary {
  status: 'identity-backed' | 'expired' | 'not-read';
  identityProvider?: number;
  validTo?: string;
}

export interface SellerProofRecord {
  version?: number;
  payTo: string;
  origin: string;
  predicates: string[];
  presentation: unknown;
}

export interface BuyerProofAttachment {
  payer: string;
  predicates: string[];
  presentation: unknown;
}

export interface SellerIdentityReport {
  status: CounterpartyIdentityStatus;
  payTo: string;
  identityProvider?: number;
  validTo?: string;
  agentDid?: string;
  proof?: {
    verified: boolean;
    predicates: string[];
    origin?: string;
    reason?: string;
  };
}

export interface AccountInfoReader {
  getAccountInfo(address: AccountAddress.Type): Promise<Pick<AccountInfo, 'accountCredentials'>>;
}

export interface RegisteredAgentLookupResult {
  active: boolean;
  did?: string;
  walletAddress?: string;
  endpoints?: string[];
}

export interface CounterpartyPolicyOptions {
  /** Seller trust requirement (default: 'report' — attaches identity report without blocking). */
  sellerPolicy?: SellerPolicyMode;
  /** Optional Concordium gRPC reader to inspect on-chain account credentials. */
  node?: AccountInfoReader;
  /** Optional lookup against Concordium's Agent Registry for a seller payTo / resource URL. */
  resolveAgentRegistration?: (
    payTo: string,
    resourceUrl?: string,
  ) => Promise<RegisteredAgentLookupResult | null | undefined>;
  /** Optional cryptographic verifier for seller ZK proofs served at /.well-known/concordium-proof.json. */
  verifySellerZkProof?: (proof: SellerProofRecord) => Promise<{ valid: boolean; predicates?: string[]; reason?: string }>;
  /** Optional cryptographic verifier for buyer ZK proofs attached to payments when quote.extra.buyerProof is set. */
  verifyBuyerZkProof?: (
    proof: BuyerProofAttachment,
    requiredPredicates: string[],
  ) => Promise<{ valid: boolean; predicates?: string[]; reason?: string }>;
  /** Optional fetch implementation (for testing or custom transports). */
  fetchFn?: typeof fetch;
  /** Allow http:// loopback URLs when fetching /.well-known/concordium-proof.json (for local dev/tests). */
  allowLoopbackHttp?: boolean;
  /** Optional clock override for deterministic expiry tests. */
  now?: () => Date;
}

function currentYearMonth(now: Date): string {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  return `${y}${m}`;
}

/**
 * Inspects a Concordium account's on-chain credential metadata (`ipIdentity` and `validTo`)
 * without exposing any personal information.
 */
export async function inspectConcordiumAccountCredential(
  node: AccountInfoReader,
  accountAddress: string,
  now: () => Date = () => new Date(),
): Promise<AccountCredentialSummary> {
  try {
    const addr = AccountAddress.fromBase58(accountAddress);
    const info = await node.getAccountInfo(addr);
    const creds = info?.accountCredentials ? Object.values(info.accountCredentials) : [];
    if (creds.length === 0) return { status: 'not-read' };

    const ym = currentYearMonth(now());
    let bestExpired: AccountCredentialSummary | undefined;

    for (const entry of creds) {
      const contents = (entry as unknown as { value?: { contents?: Record<string, unknown> } })?.value?.contents;
      if (!contents || typeof contents !== 'object') continue;
      const ipIdentity = typeof contents.ipIdentity === 'number' ? contents.ipIdentity : undefined;
      const policy = contents.policy as { validTo?: unknown } | undefined;
      const validTo = typeof policy?.validTo === 'string' ? policy.validTo : undefined;

      if (validTo && /^\d{6}$/.test(validTo)) {
        if (validTo >= ym) {
          return { status: 'identity-backed', identityProvider: ipIdentity, validTo };
        }
        bestExpired ??= { status: 'expired', identityProvider: ipIdentity, validTo };
      } else if (ipIdentity !== undefined) {
        return { status: 'identity-backed', identityProvider: ipIdentity };
      }
    }

    return bestExpired ?? { status: 'not-read' };
  } catch {
    return { status: 'not-read' };
  }
}

function isAllowedProofOrigin(url: URL, allowLoopbackHttp: boolean): boolean {
  if (url.protocol === 'https:') return true;
  if (allowLoopbackHttp && url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost')) {
    return true;
  }
  return false;
}

/**
 * Fetches and validates `/.well-known/concordium-proof.json` for a paid endpoint origin,
 * ensuring the proof document binds the expected `payTo` account and origin before calling
 * the cryptographic verifier.
 */
export async function verifySellerWellKnownProof(
  resourceUrl: string,
  payTo: string,
  options: {
    verifyZkProof: (proof: SellerProofRecord) => Promise<{ valid: boolean; predicates?: string[]; reason?: string }>;
    fetchFn?: typeof fetch;
    allowLoopbackHttp?: boolean;
  },
): Promise<{ verified: boolean; predicates: string[]; origin?: string; reason?: string }> {
  let parsed: URL;
  try {
    parsed = new URL(resourceUrl);
  } catch {
    return { verified: false, predicates: [], reason: 'invalid_resource_url' };
  }
  if (!isAllowedProofOrigin(parsed, Boolean(options.allowLoopbackHttp))) {
    return { verified: false, predicates: [], origin: parsed.origin, reason: 'https_required_for_proof' };
  }

  const wellKnownUrl = new URL('/.well-known/concordium-proof.json', parsed.origin);
  const fetchImpl = options.fetchFn ?? fetch;
  try {
    const res = await fetchImpl(wellKnownUrl, {
      method: 'GET',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) {
      await res.body?.cancel();
      return { verified: false, predicates: [], origin: parsed.origin, reason: `proof_http_${res.status}` };
    }
    const text = await res.text();
    if (text.length > 65_536) {
      return { verified: false, predicates: [], origin: parsed.origin, reason: 'proof_exceeds_size_limit' };
    }
    const doc = JSON.parse(text) as Partial<SellerProofRecord>;
    if (
      typeof doc.payTo !== 'string' ||
      typeof doc.origin !== 'string' ||
      !Array.isArray(doc.predicates) ||
      doc.presentation === undefined
    ) {
      return { verified: false, predicates: [], origin: parsed.origin, reason: 'malformed_proof_document' };
    }

    const expectedPayTo = AccountAddress.fromBase58(payTo);
    const proofPayTo = AccountAddress.fromBase58(doc.payTo);
    if (!AccountAddress.isAlias(expectedPayTo, proofPayTo)) {
      return { verified: false, predicates: [], origin: parsed.origin, reason: 'proof_payto_mismatch' };
    }
    if (doc.origin !== parsed.origin) {
      return { verified: false, predicates: [], origin: parsed.origin, reason: 'proof_origin_mismatch' };
    }

    const record: SellerProofRecord = {
      version: doc.version,
      payTo: proofPayTo.address,
      origin: doc.origin,
      predicates: doc.predicates.filter((p): p is string => typeof p === 'string'),
      presentation: doc.presentation,
    };
    const verified = await options.verifyZkProof(record);
    return {
      verified: verified.valid,
      predicates: verified.predicates ?? record.predicates,
      origin: parsed.origin,
      ...(verified.reason ? { reason: verified.reason } : {}),
    };
  } catch {
    return { verified: false, predicates: [], origin: parsed.origin, reason: 'proof_fetch_or_verify_failed' };
  }
}

export async function inspectSellerIdentity(
  payTo: string,
  resourceUrl: string | undefined,
  options: Pick<
    CounterpartyPolicyOptions,
    'node' | 'resolveAgentRegistration' | 'verifySellerZkProof' | 'fetchFn' | 'allowLoopbackHttp' | 'now'
  >,
): Promise<SellerIdentityReport> {
  const normalizedPayTo = AccountAddress.fromBase58(payTo).address;
  const cred: AccountCredentialSummary = options.node
    ? await inspectConcordiumAccountCredential(options.node, normalizedPayTo, options.now)
    : { status: 'not-read' };

  let status: CounterpartyIdentityStatus = cred.status;
  let agentDid: string | undefined;

  if (options.resolveAgentRegistration) {
    try {
      const reg = await options.resolveAgentRegistration(normalizedPayTo, resourceUrl);
      if (reg?.active) {
        const walletMatches = !reg.walletAddress || AccountAddress.isAlias(
          AccountAddress.fromBase58(reg.walletAddress),
          AccountAddress.fromBase58(normalizedPayTo),
        );
        const endpointMatches = !resourceUrl || !reg.endpoints || reg.endpoints.length === 0 || reg.endpoints.includes(resourceUrl);
        if (walletMatches && endpointMatches && cred.status !== 'expired') {
          status = 'verified-agent';
          agentDid = reg.did;
        }
      }
    } catch {
      // Registry lookup failures leave credential status intact.
    }
  }

  let proof: SellerIdentityReport['proof'];
  if (resourceUrl && options.verifySellerZkProof) {
    proof = await verifySellerWellKnownProof(resourceUrl, normalizedPayTo, {
      verifyZkProof: options.verifySellerZkProof,
      fetchFn: options.fetchFn,
      allowLoopbackHttp: options.allowLoopbackHttp,
    });
  }

  return {
    status,
    payTo: normalizedPayTo,
    ...(cred.identityProvider !== undefined ? { identityProvider: cred.identityProvider } : {}),
    ...(cred.validTo ? { validTo: cred.validTo } : {}),
    ...(agentDid ? { agentDid } : {}),
    ...(proof ? { proof } : {}),
  };
}

function extractRequiredBuyerPredicates(extra: Record<string, unknown> | undefined): string[] {
  const raw = extra?.buyerProof;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is string => typeof item === 'string' && /^[a-z0-9._-]{1,64}$/i.test(item.trim()))
    .map((item) => item.trim());
}

function extractBuyerProofAttachment(payload: unknown): BuyerProofAttachment | null {
  if (!payload || typeof payload !== 'object') return null;
  const top = payload as Record<string, unknown>;
  const fromExtensions = (top.extensions as Record<string, unknown> | undefined)?.['concordium-buyer-proof'];
  const fromInner = (top.payload as Record<string, unknown> | undefined)?.buyerProof;
  const candidate = (fromExtensions ?? fromInner) as Partial<BuyerProofAttachment> | undefined;
  if (
    !candidate ||
    typeof candidate !== 'object' ||
    typeof candidate.payer !== 'string' ||
    !Array.isArray(candidate.predicates) ||
    candidate.presentation === undefined
  ) {
    return null;
  }
  return {
    payer: candidate.payer,
    predicates: candidate.predicates.filter((p): p is string => typeof p === 'string'),
    presentation: candidate.presentation,
  };
}

/**
 * Creates a `FacilitatorPolicyHook` combining seller identity / registry / ZK proof
 * checks with buyer ZK proof enforcement (`quote.extra.buyerProof`).
 */
export function createCounterpartyPolicyHook(options: CounterpartyPolicyOptions): FacilitatorPolicyHook {
  const sellerMode: SellerPolicyMode = options.sellerPolicy ?? 'report';

  return async ({ payload, requirements, payer }): Promise<FacilitatorPolicyResult> => {
    const resourceUrl = payload.resource?.url;
    const sellerReport = await inspectSellerIdentity(requirements.payTo, resourceUrl, options);
    const extensions: Record<string, unknown> = {
      'concordium-identity': sellerReport,
    };

    if (sellerMode === 'identity') {
      if (sellerReport.status === 'expired') {
        return { ok: false, reason: 'seller_credential_expired', extensions };
      }
      if (sellerReport.status !== 'identity-backed' && sellerReport.status !== 'verified-agent') {
        return { ok: false, reason: 'seller_identity_required', extensions };
      }
    } else if (sellerMode === 'verified-agent') {
      if (sellerReport.status !== 'verified-agent') {
        return { ok: false, reason: 'seller_verified_agent_required', extensions };
      }
    } else if (sellerMode === 'proof') {
      if (!sellerReport.proof?.verified) {
        return { ok: false, reason: 'seller_proof_required', extensions };
      }
    }

    const requiredBuyerPredicates = extractRequiredBuyerPredicates(
      requirements.extra as Record<string, unknown> | undefined,
    );
    if (requiredBuyerPredicates.length > 0) {
      const attachment = extractBuyerProofAttachment(payload);
      if (!attachment) {
        return { ok: false, reason: 'buyer_proof_required', extensions };
      }
      let attachmentPayer: AccountAddress.Type;
      let actualPayer: AccountAddress.Type;
      try {
        attachmentPayer = AccountAddress.fromBase58(attachment.payer);
        actualPayer = AccountAddress.fromBase58(payer);
      } catch {
        return { ok: false, reason: 'buyer_proof_invalid', extensions };
      }
      if (!AccountAddress.isAlias(attachmentPayer, actualPayer)) {
        return { ok: false, reason: 'buyer_proof_invalid', extensions };
      }
      if (!options.verifyBuyerZkProof) {
        return { ok: false, reason: 'buyer_proof_verifier_unconfigured', extensions };
      }
      const verified = await options.verifyBuyerZkProof(attachment, requiredBuyerPredicates);
      const provenSet = new Set(verified.predicates ?? attachment.predicates);
      const allSatisfied = requiredBuyerPredicates.every((p) => provenSet.has(p));
      if (!verified.valid || !allSatisfied) {
        return {
          ok: false,
          reason: 'buyer_proof_invalid',
          extensions: {
            ...extensions,
            'concordium-buyer-proof': {
              verified: false,
              required: requiredBuyerPredicates,
              ...(verified.reason ? { reason: verified.reason } : {}),
            },
          },
        };
      }
      extensions['concordium-buyer-proof'] = {
        verified: true,
        predicates: requiredBuyerPredicates,
      };
    }

    return { ok: true, extensions };
  };
}
