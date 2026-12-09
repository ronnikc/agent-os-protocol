// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Federated Cross-Org A2A Discovery & Verifiable Handoff Protocol
 * (`@agent-os-protocol/protocol-core` — Phase 15 / AO-15A).
 *
 * Allows independent Agent OS Lobbies (Org A <-> Org B) to discover signed
 * CIS-8004 `did:ccd:` Agent Cards, negotiate commercial (`x402`) and privacy
 * (`IEEE 7012 / ePD 5(3)`) terms, commit upfront to a shared `TaskVerifierContract`
 * digest, and execute verifiable cross-org handoffs with zero secret exposure.
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from 'node:crypto';
import {
  canonicalDecisionJson,
  verifyDecisionReceipt,
  type DecisionReceipt,
} from './decision-receipts.js';
import type { TaskVerifierContract, VerificationVerdict } from './task-verifiers.js';

export const FEDERATION_SCHEMA = 'agent-os-federation/v1' as const;
export const FEDERATED_CARD_SCHEMA = 'agent-os-federated-card/v1' as const;
export const FEDERATION_WELL_KNOWN_PATH = '/.well-known/agent-os-federation.json' as const;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const PRIVATE_IPV4_RE = /^(?:10\.|127\.|169\.254\.|192\.168\.|0\.|172\.(?:1[6-9]|2\d|3[01])\.)/;
const PRIVATE_IPV6_RE = /^\[?(?:fe[89ab][0-9a-f]:|fc[0-9a-f]{2}:|fd[0-9a-f]{2}:|::1|::)/i;

const FORBIDDEN_FEDERATION_KEY_RE =
  /(api[_-]?key|secret|password|passwd|private[_-]?key|access[_-]?token|refresh[_-]?token|mnemonic|seed[_-]?phrase|vault|bearer|dotenv|\.env\b)/i;

const FORBIDDEN_FEDERATION_VALUE_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bsk-ant-[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/i,
];

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

/**
 * SSRF guard for cross-org federation URLs.
 * Enforces HTTPS-only (loopback allowed only when `allowLoopback: true` in dev/test),
 * rejects embedded credentials, private/link-local/metadata IPs, and `.local`/`.internal` hosts.
 */
export function validateFederationEndpointUrl(
  rawUrl: string,
  options: { allowLoopback?: boolean } = {},
): { ok: true; url: URL } | { ok: false; code: 'FEDERATION_SSRF_BLOCKED' | 'INVALID_URL'; error: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, code: 'INVALID_URL', error: 'Federation URL must not be empty.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, code: 'INVALID_URL', error: `Invalid federation URL: ${trimmed}` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, code: 'FEDERATION_SSRF_BLOCKED', error: 'Federation URL must not contain embedded credentials.' };
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = LOOPBACK_HOSTS.has(host) || host.startsWith('127.');
  if (isLoopback) {
    if (!options.allowLoopback) {
      return {
        ok: false,
        code: 'FEDERATION_SSRF_BLOCKED',
        error: `Loopback federation URL "${parsed.origin}" requires explicit allowLoopback opt-in.`,
      };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, code: 'INVALID_URL', error: 'Federation URL must use http:// or https://.' };
    }
    return { ok: true, url: parsed };
  }

  if (parsed.protocol !== 'https:') {
    return {
      ok: false,
      code: 'FEDERATION_SSRF_BLOCKED',
      error: `Remote federation endpoint "${parsed.origin}" must use https://.`,
    };
  }
  if (
    PRIVATE_IPV4_RE.test(host) ||
    PRIVATE_IPV6_RE.test(host) ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal'
  ) {
    return {
      ok: false,
      code: 'FEDERATION_SSRF_BLOCKED',
      error: `Private or metadata host "${host}" is blocked by cross-org federation SSRF guard.`,
    };
  }
  return { ok: true, url: parsed };
}

/** Recursively scans a cross-org payload for forbidden secret keys or credential patterns. */
export function scanFederatedPayloadForSecrets(value: unknown, path = 'payload'): string | null {
  if (typeof value === 'string') {
    for (const pat of FORBIDDEN_FEDERATION_VALUE_PATTERNS) {
      if (pat.test(value)) return `Secret token detected at ${path}`;
    }
    return null;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = scanFederatedPayloadForSecrets(value[i], `${path}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_FEDERATION_KEY_RE.test(k)) {
        return `Forbidden secret field "${k}" at ${path}.${k}`;
      }
      const hit = scanFederatedPayloadForSecrets(v, `${path}.${k}`);
      if (hit) return hit;
    }
  }
  return null;
}

export interface FederatedPricingTerms {
  asset: string;
  amount: string;
  recipient: string;
  network: string;
}

export interface FederatedConsentTerms {
  regime: string;
  ieee7012Term: string;
  disclosureHash: string;
}

export interface FederatedAgentCardBody {
  schema: typeof FEDERATED_CARD_SCHEMA;
  orgId: string;
  lobbyId: string;
  agentDid: string;
  displayName: string;
  capabilities: string[];
  protocols: Array<'a2a' | 'mcp'>;
  x402Pricing: FederatedPricingTerms;
  consentDisclosure: FederatedConsentTerms;
  handoffEndpoint: string;
  issuedAt: string;
  expiresAt: string;
}

export interface SignedFederatedAgentCard extends FederatedAgentCardBody {
  cardSha256: string;
  alg: 'ed25519' | 'es256';
  publicKeyPem: string;
  signature: string;
}

export interface FederationDiscoveryDocument {
  schema: typeof FEDERATION_SCHEMA;
  orgId: string;
  lobbyId: string;
  displayName: string;
  handoffUrl: string;
  agents: SignedFederatedAgentCard[];
  publishedAt: string;
}

export interface FederatedHandoffOffer {
  offerId: string;
  buyerOrgId: string;
  sellerOrgId: string;
  sellerAgentDid: string;
  taskTitle: string;
  taskDescription: string;
  /** Deterministic SHA-256 digest from `computeCommerceQuoteTermsDigest()`. */
  quoteTermsDigest: string;
  /** Deterministic SHA-256 digest of the bilateral `IEEE 7012 / ePD 5(3)` consent receipt. */
  consentReceiptHash: string;
  /** Mutually agreed objective completion verifier. */
  verifierContract: TaskVerifierContract;
  /** SHA-256 digest of `verifierContract` committed by both organizations upfront. */
  verifierContractSha256: string;
  /** Buyer's cryptographic approval receipt(s) (single or M-of-N quorum). */
  buyerDecisionReceipts: DecisionReceipt[];
  createdAt: string;
}

export interface FederatedHandoffResult {
  offerId: string;
  sellerOrgId: string;
  sellerAgentDid: string;
  status: 'completed' | 'rejected' | 'verification_failed';
  artifactSummary: string;
  artifactSha256: string;
  verifierContractSha256: string;
  verificationVerdict?: VerificationVerdict;
  completedAt: string;
  reason?: string;
}

const CARD_DOMAIN_PREFIX = 'agent-os-federated-card-v1:';

export function computeVerifierContractSha256(contract: TaskVerifierContract): string {
  return sha256Hex(`agent-os-verifier-contract-v1:${canonicalDecisionJson(contract)}`);
}

export function computeFederatedAgentCardSha256(body: FederatedAgentCardBody): string {
  return sha256Hex(`${CARD_DOMAIN_PREFIX}${canonicalDecisionJson(body)}`);
}

export function signFederatedAgentCard(
  body: Omit<FederatedAgentCardBody, 'schema'>,
  params: {
    privateKey: KeyObject | string;
    publicKey?: KeyObject | string;
    alg?: 'ed25519' | 'es256';
  },
): SignedFederatedAgentCard {
  const fullBody: FederatedAgentCardBody = {
    schema: FEDERATED_CARD_SCHEMA,
    ...body,
  };
  const cardSha256 = computeFederatedAgentCardSha256(fullBody);
  const alg = params.alg ?? 'ed25519';
  const priv = typeof params.privateKey === 'string' ? createPrivateKey(params.privateKey) : params.privateKey;
  const pub = params.publicKey
    ? typeof params.publicKey === 'string'
      ? createPublicKey(params.publicKey)
      : params.publicKey
    : createPublicKey(priv);
  const bytes = Buffer.from(`${CARD_DOMAIN_PREFIX}${canonicalDecisionJson(fullBody)}`, 'utf8');
  const sig =
    alg === 'ed25519'
      ? cryptoSign(null, bytes, priv).toString('base64url')
      : cryptoSign('sha256', bytes, { key: priv, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  return {
    ...fullBody,
    cardSha256,
    alg,
    publicKeyPem: pub.export({ type: 'spki', format: 'pem' }).toString(),
    signature: sig,
  };
}

export async function verifyFederatedAgentCard(
  card: SignedFederatedAgentCard,
  options: {
    nowMs?: number;
    isRevoked?: (agentDid: string) => Promise<boolean> | boolean;
  } = {},
): Promise<{ valid: boolean; code?: string; reason?: string }> {
  if (!card || card.schema !== FEDERATED_CARD_SCHEMA) {
    return { valid: false, code: 'INVALID_CARD_SCHEMA', reason: 'Unsupported federated Agent Card schema.' };
  }
  const secretHit = scanFederatedPayloadForSecrets(card, 'federated_card');
  if (secretHit) {
    return { valid: false, code: 'SECRET_MATERIAL_FORBIDDEN', reason: secretHit };
  }
  const nowMs = options.nowMs ?? Date.now();
  if (Date.parse(card.expiresAt) <= nowMs) {
    return { valid: false, code: 'CARD_EXPIRED', reason: 'Federated Agent Card has expired.' };
  }
  if (options.isRevoked && (await options.isRevoked(card.agentDid))) {
    return { valid: false, code: 'AGENT_REVOKED', reason: `Agent DID "${card.agentDid}" is revoked.` };
  }

  const body: FederatedAgentCardBody = {
    schema: card.schema,
    orgId: card.orgId,
    lobbyId: card.lobbyId,
    agentDid: card.agentDid,
    displayName: card.displayName,
    capabilities: card.capabilities,
    protocols: card.protocols,
    x402Pricing: card.x402Pricing,
    consentDisclosure: card.consentDisclosure,
    handoffEndpoint: card.handoffEndpoint,
    issuedAt: card.issuedAt,
    expiresAt: card.expiresAt,
  };
  const recomputed = computeFederatedAgentCardSha256(body);
  if (card.cardSha256 !== recomputed) {
    return { valid: false, code: 'CARD_SHA256_MISMATCH', reason: 'Agent Card digest mismatch.' };
  }

  try {
    const pub = createPublicKey(card.publicKeyPem);
    const bytes = Buffer.from(`${CARD_DOMAIN_PREFIX}${canonicalDecisionJson(body)}`, 'utf8');
    const sigBytes = Buffer.from(card.signature, 'base64url');
    const ok =
      card.alg === 'ed25519'
        ? cryptoVerify(null, bytes, pub, sigBytes)
        : cryptoVerify('sha256', bytes, { key: pub, dsaEncoding: 'ieee-p1363' }, sigBytes);
    if (!ok) {
      return { valid: false, code: 'INVALID_CARD_SIGNATURE', reason: 'Agent Card signature verification failed.' };
    }
    return { valid: true };
  } catch {
    return { valid: false, code: 'INVALID_CARD_SIGNATURE', reason: 'Malformed public key or signature.' };
  }
}

export function verifyFederatedOfferReceipts(
  offer: FederatedHandoffOffer,
): { ok: true; verifiedCount: number } | { ok: false; code: string; error: string } {
  const secretHit = scanFederatedPayloadForSecrets(offer, 'federated_offer');
  if (secretHit) {
    return { ok: false, code: 'SECRET_MATERIAL_FORBIDDEN', error: secretHit };
  }
  const shaRe = /^[a-f0-9]{64}$/i;
  if (!shaRe.test(offer.quoteTermsDigest || '') || !shaRe.test(offer.consentReceiptHash || '')) {
    return {
      ok: false,
      code: 'NEGOTIATION_TERMS_REQUIRED',
      error: 'Valid 64-hex quoteTermsDigest (x402) and consentReceiptHash (IEEE 7012) are required.',
    };
  }
  const expectedVerifierSha = computeVerifierContractSha256(offer.verifierContract);
  if (offer.verifierContractSha256 !== expectedVerifierSha) {
    return {
      ok: false,
      code: 'VERIFIER_CONTRACT_MISMATCH',
      error: 'verifierContractSha256 does not match canonical verifierContract.',
    };
  }
  if (!Array.isArray(offer.buyerDecisionReceipts) || offer.buyerDecisionReceipts.length === 0) {
    return {
      ok: false,
      code: 'INVALID_BUYER_RECEIPT',
      error: 'At least one cryptographically signed buyer DecisionReceipt is required.',
    };
  }
  const seenSigners = new Set<string>();
  for (const rcpt of offer.buyerDecisionReceipts) {
    const check = verifyDecisionReceipt(rcpt);
    if (!check.valid) {
      return {
        ok: false,
        code: 'INVALID_BUYER_RECEIPT',
        error: `Buyer DecisionReceipt verification failed: ${check.reason ?? 'invalid'}`,
      };
    }
    seenSigners.add(rcpt.signer.id);
  }
  return { ok: true, verifiedCount: seenSigners.size };
}

/**
 * Discover a remote organization's opted-in federated Agent Cards over SSRF-guarded HTTP(S)
 * with `redirect: 'error'`.
 */
export async function discoverRemoteFederation(
  remoteOrigin: string,
  options: { allowLoopback?: boolean; fetchFn?: typeof fetch } = {},
): Promise<
  | { ok: true; document: FederationDiscoveryDocument }
  | { ok: false; code: string; error: string }
> {
  const urlCheck = validateFederationEndpointUrl(
    `${remoteOrigin.replace(/\/+$/, '')}${FEDERATION_WELL_KNOWN_PATH}`,
    { allowLoopback: options.allowLoopback },
  );
  if (!urlCheck.ok) return urlCheck;

  const fetchFn = options.fetchFn ?? fetch;
  const res = await fetchFn(urlCheck.url.toString(), {
    method: 'GET',
    redirect: 'error',
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) {
    return { ok: false, code: 'DISCOVERY_HTTP_ERROR', error: `Federation discovery returned HTTP ${res.status}` };
  }
  const doc = (await res.json()) as FederationDiscoveryDocument;
  if (!doc || doc.schema !== FEDERATION_SCHEMA || !Array.isArray(doc.agents)) {
    return { ok: false, code: 'INVALID_DISCOVERY_DOC', error: 'Malformed federation discovery document.' };
  }
  return { ok: true, document: doc };
}

/**
 * Dispatch a verified `FederatedHandoffOffer` to a remote Seller Lobby over SSRF-guarded HTTP(S)
 * with `redirect: 'error'`.
 */
export async function dispatchFederatedHandoff(
  offer: FederatedHandoffOffer,
  handoffEndpoint: string,
  options: { allowLoopback?: boolean; fetchFn?: typeof fetch } = {},
): Promise<
  | { ok: true; status: number; result: FederatedHandoffResult }
  | { ok: false; status: number; code: string; error: string }
> {
  const urlCheck = validateFederationEndpointUrl(handoffEndpoint, { allowLoopback: options.allowLoopback });
  if (!urlCheck.ok) return { ok: false, status: 403, code: urlCheck.code, error: urlCheck.error };

  const secretHit = scanFederatedPayloadForSecrets(offer, 'outbound_federated_offer');
  if (secretHit) {
    return { ok: false, status: 400, code: 'SECRET_MATERIAL_FORBIDDEN', error: secretHit };
  }

  const fetchFn = options.fetchFn ?? fetch;
  const res = await fetchFn(urlCheck.url.toString(), {
    method: 'POST',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(offer),
  });
  const data = (await res.json()) as any;
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      code: String(data?.code ?? 'HANDOFF_REJECTED'),
      error: String(data?.error ?? `Remote federation returned HTTP ${res.status}`),
    };
  }
  return { ok: true, status: res.status, result: data.result as FederatedHandoffResult };
}
