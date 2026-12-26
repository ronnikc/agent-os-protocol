// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 35 (`AO-35A`–`AO-35C`): Hosted Concordium & Multi-Chain x402 Paid Services Marketplace Routes.
 *
 * Endpoints:
 *  - GET  /api/v1/marketplace/seller-lobbies          — list Swarm Lobbies accessible by seller's Concordium wallet + configured AI providers
 *  - POST /api/v1/marketplace/seller-lobbies          — create a dedicated Service Lobby owned by seller's Concordium wallet (+ optional encrypted AI key)
 *  - POST /api/v1/marketplace/seller-lobbies/:id/provider-key — seal/update an encrypted AI provider API key into a seller-owned Lobby
 *  - GET  /api/v1/marketplace/services                — public searchable catalog + templates + supported chains
 *  - POST /api/v1/marketplace/services                — publish/update x402 paid service (verified did:ccd: required)
 *  - GET  /api/v1/marketplace/services/:slug          — single service details + recent verifiable receipts
 *  - GET  /api/v1/marketplace/services/:slug/receipts — public SHA-256 delivery receipts
 *  - GET  /.well-known/x402.json                      — standard x402 discovery directory feed
 *  - GET  /x402/services/:slug                        — HTTP 402 Payment Required quote (or 200 if ?format=quote)
 *  - POST /x402/services/:slug/invoke                 — x402-gated execution (402 if unpaid, 409 on replay, 200 with receipt)
 *  - GET  /x402/artifacts/:id                         — serves generated PNG/SVG deliverable artifacts
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  computeServiceConfigDigest,
  validateServiceInputAgainstContract,
  verifyServiceEvaluationReceipt,
  type JobTrialFieldSchema,
  type LobbyMessage,
  type LobbySession,
  type LobbyTask,
  type SignedServiceEvaluationReceipt,
} from '@agent-os-protocol/protocol-core';
import {
  SUPPORTED_X402_MERCHANT_CHAINS,
  X402_MERCHANT_ERROR_CODES,
  X402_SERVICE_TEMPLATES,
  applySpotPricesToListing,
  applySpotPricesToRails,
  assertNoPrivateListingData,
  buildTestedRevisionDescriptor,
  buildX402PaymentRecoveryKey,
  computeCanonicalX402RequestDigest,
  computeX402ServiceTermsDigest,
  executeX402Service,
  getLiveX402SpotPrices,
  normalizeMerchantChain,
  normalizeX402TxHashForChain,
  parseStrictIJsonObject,
  parseX402PaymentHeader,
  resolveCanonicalX402ServiceSlug,
  resolveX402ExecutionTarget,
  verifyX402PaymentOnChain,
  type AuthoritativeOrderEngine,
  type DevicePairingStore,
  type PublishX402ServiceInput,
  type X402DeliveryReceipt,
  type X402ExecutionResult,
  type X402OnChainVerifier,
  type X402OnChainVerifyResult,
  type X402ParsedPaymentHeader,
  type X402ServiceMarketplaceStore,
} from '@agent-os-protocol/concordium-commerce';
import { listProviderKeys, resolveProviderKey, setProviderKey } from '../providers/key-custody.js';
import { isProduction, validateSessionToken } from '../auth/identityProof.js';
import {
  buildNetworkBoundPrincipalEquivalents,
  doesClaimedDidMatchPrincipal,
  extractBearerAuthorization,
  isPlatformAdminDid,
  parseConcordiumAddressOrDid,
  requireVerifiedSellerPrincipal,
} from '../auth/platform-admin.js';
import { createWalletChallenge, verifyWalletChallenge } from '../auth/wallet-signin.js';
import {
  createPasskeyLoginChallenge,
  createPasskeyRegisterChallenge,
  verifyPasskeyLoginAssertion,
  verifyPasskeyRegistration,
} from '../auth/passkey-auth.js';
import { verifyAccountSignatureFresh, type AccountInfoSource } from '../auth/concordium-verifier.js';
import type { LobbyStore } from '../store.js';
import type { PublisherModerationStore } from '../moderation/publisher-moderation-store.js';
import type { PublicationAlertsStore } from '../moderation/publication-alerts-store.js';
import type { JobServicesRuntime } from '../job-services-runtime.js';

const CONCORDIUM_BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]{40,60}$/;
const DANGEROUS_SVG_RE = /<script\b|<foreignObject\b|<iframe\b|<object\b|<embed\b|\bon[a-z]+\s*=|javascript:|data\s*:\s*text\/html/i;

const routeRateBuckets = new Map<string, number[]>();
function checkIpRateLimit(req: IncomingMessage, bucket: string, maxRequests: number, windowMs: number): boolean {
  const fwd = typeof req.headers['x-forwarded-for'] === 'string' ? req.headers['x-forwarded-for'].split(',')[0].trim() : '';
  const ip = fwd || req.socket?.remoteAddress || 'unknown';
  const key = `${bucket}:${ip}`;
  const now = Date.now();
  const prev = (routeRateBuckets.get(key) ?? []).filter((ts) => now - ts < windowMs);
  if (prev.length >= maxRequests) {
    routeRateBuckets.set(key, prev);
    return false;
  }
  prev.push(now);
  routeRateBuckets.set(key, prev);
  if (routeRateBuckets.size > 2000) {
    const oldestKey = routeRateBuckets.keys().next().value;
    if (oldestKey) routeRateBuckets.delete(oldestKey);
  }
  return true;
}

function extractBearerToken(req: IncomingMessage): string {
  return extractBearerAuthorization(req);
}

function getAuditRequestId(req: IncomingMessage): string {
  const raw = typeof req.headers['x-request-id'] === 'string' ? req.headers['x-request-id'].trim() : '';
  return raw ? raw.slice(0, 128) : `req_${randomUUID()}`;
}

async function canSellerAccessLobby(
  store: LobbyStore,
  lobby: LobbySession,
  equivalents: Set<string>,
  requireManager = false,
  allowQuarantined = false,
): Promise<{ allowed: boolean; role: string }> {
  if (lobby.status === 'closed') return { allowed: false, role: 'none' };
  if (lobby.status === 'quarantined' && !allowQuarantined) return { allowed: false, role: 'none' };
  if (lobby.created_by && equivalents.has(lobby.created_by)) {
    return { allowed: true, role: 'owner' };
  }
  const members = await store.listMembers(lobby.lobby_id);
  const nowMs = Date.now();
  const allowedRoles = requireManager
    ? new Set(['owner', 'admin'])
    : new Set(['owner', 'admin', 'operator', 'contributor', 'approver']);
  for (const m of members) {
    if (!m || m.status !== 'active') continue;
    if (m.expires_at && Date.parse(m.expires_at) <= nowMs) continue;
    if (equivalents.has(m.identity_ref) && allowedRoles.has(m.role)) {
      return { allowed: true, role: m.role };
    }
  }
  return { allowed: false, role: 'none' };
}

async function summarizeSellerLobby(store: LobbyStore, lobby: LobbySession, role: string) {
  const keys = await listProviderKeys(store, lobby.lobby_id);
  const configuredProviders = [...new Set(keys.map((k) => k.provider))];
  return {
    lobbyId: lobby.lobby_id,
    name: lobby.name,
    visibility: lobby.visibility || 'public',
    status: lobby.status,
    role,
    createdBy: lobby.created_by,
    createdAt: lobby.created_at,
    ...(lobby.quarantined_at ? { quarantinedAt: lobby.quarantined_at } : {}),
    ...(lobby.quarantined_by ? { quarantinedBy: lobby.quarantined_by } : {}),
    ...(lobby.quarantine_reason ? { quarantineReason: lobby.quarantine_reason } : {}),
    configuredProviders,
    providerKeys: keys.map((k) => ({
      provider: k.provider,
      keyHint: k.key_hint,
      model: k.model,
      scope: k.scope,
      updatedAt: k.updated_at,
    })),
  };
}

export interface X402ServicesRouteContext {
  path: string;
  url: URL;
  req: IncomingMessage;
  res: ServerResponse;
  store: LobbyStore;
  x402Store: X402ServiceMarketplaceStore;
  /** Optional authoritative Spend Control order engine for verified hosted-balance settlements. */
  orderEngine?: AuthoritativeOrderEngine;
  /** Optional paired device store for authenticating paired device recovery requests. */
  devicePairingStore?: DevicePairingStore;
  publicOrigin: string;
  /** Account info source for Concordium Ed25519 wallet signature verification. */
  accountInfoSource?: AccountInfoSource;
  /** Optional custom on-chain payment verifier (defaults to live fail-closed `verifyX402PaymentOnChain`). */
  verifyPaymentOnChain?: X402OnChainVerifier;
  /** Optional durable SQLite publisher moderation store (live cross-process suspension & denied-attempt audit). */
  moderationStore?: PublisherModerationStore;
  /** Optional durable SQLite publication alerts & admin security inbox store (PR B). */
  alertsStore?: PublicationAlertsStore;
  /** Optional `v5.6.0` Reusable Agent Services runtime for additive `jobServiceRef` readiness metadata. */
  jobServicesRuntime?: JobServicesRuntime;
  /** Optional authoritative trusted public keys (PEM) for scoped Service Evaluation Receipts (Sprint 45.0.3). */
  evalReceiptTrustedPublicKeys?: ReadonlyArray<string>;
  /** Optional clock seam for deterministic evaluation-window expiry checks. */
  nowMs?: () => number;
  readBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  json: (data: unknown, status?: number) => void;
}

function publicListing(service: NonNullable<ReturnType<X402ServiceMarketplaceStore['getService']>>) {
  const { instructionPrompt, mcpConnectors, quarantineReason, quarantinedBy, retiredReason, promotedJob, ...visible } = service;
  const descriptor = buildTestedRevisionDescriptor(service);
  return { ...visible, mcpConnectors: [], descriptor };
}

// Project structural fields only. Never copy runner instructions or trial examples.
function publicJobSchema(fields: JobTrialFieldSchema[]): Record<string, unknown> {
  return {
    type: 'object', additionalProperties: false,
    required: fields.filter(f => f.required).map(f => f.name),
    properties: Object.fromEntries(fields.map(f => [f.name, {
      type: f.nullable ? [f.type, 'null'] : f.type,
      ...(f.enumValues?.length ? { enum: f.nullable ? [...f.enumValues, null] : f.enumValues } : {}),
      ...(f.min !== undefined ? { minimum: f.min } : {}), ...(f.max !== undefined ? { maximum: f.max } : {}),
    }])),
  };
}

const X402_IN_FLIGHT_BY_STORE = new WeakMap<X402ServiceMarketplaceStore, Set<string>>();
function getInFlightPendingRecoveries(x402Store: X402ServiceMarketplaceStore): Set<string> {
  let set = X402_IN_FLIGHT_BY_STORE.get(x402Store);
  if (!set) {
    set = new Set<string>();
    X402_IN_FLIGHT_BY_STORE.set(x402Store, set);
  }
  return set;
}

function parseMultiPemTrustedKeys(raw: string | undefined): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  const normalized = raw.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n').trim();
  const pemMatches = normalized.match(/-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/g);
  if (pemMatches && pemMatches.length > 0) {
    return pemMatches.map((m) => m.trim()).filter(Boolean);
  }
  return normalized
    .split(/[\r\n,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function resolveAuthoritativeEvalTrustedKeys(
  ctx: Pick<X402ServicesRouteContext, 'evalReceiptTrustedPublicKeys'>,
): string[] {
  const fromCtx = Array.isArray(ctx.evalReceiptTrustedPublicKeys)
    ? ctx.evalReceiptTrustedPublicKeys.flatMap((k) => parseMultiPemTrustedKeys(k))
    : [];
  const fromEnv = parseMultiPemTrustedKeys(process.env.AGENT_OS_EVAL_RECEIPT_TRUSTED_SIGNERS);
  return [...new Set([...fromCtx, ...fromEnv])];
}

function resolveServiceEvalStatus(
  x402Store: X402ServiceMarketplaceStore,
  svc: NonNullable<ReturnType<X402ServiceMarketplaceStore['getService']>>,
  ctx: Pick<X402ServicesRouteContext, 'evalReceiptTrustedPublicKeys' | 'nowMs'>,
) {
  const receipt = x402Store.getServiceEvaluationReceipt(svc.slug);
  const trustedKeys = resolveAuthoritativeEvalTrustedKeys(ctx);
  const expectedConfigDigest = computeServiceConfigDigest(svc);
  return verifyServiceEvaluationReceipt(receipt, {
    serviceSlug: svc.slug,
    expectedPublisherDid: svc.publisherDid,
    expectedConfigDigest,
    expectedServiceRevision: svc.revision,
    ...(svc.modelId ? { expectedModelId: svc.modelId } : {}),
    trustedPublicKeys: trustedKeys,
    allowSelfAttestationLabel: true,
    requireControlledTargetExecution: true,
    ...(ctx.nowMs ? { nowMs: ctx.nowMs() } : {}),
  });
}

export async function handleX402ServicesRoutes(ctx: X402ServicesRouteContext): Promise<boolean> {
  const { path, url, req, res, store, x402Store, orderEngine, devicePairingStore, publicOrigin, accountInfoSource, moderationStore, alertsStore, readBody, json } = ctx;
  const verifyOnChain: X402OnChainVerifier = ctx.verifyPaymentOnChain ?? verifyX402PaymentOnChain;
  const X402_IN_FLIGHT_PENDING_RECOVERIES = getInFlightPendingRecoveries(x402Store);
  const serverRequestId = randomUUID();
  const callerCorrelationId =
    typeof req.headers['x-request-id'] === 'string' && req.headers['x-request-id'].trim()
      ? req.headers['x-request-id'].trim().slice(0, 128)
      : undefined;
  const sourceIp = typeof req.socket?.remoteAddress === 'string' ? req.socket.remoteAddress : null;
  const rawXff = req.headers['x-forwarded-for'];
  const forwardedFor = typeof rawXff === 'string' ? rawXff : Array.isArray(rawXff) ? rawXff.join(',') : null;

  const ensureModerationStoreAvailable = (): boolean => {
    if (!moderationStore || moderationStore.isAvailable()) return true;
    alertsStore?.recordEventSafe({
      eventType: 'pub.infra.store_unavailable',
      outcome: 'unavailable',
      reasonCode: X402_MERCHANT_ERROR_CODES.MODERATION_STORE_UNAVAILABLE,
      resourceKind: 'store',
      resourceId: 'publisher-moderation',
      httpMethod: req.method || 'GET',
      routeGroup: 'x402.services',
      serverRequestId,
      correlationId: callerCorrelationId,
    });
    json(
      {
        ok: false,
        code: X402_MERCHANT_ERROR_CODES.MODERATION_STORE_UNAVAILABLE,
        error:
          moderationStore.getUnavailableError() ||
          `${X402_MERCHANT_ERROR_CODES.MODERATION_STORE_UNAVAILABLE}: Publisher moderation store is unavailable.`,
      },
      503,
    );
    return false;
  };

  // 1. Standard /.well-known/x402.json AND Apache-proxied /x402/directory.json discovery feeds
  if ((path === '/.well-known/x402.json' || path === '/x402/directory.json') && req.method === 'GET') {
    if (!ensureModerationStoreAvailable()) return true;
    const spot = await getLiveX402SpotPrices().catch(() => null);
    let manifest: Record<string, unknown>;
    try {
      manifest = x402Store.buildWellKnownX402Manifest(publicOrigin);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      json(
        {
          ok: false,
          code: msg.includes(X402_MERCHANT_ERROR_CODES.MODERATION_STORE_UNAVAILABLE)
            ? X402_MERCHANT_ERROR_CODES.MODERATION_STORE_UNAVAILABLE
            : 'MARKETPLACE_UNAVAILABLE',
          error: msg,
        },
        503,
      );
      return true;
    }
    if (spot && Array.isArray(manifest.services)) {
      manifest.services = (manifest.services as Array<Record<string, unknown>>).map((entry) => {
        const svc = x402Store.getService(String(entry.slug || ''));
        if (!svc) return entry;
        const priced = applySpotPricesToListing(svc, spot);
        const minUsd = Math.min(...priced.paymentRails.map((r) => r.amountUsdEstimate));
        return { ...entry, min_price_usd: minUsd, usd_price_source: spot.source };
      });
    }
    json(manifest, 200);
    return true;
  }

  // 1-spot. Live factual USD spot-price feed (cached 5 min, zero browser CORS issues)
  if (path === '/api/v1/marketplace/spot-prices' && req.method === 'GET') {
    const spot = await getLiveX402SpotPrices();
    json({ ok: true, ...spot }, 200);
    return true;
  }

  // 1-auth. Cryptographic Concordium Wallet Seller Session Sign-In (24h HMAC token)
  if (path === '/api/v1/marketplace/seller-auth/challenge' && req.method === 'POST') {
    const body = await readBody(req);
    const requestedNet = body.network === 'testnet' ? 'testnet' : 'mainnet';
    const parsed = parseConcordiumAddressOrDid(String(body.account || body.ownerDid || body.publisherDid || ''), requestedNet);
    if (!parsed) {
      json({ ok: false, error: 'Valid Concordium account address is required.' }, 400);
      return true;
    }
    const reqOrigin = typeof req.headers.origin === 'string' && req.headers.origin.trim() ? req.headers.origin.trim() : publicOrigin;
    try {
      const challenge = await createWalletChallenge(store, {
        account: parsed.address,
        origin: reqOrigin,
        lobbyId: 'seller-studio',
        network: parsed.explicitNetwork ? parsed.network : requestedNet,
      });
      json({ ok: true, ...challenge }, 200);
    } catch (err) {
      json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
    }
    return true;
  }

  if (path === '/api/v1/marketplace/seller-auth/verify' && req.method === 'POST') {
    if (!accountInfoSource) {
      json({ ok: false, error: 'Concordium on-chain account verifier unavailable on this server.' }, 503);
      return true;
    }
    const body = await readBody(req);
    const parsed = parseConcordiumAddressOrDid(String(body.account || body.ownerDid || ''));
    const challengeId = String(body.challengeId || body.challenge_id || '').trim();
    const sessionId = String(body.sessionId || body.session_id || '').trim();
    const reqOrigin = typeof req.headers.origin === 'string' && req.headers.origin.trim() ? req.headers.origin.trim() : publicOrigin;
    if (!parsed || !challengeId || !sessionId || !body.signature) {
      json({ ok: false, error: 'account, challengeId, sessionId, and signature are required.' }, 400);
      return true;
    }
    const verified = await verifyWalletChallenge(store, accountInfoSource, {
      challengeId,
      account: parsed.address,
      signature: body.signature,
      origin: reqOrigin,
      sessionId,
    });
    if (!verified) {
      json({ ok: false, code: 'SELLER_AUTH_INVALID', error: 'Concordium wallet signature verification failed or challenge expired.' }, 401);
      return true;
    }
    const canonicalDid = `did:ccd:${verified.network}:${parsed.address}`;
    json(
      {
        ok: true,
        token: verified.token,
        identityRef: verified.identityRef,
        canonicalDid,
        network: verified.network,
        isPlatformAdmin: isPlatformAdminDid(canonicalDid),
      },
      200,
    );
    return true;
  }

  // 1-passkey. Server-Verified WebAuthn Passkey Registration & Sign-In
  // Registration strictly requires a verified Concordium Wallet Bearer session so no third party
  // can bind a passkey to another DID. Login verifies real WebAuthn assertions and mints signed
  // Bearer session tokens (preserving isPlatformAdmin for the fixed mainnet admin DID).
  if (path === '/api/v1/marketplace/passkey/register/challenge' && req.method === 'POST') {
    if (!checkIpRateLimit(req, 'passkey-reg-ch', 20, 10 * 60 * 1000)) {
      json({ ok: false, error: 'Too many Passkey registration attempts. Please try again shortly.' }, 429);
      return true;
    }
    const auth = requireVerifiedSellerPrincipal(req);
    if (!auth.ok) {
      json({ ok: false, code: auth.code, error: auth.error }, auth.status);
      return true;
    }
    const reqOrigin = typeof req.headers.origin === 'string' && req.headers.origin.trim() ? req.headers.origin.trim() : publicOrigin;
    const ch = await createPasskeyRegisterChallenge(store, { principal: auth.principal, origin: reqOrigin });
    if (!ch.ok) {
      json({ ok: false, code: ch.code, error: ch.error }, ch.status);
      return true;
    }
    json(ch, 200);
    return true;
  }

  if (path === '/api/v1/marketplace/passkey/register/verify' && req.method === 'POST') {
    if (!checkIpRateLimit(req, 'passkey-reg-ver', 20, 10 * 60 * 1000)) {
      json({ ok: false, error: 'Too many Passkey verification attempts. Please try again shortly.' }, 429);
      return true;
    }
    const auth = requireVerifiedSellerPrincipal(req);
    if (!auth.ok) {
      json({ ok: false, code: auth.code, error: auth.error }, auth.status);
      return true;
    }
    const body = await readBody(req);
    const reqOrigin = typeof req.headers.origin === 'string' && req.headers.origin.trim() ? req.headers.origin.trim() : publicOrigin;
    const verified = await verifyPasskeyRegistration(store, {
      principal: auth.principal,
      origin: reqOrigin,
      challengeId: String(body.challengeId || body.challenge_id || ''),
      credentialId: String(body.credentialId || body.credential_id || ''),
      clientDataJSON: String(body.clientDataJSON || ''),
      publicKeySpki: String(body.publicKeySpki || body.public_key_spki || ''),
      authenticatorData: typeof body.authenticatorData === 'string' ? body.authenticatorData : undefined,
      label: typeof body.label === 'string' ? body.label : undefined,
    });
    if (!verified.ok) {
      json({ ok: false, code: verified.code, error: verified.error }, verified.status);
      return true;
    }
    json({ ok: true, credential: verified.credential }, 201);
    return true;
  }

  if (path === '/api/v1/marketplace/passkey/login/challenge' && req.method === 'POST') {
    if (!checkIpRateLimit(req, 'passkey-login-ch', 30, 10 * 60 * 1000)) {
      json({ ok: false, error: 'Too many Passkey sign-in attempts. Please try again shortly.' }, 429);
      return true;
    }
    const body = await readBody(req);
    const reqOrigin = typeof req.headers.origin === 'string' && req.headers.origin.trim() ? req.headers.origin.trim() : publicOrigin;
    const ch = await createPasskeyLoginChallenge(store, {
      origin: reqOrigin,
      account: typeof body.account === 'string' ? body.account : (typeof body.ownerDid === 'string' ? body.ownerDid : undefined),
      credentialId: typeof body.credentialId === 'string' ? body.credentialId : (typeof body.credential_id === 'string' ? body.credential_id : undefined),
      network: body.network,
      lobbyId: typeof body.lobbyId === 'string' ? body.lobbyId : (typeof body.lobby_id === 'string' ? body.lobby_id : undefined),
    });
    if (!ch.ok) {
      json({ ok: false, code: ch.code, error: ch.error }, ch.status);
      return true;
    }
    json(ch, 200);
    return true;
  }

  if (path === '/api/v1/marketplace/passkey/login/verify' && req.method === 'POST') {
    if (!checkIpRateLimit(req, 'passkey-login-ver', 30, 10 * 60 * 1000)) {
      json({ ok: false, error: 'Too many Passkey sign-in attempts. Please try again shortly.' }, 429);
      return true;
    }
    const body = await readBody(req);
    const reqOrigin = typeof req.headers.origin === 'string' && req.headers.origin.trim() ? req.headers.origin.trim() : publicOrigin;
    const verified = await verifyPasskeyLoginAssertion(store, {
      origin: reqOrigin,
      challengeId: String(body.challengeId || body.challenge_id || ''),
      credentialId: String(body.credentialId || body.credential_id || ''),
      clientDataJSON: String(body.clientDataJSON || ''),
      authenticatorData: String(body.authenticatorData || ''),
      signature: String(body.signature || ''),
      lobbyId: typeof body.lobbyId === 'string' ? body.lobbyId : (typeof body.lobby_id === 'string' ? body.lobby_id : undefined),
    });
    if (!verified.ok) {
      json({ ok: false, code: verified.code, error: verified.error }, verified.status);
      return true;
    }
    json(verified, 200);
    return true;
  }

  if (path === '/api/v1/marketplace/passkey/credentials' && req.method === 'GET') {
    const auth = requireVerifiedSellerPrincipal(req);
    if (!auth.ok) {
      json({ ok: false, code: auth.code, error: auth.error }, auth.status);
      return true;
    }
    const creds = (await store.listPasskeyCredentialsByOwner(auth.principal.canonicalDid)).map(({ public_key_spki: _k, ...safe }) => safe);
    json({ ok: true, ownerDid: auth.principal.canonicalDid, credentials: creds }, 200);
    return true;
  }

  // 1-admin. Authenticated session role inspection & platform admin audit log
  if (path === '/api/v1/marketplace/admin/me' && req.method === 'GET') {
    const auth = requireVerifiedSellerPrincipal(req);
    if (!auth.ok) {
      json({ ok: false, code: auth.code, error: auth.error }, auth.status);
      return true;
    }
    json(
      {
        ok: true,
        identityRef: auth.principal.canonicalDid,
        network: auth.principal.network,
        address: auth.principal.address,
        isPlatformAdmin: auth.principal.isPlatformAdmin,
      },
      200,
    );
    return true;
  }

  if (path === '/api/v1/marketplace/admin/audit' && req.method === 'GET') {
    const auth = requireVerifiedSellerPrincipal(req);
    if (!auth.ok) {
      json({ ok: false, code: auth.code, error: auth.error }, auth.status);
      return true;
    }
    if (!auth.principal.isPlatformAdmin) {
      json({ ok: false, code: 'PLATFORM_ADMIN_REQUIRED', error: 'Verified platform admin wallet session required.' }, 403);
      return true;
    }
    const slug = url.searchParams.get('slug') || undefined;
    const limit = Number(url.searchParams.get('limit') ?? 100);
    json({ ok: true, events: x402Store.listServiceAuditLog({ slug, limit }) }, 200);
    return true;
  }

  // 1a. Free reference template preview (zero payment, rate-limited per IP)
  const tplPreviewMatch = path.match(/^\/x402\/templates\/([a-z0-9-]+)\/preview$/);
  if (tplPreviewMatch && req.method === 'POST') {
    if (!checkIpRateLimit(req, 'x402-tpl-preview', 30, 10 * 60 * 1000)) {
      json({ ok: false, error: 'Rate limit exceeded for free template previews. Please wait a few minutes.' }, 429);
      return true;
    }
    const tpl = X402_SERVICE_TEMPLATES.find((t) => t.id === tplPreviewMatch[1]);
    if (!tpl) {
      json({ ok: false, error: `Unknown service template "${tplPreviewMatch[1]}".` }, 404);
      return true;
    }
    const body = await readBody(req);
    const input = (body.input && typeof body.input === 'object' ? body.input : body) as Record<string, unknown>;
    const previewListing = {
      slug: tpl.id,
      title: tpl.title,
      description: tpl.description,
      category: tpl.category,
      templateId: tpl.id,
      outputType: tpl.outputType,
      publisherDid: 'did:ccd:mainnet:preview-template',
      agentDid: `did:ccd:mainnet:agent:preview-${tpl.id}`,
      agentName: String(input.agentName || tpl.title),
      agentRoleId: tpl.defaultAgentRoleId,
      attachedSkills: tpl.defaultSkills,
      instructionPrompt: tpl.defaultInstructionPrompt,
      provider: tpl.defaultProvider,
      modelId: tpl.defaultModelId,
      executionMode: 'lobby-api' as const,
      mcpConnectors: [],
      paymentRails: [],
      settlementMode: 'x402-instant' as const,
      inputSchema: tpl.inputSchema,
      sampleInput: tpl.sampleInput,
      status: 'active' as const,
      verified: false,
      backendReady: false,
      invocationsCount: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const execResult = await executeX402Service({
      service: previewListing,
      input,
      resolvedKey: null,
      dryRun: true,
    });
    let artifactUrl: string | undefined;
    let outputSha256: string;
    if (execResult.base64Data) {
      const stored = x402Store.storeArtifact(`tpl-${tpl.id}`, execResult.contentType, execResult.base64Data);
      artifactUrl = `${publicOrigin}/x402/artifacts/${stored.id}`;
      outputSha256 = stored.sha256;
    } else {
      outputSha256 = createHash('sha256').update(execResult.text || '').digest('hex');
    }
    json({
      ok: true,
      previewOnly: true,
      templateId: tpl.id,
      output: {
        contentType: execResult.contentType,
        text: execResult.contentType.startsWith('image/') ? undefined : execResult.text,
        artifactUrl,
        sha256: outputSha256,
        modelUsed: execResult.modelUsed,
      },
    });
    return true;
  }

  // 1b. Public Agent ID Avatar upload (PNG / JPEG / WebP / SVG, <= 512 KB, SHA-256 content-addressed, rate-limited & SVG-sanitized)
  if (path === '/api/v1/agent-lobby/agent-avatars' && req.method === 'POST') {
    if (!checkIpRateLimit(req, 'agent-avatar-upload', 15, 10 * 60 * 1000)) {
      json({ ok: false, error: 'Upload rate limit reached (max 15 avatars per 10 minutes). Please try again shortly.' }, 429);
      return true;
    }
    const body = await readBody(req);
    const dataUrl = typeof body.dataUrl === 'string' ? body.dataUrl.trim() : '';
    const match = dataUrl.match(/^data:(image\/(?:png|jpeg|webp|svg\+xml));base64,([A-Za-z0-9+/=\s]+)$/);
    if (!match) {
      json({ ok: false, error: 'Avatar must be a base64 data URL of type image/png, image/jpeg, image/webp, or image/svg+xml.' }, 400);
      return true;
    }
    const contentType = match[1];
    const base64Data = match[2].replace(/\s+/g, '');
    const rawBytes = Buffer.from(base64Data, 'base64');
    if (rawBytes.byteLength === 0 || rawBytes.byteLength > 512 * 1024) {
      json({ ok: false, error: 'Avatar image must be between 1 byte and 512 KB.' }, 413);
      return true;
    }
    if (contentType === 'image/svg+xml') {
      const svgText = rawBytes.toString('utf8');
      if (DANGEROUS_SVG_RE.test(svgText)) {
        json({ ok: false, error: 'SVG avatar rejected: active scripts, event handlers, or embedded HTML/frames are not permitted.' }, 400);
        return true;
      }
    }
    const stored = x402Store.storeArtifact('agent-id-avatar', contentType, base64Data);
    json(
      {
        ok: true,
        url: `${publicOrigin}/x402/artifacts/${stored.id}`,
        sha256: stored.sha256,
        contentType: stored.contentType,
        bytes: rawBytes.byteLength,
      },
      201,
    );
    return true;
  }

  // 2. Artifact download (/x402/artifacts/:id) — HEADER-ONLY Bearer auth for private paid deliverables!
  // Query-string `?token=` is strictly rejected so secrets never leak to access logs, Referer headers, or browser history.
  const artMatch = path.match(/^\/x402\/artifacts\/([a-zA-Z0-9._-]+)$/);
  if (artMatch && req.method === 'GET') {
    const artifact = x402Store.getArtifact(artMatch[1], { freshFromDisk: true });
    if (!artifact) {
      json({ error: 'Artifact not found or expired' }, 404);
      return true;
    }
    if (artifact.isPrivate) {
      if (url.searchParams.has('token')) {
        json(
          {
            ok: false,
            code: 'ARTIFACT_QUERY_TOKEN_FORBIDDEN',
            error: 'Private artifact tokens are forbidden in URL query strings. Send Authorization: Bearer <token>.',
          },
          403,
        );
        return true;
      }
      const callerRole = String(req.headers['x-agent-os-caller-role'] || '').trim().toLowerCase();
      if (callerRole === 'sponsor') {
        json({ ok: false, code: 'BUYER_ONLY_ARTIFACT', error: 'Artifact not found' }, 404);
        return true;
      }
      const bToken = extractBearerToken(req);
      if (!x402Store.verifyArtifactAccessToken(artifact, bToken)) {
        json({ ok: false, code: 'ARTIFACT_AUTH_REQUIRED', error: 'Valid Authorization: Bearer <token> required to retrieve this paid deliverable.' }, 403);
        return true;
      }
      if (!artifact.base64Data) {
        json(
          {
            ok: false,
            code: 'DELIVERY_DELAYED_HOLD',
            paymentStatus: 'finalized',
            deliveryStatus: 'delayed_hold',
            recoveryStatus: 'delayed_hold',
            supportReference: `HOLD-${artifact.id.slice(0, 10).toUpperCase()}`,
            error: 'Payment confirmed, deliverable bytes are delayed. Do not pay again — check back shortly.',
          },
          202,
        );
        return true;
      }
      const actualSha = createHash('sha256').update(Buffer.from(artifact.base64Data, 'base64')).digest('hex');
      if (actualSha !== artifact.sha256 || (artifact.expectedSha256 && artifact.expectedSha256 !== actualSha)) {
        json(
          {
            ok: false,
            reconciliationRequired: true,
            artifactIntegrityFailure: true,
            code: 'ARTIFACT_INTEGRITY_MISMATCH',
            error: 'Stored private artifact bytes do not match the expected SHA-256 digest; operator reconciliation required.',
          },
          503,
        );
        return true;
      }
    }
    const buf = Buffer.from(artifact.base64Data, 'base64');
    res.writeHead(200, {
      'content-type': artifact.contentType,
      'content-length': String(buf.byteLength),
      'access-control-allow-origin': '*',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox; style-src 'unsafe-inline'",
      'cache-control': artifact.isPrivate ? 'private, no-store' : 'public, max-age=86400',
      'x-agent-os-artifact-sha256': artifact.sha256,
    });
    res.end(buf);
    return true;
  }

  // 2a. Explicit opt-in to publish a separate public copy of a private paid avatar for a public Agent Card
  const pubArtMatch = path.match(/^\/api\/v1\/marketplace\/artifacts\/([a-zA-Z0-9._-]+)\/publish-public$/);
  if (pubArtMatch && req.method === 'POST') {
    const body = await readBody(req);
    const bearer = extractBearerToken(req);
    const ownerSession = bearer ? validateSessionToken(bearer, 'seller-studio') : null;
    if (isProduction() && !ownerSession) {
      json(
        {
          ok: false,
          code: 'OWNER_PUBLISH_CONSENT_REQUIRED',
          error: 'Publishing a public copy of a private deliverable requires a verified Concordium owner session in addition to artifact access.',
        },
        401,
      );
      return true;
    }
    const existingArt = x402Store.getArtifact(pubArtMatch[1]);
    if (
      existingArt?.buyerRef &&
      ownerSession &&
      existingArt.buyerRef.toLowerCase() !== ownerSession.identityRef.toLowerCase() &&
      !ownerSession.identityRef.toLowerCase().endsWith(`:${existingArt.buyerRef.toLowerCase()}`)
    ) {
      json(
        {
          ok: false,
          code: 'ARTIFACT_OWNER_MISMATCH',
          error: 'Only the verified buyer/owner of this private deliverable may publish a public copy.',
        },
        403,
      );
      return true;
    }
    const token = String(body.accessToken || body.token || (!ownerSession ? bearer : '') || '').trim();
    if (!token) {
      json({ ok: false, code: 'ARTIFACT_AUTH_REQUIRED', error: 'Private artifact access token is required to publish a public copy.' }, 403);
      return true;
    }
    const pubCopy = x402Store.publishPublicCopy(pubArtMatch[1], token);
    if (!pubCopy) {
      json({ ok: false, code: 'ARTIFACT_AUTH_REQUIRED', error: 'Artifact not found or private access token is invalid/expired.' }, 403);
      return true;
    }
    const publicUrl = `${publicOrigin}/x402/artifacts/${pubCopy.id}`;
    json(
      {
        ok: true,
        publicArtifactId: pubCopy.id,
        publicUrl,
        publicArtifactUrl: publicUrl,
        sha256: pubCopy.sha256,
      },
      201,
    );
    return true;
  }

  // 2b. Seller Studio Lobby Discovery, Creation & Encrypted Provider Key Binding
  // SECURITY: Every private seller lobby read/write requires a verified network-bound wallet session.
  if (path === '/api/v1/marketplace/seller-lobbies' && req.method === 'GET') {
    const auth = requireVerifiedSellerPrincipal(req);
    if (!auth.ok) {
      json({ ok: false, code: auth.code, error: auth.error }, auth.status);
      return true;
    }
    const ownerRaw = url.searchParams.get('owner') || url.searchParams.get('publisherDid') || '';
    const adminScopeAll = url.searchParams.get('scope') === 'all' && auth.principal.isPlatformAdmin;
    if (!adminScopeAll && ownerRaw && !doesClaimedDidMatchPrincipal(ownerRaw, auth.principal)) {
      json({ ok: false, code: 'SELLER_AUTH_MISMATCH', error: 'Signed Seller wallet session does not match the requested owner identity or network.' }, 403);
      return true;
    }
    const equivalents = buildNetworkBoundPrincipalEquivalents(auth.principal);
    const allLobbies = await store.listLobbies();
    const accessible: Array<Awaited<ReturnType<typeof summarizeSellerLobby>>> = [];
    for (const lobby of allLobbies) {
      if (lobby.status === 'closed') continue;
      const access = await canSellerAccessLobby(store, lobby, equivalents, false, auth.principal.isPlatformAdmin);
      if (access.allowed) {
        accessible.push(await summarizeSellerLobby(store, lobby, access.role));
      } else if (adminScopeAll) {
        accessible.push(await summarizeSellerLobby(store, lobby, 'platform_admin'));
      }
    }
    accessible.sort((a, b) => {
      if (a.status === 'quarantined' && b.status !== 'quarantined') return 1;
      if (b.status === 'quarantined' && a.status !== 'quarantined') return -1;
      if (a.configuredProviders.length > 0 && b.configuredProviders.length === 0) return -1;
      if (b.configuredProviders.length > 0 && a.configuredProviders.length === 0) return 1;
      return String(b.createdAt).localeCompare(String(a.createdAt));
    });
    json(
      {
        ok: true,
        owner: auth.principal.canonicalDid,
        isPlatformAdmin: auth.principal.isPlatformAdmin,
        scope: adminScopeAll ? 'all' : 'owner',
        count: accessible.length,
        lobbies: accessible,
      },
      200,
    );
    return true;
  }

  if (path === '/api/v1/marketplace/seller-lobbies' && req.method === 'POST') {
    const auth = requireVerifiedSellerPrincipal(req);
    if (!auth.ok) {
      json({ ok: false, code: auth.code, error: auth.error }, auth.status);
      return true;
    }
    const body = await readBody(req);
    const claimedOwner = String(body.ownerDid || body.publisherDid || body.owner || '').trim();
    if (claimedOwner && !doesClaimedDidMatchPrincipal(claimedOwner, auth.principal)) {
      json({ ok: false, code: 'SELLER_AUTH_MISMATCH', error: 'Signed Seller wallet session does not match the requested owner DID or network.' }, 403);
      return true;
    }
    const name = String(body.name || '').trim();
    if (name.length < 2 || name.length > 80) {
      json({ ok: false, error: 'Lobby name must be between 2 and 80 characters.' }, 400);
      return true;
    }
    const now = new Date().toISOString();
    const lobbyId = randomUUID();
    const lobby: LobbySession = {
      lobby_id: lobbyId,
      org_id: 'seller-studio',
      name,
      status: 'active',
      visibility: body.visibility === 'public' ? 'public' : 'private',
      join_policy: body.visibility === 'public' ? 'none' : 'allowlisted',
      connected_agent_ids: [],
      message_seq: 0,
      created_at: now,
      updated_at: now,
      created_by: auth.principal.canonicalDid,
    };
    await store.createLobby(lobby, false);
    await store.addMember({
      id: `mem_${randomUUID()}`,
      lobby_id: lobbyId,
      identity_ref: auth.principal.canonicalDid,
      role: 'owner',
      status: 'active',
    });

    const provider = typeof body.provider === 'string' ? body.provider.trim().toLowerCase() : '';
    const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
    const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined;
    if (provider && apiKey) {
      try {
        await setProviderKey(store, {
          lobbyId,
          provider,
          apiKey,
          model,
          identityRef: auth.principal.canonicalDid,
        });
      } catch (err) {
        json({ ok: false, error: `Lobby created, but AI key failed validation: ${err instanceof Error ? err.message : String(err)}` }, 400);
        return true;
      }
    }

    const summary = await summarizeSellerLobby(store, lobby, 'owner');
    json({ ok: true, lobby: summary }, 201);
    return true;
  }

  // 2c. Live model-list fetcher using the seller's encrypted Lobby API key (key NEVER leaves the server!)
  const sellerModelsMatch = path.match(/^\/api\/v1\/marketplace\/seller-lobbies\/([^/]+)\/models$/);
  if (sellerModelsMatch && req.method === 'GET') {
    const auth = requireVerifiedSellerPrincipal(req);
    if (!auth.ok) {
      json({ ok: false, code: auth.code, error: auth.error }, auth.status);
      return true;
    }
    const lobbyId = decodeURIComponent(sellerModelsMatch[1]);
    const ownerRaw = url.searchParams.get('owner') || url.searchParams.get('publisherDid') || '';
    const provider = String(url.searchParams.get('provider') || 'openai').trim().toLowerCase();
    if (ownerRaw && !doesClaimedDidMatchPrincipal(ownerRaw, auth.principal)) {
      json({ ok: false, code: 'SELLER_AUTH_MISMATCH', error: 'Signed Seller wallet session does not match the requested owner identity or network.' }, 403);
      return true;
    }
    const lobby = await store.getLobby(lobbyId);
    if (!lobby) {
      json({ ok: false, error: `Lobby "${lobbyId}" not found.` }, 404);
      return true;
    }
    const access = await canSellerAccessLobby(store, lobby, buildNetworkBoundPrincipalEquivalents(auth.principal), false);
    if (!access.allowed) {
      json({ ok: false, error: 'Only Lobby owners/members can query live models for this Lobby.' }, 403);
      return true;
    }
    const resolved = await resolveProviderKey(store, lobbyId, provider, null).catch(() => null);
    if (!resolved?.apiKey) {
      json({ ok: true, provider, keyConfigured: false, liveFetched: false, models: [] }, 200);
      return true;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      let ids: string[] = [];
      if (provider.includes('openai')) {
        const base = (resolved.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
        const r = await fetch(`${base}/models`, {
          headers: { authorization: `Bearer ${resolved.apiKey}` },
          signal: controller.signal,
        });
        if (r.ok) {
          const data = (await r.json()) as { data?: Array<{ id?: string }> };
          ids = (data.data ?? [])
            .map((m) => String(m.id || ''))
            .filter((id) => /^(gpt-|dall-e-|o1|o3|o4|chatgpt-)/i.test(id) && !/realtime|audio|transcribe|tts|whisper|embed|moderation|instruct/i.test(id));
        }
      } else if (provider.includes('gemini')) {
        const base = (resolved.baseUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
        const r = await fetch(`${base}/models`, {
          headers: { 'x-goog-api-key': resolved.apiKey },
          signal: controller.signal,
        });
        if (r.ok) {
          const data = (await r.json()) as { models?: Array<{ name?: string }> };
          ids = (data.models ?? [])
            .map((m) => String(m.name || '').replace(/^models\//, ''))
            .filter((id) => /^(gemini-|imagen-)/i.test(id) && !/embedding|aqa/i.test(id));
        }
      } else if (provider.includes('anthropic')) {
        const base = (resolved.baseUrl || 'https://api.anthropic.com/v1').replace(/\/+$/, '');
        const r = await fetch(`${base}/models`, {
          headers: { 'x-api-key': resolved.apiKey, 'anthropic-version': '2023-06-01' },
          signal: controller.signal,
        });
        if (r.ok) {
          const data = (await r.json()) as { data?: Array<{ id?: string }> };
          ids = (data.data ?? []).map((m) => String(m.id || '')).filter((id) => /^claude-/i.test(id));
        }
      } else if (provider.includes('ollama')) {
        const base = (resolved.baseUrl || 'http://127.0.0.1:11434').replace(/\/+$/, '');
        const r = await fetch(`${base}/api/tags`, { signal: controller.signal });
        if (r.ok) {
          const data = (await r.json()) as { models?: Array<{ name?: string }> };
          ids = (data.models ?? []).map((m) => String(m.name || '')).filter(Boolean);
        }
      }
      const classifyModel = (id: string) => {
        const lower = id.toLowerCase();
        const isImageGen = /dall-e|gpt-image|imagen|flash-image|-image-|image-preview/i.test(lower);
        const isThinking = /^(o1|o3|o4|gpt-5|deepseek-r1|qwq)/i.test(lower) ||
          /thinking|reasoner|claude-(opus|sonnet)-4|claude-3-7-sonnet|gemini-2\.5-(pro|flash)(?!.*image)|gemini-3/i.test(lower);
        const capabilities: string[] = [];
        if (isImageGen) capabilities.push('image-gen');
        if (isThinking) capabilities.push('thinking');
        if (!isImageGen) capabilities.push('text');
        const tag = isImageGen && isThinking
          ? '[Image Gen · Thinking]'
          : isImageGen
            ? '[Image Gen]'
            : isThinking
              ? '[Thinking]'
              : '[Chat]';
        return {
          id,
          label: `${id} ${tag}`,
          kind: isImageGen ? 'image' : isThinking ? 'thinking' : 'text',
          imageGen: isImageGen,
          thinking: isThinking,
          capabilities,
        };
      };
      const classified = [...new Set(ids)]
        .map(classifyModel)
        .sort((a, b) => {
          const rank = (k: string) => (k === 'image' ? 0 : k === 'thinking' ? 1 : 2);
          if (rank(a.kind) !== rank(b.kind)) return rank(a.kind) - rank(b.kind);
          return a.id.localeCompare(b.id);
        });
      json(
        {
          ok: true,
          provider,
          keyConfigured: true,
          liveFetched: classified.length > 0,
          counts: {
            total: classified.length,
            imageGen: classified.filter((m) => m.imageGen).length,
            thinking: classified.filter((m) => m.thinking).length,
          },
          models: classified,
        },
        200,
      );
    } catch {
      json({ ok: true, provider, keyConfigured: true, liveFetched: false, models: [] }, 200);
    } finally {
      clearTimeout(timer);
    }
    return true;
  }

  const sellerKeyMatch = path.match(/^\/api\/v1\/marketplace\/seller-lobbies\/([^/]+)\/provider-key$/);
  if (sellerKeyMatch && req.method === 'POST') {
    const auth = requireVerifiedSellerPrincipal(req);
    if (!auth.ok) {
      if (auth.status === 401) {
        alertsStore?.recordEventSafe({
          eventType: 'pub.auth.unauthenticated_denied',
          outcome: 'denied',
          reasonCode: auth.code,
          resourceKind: 'lobby',
          resourceId: decodeURIComponent(sellerKeyMatch[1] || ''),
          httpMethod: 'POST',
          routeGroup: 'x402.lobby.provider_key',
          serverRequestId,
          correlationId: callerCorrelationId,
          sourceIp,
          forwardedFor,
        });
      }
      json({ ok: false, code: auth.code, error: auth.error }, auth.status);
      return true;
    }
    const lobbyId = decodeURIComponent(sellerKeyMatch[1]);
    const body = await readBody(req);
    const claimedOwner = String(body.ownerDid || body.publisherDid || body.owner || '').trim();
    if (claimedOwner && !doesClaimedDidMatchPrincipal(claimedOwner, auth.principal)) {
      moderationStore?.recordDeniedAttempt({
        operation: 'x402.lobby.provider_key',
        reasonCode: 'SELLER_AUTH_MISMATCH',
        actorDid: auth.principal.canonicalDid,
        targetDid: claimedOwner,
        claimedDid: claimedOwner,
        resourceId: lobbyId,
        correlationId: callerCorrelationId,
      });
      alertsStore?.recordEventSafe({
        eventType: 'pub.authz.foreign_publisher_claim',
        outcome: 'denied',
        reasonCode: 'SELLER_AUTH_MISMATCH',
        verifiedActorDid: auth.principal.canonicalDid,
        claimedPublisherDid: claimedOwner,
        targetPublisherDid: claimedOwner,
        resourceKind: 'lobby',
        resourceId: lobbyId,
        httpMethod: 'POST',
        routeGroup: 'x402.lobby.provider_key',
        serverRequestId,
        correlationId: callerCorrelationId,
        sourceIp,
        forwardedFor,
      });
      json({ ok: false, code: 'SELLER_AUTH_MISMATCH', error: 'Signed Seller wallet session does not match the requested owner DID or network.' }, 403);
      return true;
    }
    if (moderationStore) {
      const mod = moderationStore.checkPublisher(auth.principal.canonicalDid);
      if (mod.unavailable) {
        alertsStore?.recordEventSafe({
          eventType: 'pub.infra.store_unavailable',
          outcome: 'unavailable',
          reasonCode: X402_MERCHANT_ERROR_CODES.MODERATION_STORE_UNAVAILABLE,
          resourceKind: 'store',
          resourceId: 'publisher-moderation',
          httpMethod: 'POST',
          routeGroup: 'x402.lobby.provider_key',
          serverRequestId,
          correlationId: callerCorrelationId,
        });
        json(
          {
            ok: false,
            code: X402_MERCHANT_ERROR_CODES.MODERATION_STORE_UNAVAILABLE,
            error: mod.error || `${X402_MERCHANT_ERROR_CODES.MODERATION_STORE_UNAVAILABLE}: Publisher moderation store is unavailable.`,
          },
          503,
        );
        return true;
      }
      if (mod.suspended) {
        moderationStore.recordDeniedAttempt({
          operation: 'x402.lobby.provider_key',
          reasonCode: X402_MERCHANT_ERROR_CODES.PUBLISHER_SUSPENDED,
          actorDid: auth.principal.canonicalDid,
          targetDid: auth.principal.canonicalDid,
          resourceId: lobbyId,
          correlationId: callerCorrelationId,
        });
        alertsStore?.recordEventSafe({
          eventType: 'pub.authz.suspended_write_attempt',
          outcome: 'denied',
          reasonCode: X402_MERCHANT_ERROR_CODES.PUBLISHER_SUSPENDED,
          verifiedActorDid: auth.principal.canonicalDid,
          targetPublisherDid: auth.principal.canonicalDid,
          resourceKind: 'lobby',
          resourceId: lobbyId,
          httpMethod: 'POST',
          routeGroup: 'x402.lobby.provider_key',
          serverRequestId,
          correlationId: callerCorrelationId,
          sourceIp,
          forwardedFor,
        });
        json(
          {
            ok: false,
            code: X402_MERCHANT_ERROR_CODES.PUBLISHER_SUSPENDED,
            appealRef: mod.appealRef,
            error: 'PUBLISHER_SUSPENDED: Your publisher account is currently suspended from binding AI provider keys for paid services.',
          },
          403,
        );
        return true;
      }
    }
    const lobby = await store.getLobby(lobbyId);
    if (!lobby) {
      json({ ok: false, error: `Lobby "${lobbyId}" not found.` }, 404);
      return true;
    }
    if (lobby.status === 'quarantined' || lobby.status === 'closed') {
      json({ ok: false, code: 'LOBBY_QUARANTINED', error: `Lobby "${lobbyId}" is ${lobby.status} and cannot accept AI provider keys.` }, 410);
      return true;
    }
    const access = await canSellerAccessLobby(store, lobby, buildNetworkBoundPrincipalEquivalents(auth.principal), true);
    if (!access.allowed) {
      moderationStore?.recordDeniedAttempt({
        operation: 'x402.lobby.provider_key',
        reasonCode: 'LOBBY_BINDING_FORBIDDEN',
        actorDid: auth.principal.canonicalDid,
        targetDid: lobby.created_by,
        resourceId: lobbyId,
        correlationId: callerCorrelationId,
      });
      alertsStore?.recordEventSafe({
        eventType: 'pub.authz.lobby_binding_denied',
        outcome: 'denied',
        reasonCode: 'LOBBY_BINDING_FORBIDDEN',
        verifiedActorDid: auth.principal.canonicalDid,
        targetPublisherDid: lobby.created_by,
        resourceKind: 'lobby',
        resourceId: lobbyId,
        httpMethod: 'POST',
        routeGroup: 'x402.lobby.provider_key',
        serverRequestId,
        correlationId: callerCorrelationId,
        sourceIp,
        forwardedFor,
      });
      json({ ok: false, error: 'Only the Lobby owner or admin can bind an AI provider key to this Lobby.' }, 403);
      return true;
    }
    const provider = String(body.provider || '').trim().toLowerCase();
    const apiKey = String(body.apiKey || '').trim();
    const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined;
    try {
      const keyView = await setProviderKey(store, {
        lobbyId,
        provider,
        apiKey,
        model,
        identityRef: auth.principal.canonicalDid,
      });
      const promotedServices = x402Store.markLobbyProviderReady(lobbyId, auth.principal.canonicalDid, provider, {
        requestId: getAuditRequestId(req),
      });
      const summary = await summarizeSellerLobby(store, lobby, access.role);
      json(
        {
          ok: true,
          lobby: summary,
          keyView: {
            provider: keyView.provider,
            keyHint: keyView.key_hint,
            model: keyView.model,
            scope: keyView.scope,
          },
          promotedServices,
        },
        200,
      );
    } catch (err) {
      json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
    }
    return true;
  }

  // 2d. Seller & Fixed Platform Admin Lobby Moderation (PATCH quarantine/restore · DELETE permanent removal)
  const sellerLobbyItemMatch = path.match(/^\/api\/v1\/marketplace\/seller-lobbies\/([^/]+)$/);
  if (sellerLobbyItemMatch && req.method === 'PATCH') {
    const auth = requireVerifiedSellerPrincipal(req);
    if (!auth.ok) {
      json({ ok: false, code: auth.code, error: auth.error }, auth.status);
      return true;
    }
    const lobbyId = decodeURIComponent(sellerLobbyItemMatch[1]);
    const lobby = await store.getLobby(lobbyId);
    if (!lobby) {
      json({ ok: false, code: 'LOBBY_NOT_FOUND', error: `Lobby "${lobbyId}" not found.` }, 404);
      return true;
    }
    const body = await readBody(req);
    const rawStatus = String(body.status || '').trim();
    if (rawStatus !== 'active' && rawStatus !== 'paused' && rawStatus !== 'quarantined') {
      json({ ok: false, error: 'status must be "active", "paused", or "quarantined".' }, 400);
      return true;
    }
    const isAdmin = auth.principal.isPlatformAdmin;
    if ((rawStatus === 'quarantined' || lobby.status === 'quarantined') && !isAdmin) {
      json(
        {
          ok: false,
          code: 'PLATFORM_ADMIN_REQUIRED',
          error: 'Only the fixed mainnet Platform Admin wallet may quarantine or lift quarantine on a Lobby.',
        },
        403,
      );
      return true;
    }
    const equivalents = buildNetworkBoundPrincipalEquivalents(auth.principal);
    const access = await canSellerAccessLobby(store, lobby, equivalents, true, isAdmin);
    if (!isAdmin && !access.allowed) {
      json({ ok: false, code: 'LOBBY_FORBIDDEN', error: 'Only the Lobby owner or fixed Platform Admin may update this Lobby.' }, 403);
      return true;
    }
    const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 300) : undefined;
    const now = new Date().toISOString();
    const patch: Partial<LobbySession> =
      rawStatus === 'quarantined'
        ? {
            status: 'quarantined',
            quarantined_at: now,
            quarantined_by: auth.principal.canonicalDid,
            quarantine_reason: reason || 'Quarantined by platform admin',
          }
        : {
            status: rawStatus,
            quarantined_at: undefined,
            quarantined_by: undefined,
            quarantine_reason: undefined,
          };
    const updated = await store.updateLobby(lobbyId, patch);
    if (!updated) {
      json({ ok: false, code: 'LOBBY_NOT_FOUND', error: `Lobby "${lobbyId}" not found.` }, 404);
      return true;
    }
    const summary = await summarizeSellerLobby(store, updated, access.allowed ? access.role : 'platform_admin');
    json(
      {
        ok: true,
        lobby: summary,
        actedAsAdmin: isAdmin && (!access.allowed || rawStatus === 'quarantined' || lobby.status === 'quarantined'),
      },
      200,
    );
    return true;
  }

  if (sellerLobbyItemMatch && req.method === 'DELETE') {
    const auth = requireVerifiedSellerPrincipal(req);
    if (!auth.ok) {
      json({ ok: false, code: auth.code, error: auth.error }, auth.status);
      return true;
    }
    const lobbyId = decodeURIComponent(sellerLobbyItemMatch[1]);
    const lobby = await store.getLobby(lobbyId);
    if (!lobby) {
      json({ ok: false, code: 'LOBBY_NOT_FOUND', error: `Lobby "${lobbyId}" not found.` }, 404);
      return true;
    }
    const isAdmin = auth.principal.isPlatformAdmin;
    if (lobby.status === 'quarantined' && !isAdmin) {
      json(
        {
          ok: false,
          code: 'PLATFORM_ADMIN_REQUIRED',
          error: 'Only the fixed mainnet Platform Admin wallet may delete a quarantined Lobby.',
        },
        403,
      );
      return true;
    }
    const equivalents = buildNetworkBoundPrincipalEquivalents(auth.principal);
    const access = await canSellerAccessLobby(store, lobby, equivalents, true, isAdmin);
    if (!isAdmin && !access.allowed) {
      json({ ok: false, code: 'LOBBY_FORBIDDEN', error: 'Only the Lobby owner or fixed Platform Admin may delete this Lobby.' }, 403);
      return true;
    }
    const deleted = await store.deleteLobby(lobbyId);
    if (!deleted) {
      json({ ok: false, code: 'LOBBY_NOT_FOUND', error: `Lobby "${lobbyId}" not found.` }, 404);
      return true;
    }
    json(
      {
        ok: true,
        deleted: lobbyId,
        actedAsAdmin: isAdmin && (!access.allowed || lobby.status === 'quarantined'),
      },
      200,
    );
    return true;
  }

  // 3a. Seller Order & Revenue Statistics (/api/v1/marketplace/services/stats)
  if (path === '/api/v1/marketplace/services/stats' && req.method === 'GET') {
    const auth = requireVerifiedSellerPrincipal(req);
    if (!auth.ok) {
      json({ ok: false, code: auth.code, error: auth.error }, auth.status);
      return true;
    }
    const ownerRaw = url.searchParams.get('publisherDid') || url.searchParams.get('owner') || '';
    const adminScopeAll = url.searchParams.get('scope') === 'all' && auth.principal.isPlatformAdmin;
    if (!adminScopeAll && ownerRaw && !doesClaimedDidMatchPrincipal(ownerRaw, auth.principal)) {
      json({ ok: false, code: 'SELLER_AUTH_MISMATCH', error: 'Signed Seller wallet session does not match the requested publisherDid or network.' }, 403);
      return true;
    }
    const spot = await getLiveX402SpotPrices().catch(() => null);
    const allListings = x402Store.listServices({ activeOnly: false, limit: 100 });
    const mine = (
      adminScopeAll
        ? allListings
        : allListings.filter((s) => s.publisherDid === auth.principal.canonicalDid)
    ).map((s) => (spot ? applySpotPricesToListing(s, spot) : s));

    const revenueByAsset: Record<string, number> = {};
    let totalPaidOrders = 0;
    let totalRevenueUsd = 0;

    const perService = mine.map((s) => {
      // Read ALL durable receipts (never cap stats to last 50!)
      const receipts = x402Store.listReceipts(s.slug, 100_000).filter((r) => !r.dryRun);
      let svcRevenueUsd = 0;
      const svcByAsset: Record<string, number> = {};
      for (const r of receipts) {
        const asset = String(r.asset || '').toUpperCase();
        const amt = Number(r.amountDisplay) || 0;
        if (asset && amt > 0) {
          svcByAsset[asset] = Number(((svcByAsset[asset] || 0) + amt).toFixed(6));
          revenueByAsset[asset] = Number(((revenueByAsset[asset] || 0) + amt).toFixed(6));
          const unit = spot?.pricesUsd?.[asset];
          if (Number.isFinite(unit) && Number(unit) > 0) {
            svcRevenueUsd += amt * Number(unit);
          } else if (asset === 'USDC' || asset === 'USDT') {
            svcRevenueUsd += amt;
          }
        }
      }
      totalPaidOrders += receipts.length;
      totalRevenueUsd += svcRevenueUsd;
      return {
        slug: s.slug,
        title: s.title,
        status: s.status,
        revision: s.revision ?? 1,
        publisherDid: s.publisherDid,
        backendReady: s.backendReady,
        provider: s.provider,
        modelId: s.modelId,
        lobbyId: s.lobbyId,
        paidOrdersCount: receipts.length,
        invocationsCount: s.invocationsCount,
        revenueUsdEstimate: Number(svcRevenueUsd.toFixed(4)),
        revenueByAsset: svcByAsset,
        lastOrderAt: receipts[0]?.deliveredAt || null,
        recentReceipts: receipts.slice(0, 10),
        service: s,
      };
    });

    const mySlugs = new Set(mine.map((s) => s.slug));
    const pendingOrRecoveryOrders = x402Store.countPendingDeliveries(mySlugs);
    const selfModeration = moderationStore ? moderationStore.checkPublisher(auth.principal.canonicalDid) : null;

    json(
      {
        ok: true,
        publisherDid: auth.principal.canonicalDid,
        isPlatformAdmin: auth.principal.isPlatformAdmin,
        ...(selfModeration && !selfModeration.unavailable && selfModeration.suspended
          ? {
              publisherModeration: {
                status: 'suspended',
                appealRef: selfModeration.appealRef,
                effectiveAt: selfModeration.effectiveAt,
                nextReviewAt: selfModeration.nextReviewAt,
              },
            }
          : {}),
        scope: adminScopeAll ? 'all' : 'owner',
        spotSource: spot?.source || 'stablecoin-par-only',
        summary: {
          totalServices: mine.length,
          liveServices: mine.filter((s) => s.status === 'active' && s.backendReady).length,
          pausedServices: mine.filter((s) => s.status === 'paused').length,
          quarantinedServices: mine.filter((s) => s.status === 'quarantined').length,
          totalPaidOrders,
          directOnChainOrders: totalPaidOrders,
          // Hosted allowance pilot is disabled by default — report null instead of fake 0!
          hostedAllowancePayables: null,
          pendingOrRecoveryOrders,
          totalRevenueUsd: Number(totalRevenueUsd.toFixed(4)),
          revenueByAsset,
        },
        services: perService,
      },
      200,
    );
    return true;
  }

  // 3. Catalog list & publish (/api/v1/marketplace/services)
  if (path === '/api/v1/marketplace/services' && req.method === 'GET') {
    if (!ensureModerationStoreAvailable()) return true;
    const maxPriceRaw = url.searchParams.get('maxPriceUsd');
    const maxPriceUsd = maxPriceRaw !== null && maxPriceRaw !== '' ? Number(maxPriceRaw) : undefined;
    const chainsParam = url.searchParams.get('chains');
    const wantQuarantined = url.searchParams.get('includeQuarantined') === '1';
    const maybeAdminAuth = wantQuarantined ? requireVerifiedSellerPrincipal(req) : null;
    const allowQuarantined = Boolean(wantQuarantined && maybeAdminAuth?.ok && maybeAdminAuth.principal.isPlatformAdmin);
    let services;
    let allActive;
    let total = 0;
    const page = Math.max(1, Math.trunc(Number(url.searchParams.get('page')) || 1));
    try {
      const includePaused = url.searchParams.get('includePaused') === '1';
      const limitParam = Math.max(1, Math.min(100, Math.trunc(Number(url.searchParams.get('pageSize') ?? url.searchParams.get('limit') ?? 50) || 50)));
      const rawServices = x402Store
        .matchingServices({
          query: url.searchParams.get('q') ?? url.searchParams.get('query') ?? undefined,
          category: url.searchParams.get('category') ?? undefined,
          chain: url.searchParams.get('chain') ?? undefined,
          chains: chainsParam ? chainsParam.split(',').map((c) => c.trim()).filter(Boolean) : undefined,
          maxPriceUsd: Number.isFinite(maxPriceUsd) ? maxPriceUsd : undefined,
          publisherDid: url.searchParams.get('publisherDid') ?? undefined,
          activeOnly: !includePaused && !allowQuarantined,
          limit: includePaused && !allowQuarantined ? 1000 : limitParam,
        })
        .filter((s) => {
          if (allowQuarantined) return true;
          if (s.status === 'quarantined' || s.status === 'retired' || !x402Store.isPromotionCurrent(s)) return false;
          if (moderationStore) {
            const mod = moderationStore.checkPublisher(s.publisherDid);
            if (mod.unavailable) throw new Error(X402_MERCHANT_ERROR_CODES.MODERATION_STORE_UNAVAILABLE);
            if (mod.suspended) return false;
            const offerMod = moderationStore.isOfferApprovedForListing(
          s.publisherDid,
          'service',
          s.slug,
          s.revision ?? 1,
          s.listingId,
          computeX402ServiceTermsDigest(s),
        );
            if (offerMod.unavailable) throw new Error(X402_MERCHANT_ERROR_CODES.MODERATION_STORE_UNAVAILABLE);
            if (!offerMod.allowed) return false;
          }
          return true;
        });
      total = rawServices.length;
      services = rawServices.slice((page - 1) * limitParam, page * limitParam);
      allActive = x402Store.matchingServices({ activeOnly: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      json(
        {
          ok: false,
          code: X402_MERCHANT_ERROR_CODES.MODERATION_STORE_UNAVAILABLE,
          error: msg,
        },
        503,
      );
      return true;
    }
    const spot = await getLiveX402SpotPrices().catch(() => null);
    const liveReady = allActive.filter((s) => s.backendReady);
    const concordiumCount = liveReady.filter((s) => s.paymentRails.some((r) => r.chain.startsWith('ccd:'))).length;
    json({
      ok: true,
      count: services.length, total, page,
      spotPrices: spot,
      stats: {
        totalActiveServices: allActive.length,
        liveReadyServices: liveReady.length,
        concordiumServices: concordiumCount,
        supportedChainsCount: Object.keys(SUPPORTED_X402_MERCHANT_CHAINS).length,
      },
      directoryUrl: `${publicOrigin}/x402/directory.json`,
      services: services.map((rawSvc) => {
        const displaySvc = spot ? applySpotPricesToListing(rawSvc, spot) : rawSvc;
        return {
          ...(allowQuarantined ? displaySvc : publicListing(displaySvc)),
          evaluationStatus: resolveServiceEvalStatus(x402Store, rawSvc, ctx),
          quoteUrl: `${publicOrigin}/x402/services/${encodeURIComponent(rawSvc.slug)}`,
          invokeUrl: `${publicOrigin}/x402/services/${encodeURIComponent(rawSvc.slug)}/invoke`,
        };
      }),
      templates: X402_SERVICE_TEMPLATES,
      supportedChains: SUPPORTED_X402_MERCHANT_CHAINS,
    });
    return true;
  }

  const handleAuthenticatedServiceWrite = async (opts: {
    mode: 'create' | 'edit';
    forcedSlug?: string;
    parsedBody?: Record<string, unknown>;
  }): Promise<void> => {
    const auth = requireVerifiedSellerPrincipal(req);
    if (!auth.ok) {
      if (auth.status === 401) {
        alertsStore?.recordEventSafe({
          eventType: 'pub.auth.unauthenticated_denied',
          outcome: 'denied',
          reasonCode: auth.code,
          resourceKind: 'service',
          resourceId: opts.forcedSlug || 'create',
          httpMethod: req.method || 'POST',
          routeGroup: `x402.service.${opts.mode}`,
          serverRequestId,
          correlationId: callerCorrelationId,
          sourceIp,
          forwardedFor,
        });
      }
      json({ ok: false, code: auth.code, error: auth.error }, auth.status);
      return;
    }
    const body = opts.parsedBody ?? (await readBody(req));
    try {
      const input = body as unknown as PublishX402ServiceInput;
      // Reject any claimed publisherDid that does not match the verified principal on the EXACT same network.
      if (input.publisherDid && !doesClaimedDidMatchPrincipal(String(input.publisherDid), auth.principal)) {
        const resId = String(opts.forcedSlug ?? input.slug ?? '').trim() || undefined;
        moderationStore?.recordDeniedAttempt({
          operation: `x402.service.${opts.mode}`,
          reasonCode: 'SELLER_AUTH_MISMATCH',
          actorDid: auth.principal.canonicalDid,
          targetDid: String(input.publisherDid).trim(),
          claimedDid: String(input.publisherDid).trim(),
          resourceId: resId,
          correlationId: callerCorrelationId,
        });
        alertsStore?.recordEventSafe({
          eventType: 'pub.authz.foreign_publisher_claim',
          outcome: 'denied',
          reasonCode: 'SELLER_AUTH_MISMATCH',
          verifiedActorDid: auth.principal.canonicalDid,
          claimedPublisherDid: String(input.publisherDid).trim(),
          targetPublisherDid: String(input.publisherDid).trim(),
          resourceKind: 'service',
          resourceId: resId,
          httpMethod: req.method || 'POST',
          routeGroup: `x402.service.${opts.mode}`,
          serverRequestId,
          correlationId: callerCorrelationId,
          sourceIp,
          forwardedFor,
        });
        json(
          {
            ok: false,
            code: 'SELLER_AUTH_MISMATCH',
            error: 'Signed Seller wallet session does not match the requested publisher DID or network.',
          },
          403,
        );
        return;
      }

      // Compute the single canonical service slug BEFORE any lookup or authorization decision.
      const canonicalSlug = resolveCanonicalX402ServiceSlug(opts.forcedSlug ?? input.slug, input.title);
      if (!canonicalSlug || canonicalSlug.length < 3) {
        alertsStore?.recordEventSafe({
          eventType: 'pub.diag.ordinary_collision',
          outcome: 'denied',
          reasonCode: X402_MERCHANT_ERROR_CODES.INVALID_SLUG,
          verifiedActorDid: auth.principal.canonicalDid,
          resourceKind: 'service',
          resourceId: String(opts.forcedSlug ?? input.slug ?? '').trim() || undefined,
          httpMethod: req.method || 'POST',
          routeGroup: `x402.service.${opts.mode}`,
          serverRequestId,
          correlationId: callerCorrelationId,
        });
        json(
          {
            ok: false,
            code: X402_MERCHANT_ERROR_CODES.INVALID_SLUG,
            error: `${X402_MERCHANT_ERROR_CODES.INVALID_SLUG}: Service slug must be at least 3 alphanumeric characters.`,
          },
          400,
        );
        return;
      }

      // Check publisher suspension BEFORE expensive spot-price / lobby work (and again inside publishService at the mutation boundary).
      if (moderationStore) {
        const preMod = moderationStore.checkPublisher(auth.principal.canonicalDid);
        if (preMod.unavailable) {
          alertsStore?.recordEventSafe({
            eventType: 'pub.infra.store_unavailable',
            outcome: 'unavailable',
            reasonCode: X402_MERCHANT_ERROR_CODES.MODERATION_STORE_UNAVAILABLE,
            resourceKind: 'store',
            resourceId: 'publisher-moderation',
            httpMethod: req.method || 'POST',
            routeGroup: `x402.service.${opts.mode}`,
            serverRequestId,
            correlationId: callerCorrelationId,
          });
          json(
            {
              ok: false,
              code: X402_MERCHANT_ERROR_CODES.MODERATION_STORE_UNAVAILABLE,
              error: preMod.error || `${X402_MERCHANT_ERROR_CODES.MODERATION_STORE_UNAVAILABLE}: Publisher moderation store is unavailable.`,
            },
            503,
          );
          return;
        }
        if (preMod.suspended) {
          moderationStore.recordDeniedAttempt({
            operation: `x402.service.${opts.mode}`,
            reasonCode: X402_MERCHANT_ERROR_CODES.PUBLISHER_SUSPENDED,
            actorDid: auth.principal.canonicalDid,
            targetDid: auth.principal.canonicalDid,
            resourceId: canonicalSlug,
            correlationId: callerCorrelationId,
          });
          alertsStore?.recordEventSafe({
            eventType: 'pub.authz.suspended_write_attempt',
            outcome: 'denied',
            reasonCode: X402_MERCHANT_ERROR_CODES.PUBLISHER_SUSPENDED,
            verifiedActorDid: auth.principal.canonicalDid,
            targetPublisherDid: auth.principal.canonicalDid,
            resourceKind: 'service',
            resourceId: canonicalSlug,
            httpMethod: req.method || 'POST',
            routeGroup: `x402.service.${opts.mode}`,
            serverRequestId,
            correlationId: callerCorrelationId,
            sourceIp,
            forwardedFor,
          });
          json(
            {
              ok: false,
              code: X402_MERCHANT_ERROR_CODES.PUBLISHER_SUSPENDED,
              appealRef: preMod.appealRef,
              error: 'PUBLISHER_SUSPENDED: Your publisher account is currently suspended from creating or editing paid services.',
            },
            403,
          );
          return;
        }
      }

      const existingSvc = x402Store.getService(canonicalSlug);
      if (opts.mode === 'create' && existingSvc) {
        alertsStore?.recordEventSafe({
          eventType: 'pub.diag.ordinary_collision',
          outcome: 'denied',
          reasonCode: X402_MERCHANT_ERROR_CODES.SERVICE_SLUG_CONFLICT,
          verifiedActorDid: auth.principal.canonicalDid,
          resourceKind: 'service',
          resourceId: canonicalSlug,
          httpMethod: req.method || 'POST',
          routeGroup: 'x402.service.create',
          serverRequestId,
          correlationId: callerCorrelationId,
        });
        json(
          {
            ok: false,
            code: X402_MERCHANT_ERROR_CODES.SERVICE_SLUG_CONFLICT,
            error: `${X402_MERCHANT_ERROR_CODES.SERVICE_SLUG_CONFLICT}: Service slug "${canonicalSlug}" already exists. Use an explicit edit request with expectedRevision to update an existing listing, or choose a different slug.`,
          },
          409,
        );
        return;
      }
      if (opts.mode === 'edit') {
        if (!existingSvc) {
          json(
            {
              ok: false,
              code: X402_MERCHANT_ERROR_CODES.SERVICE_NOT_FOUND,
              error: `${X402_MERCHANT_ERROR_CODES.SERVICE_NOT_FOUND}: Unknown service "${canonicalSlug}".`,
            },
            404,
          );
          return;
        }
        if (existingSvc.publisherDid !== auth.principal.canonicalDid) {
          moderationStore?.recordDeniedAttempt({
            operation: 'x402.service.edit',
            reasonCode: 'FOREIGN_SERVICE_EDIT_FORBIDDEN',
            actorDid: auth.principal.canonicalDid,
            targetDid: existingSvc.publisherDid,
            resourceId: existingSvc.slug,
            correlationId: callerCorrelationId,
          });
          alertsStore?.recordEventSafe({
            eventType: 'pub.authz.foreign_resource_edit',
            outcome: 'denied',
            reasonCode: 'FOREIGN_SERVICE_EDIT_FORBIDDEN',
            verifiedActorDid: auth.principal.canonicalDid,
            targetPublisherDid: existingSvc.publisherDid,
            resourceKind: 'service',
            resourceId: existingSvc.slug,
            revision: existingSvc.revision ?? 1,
            httpMethod: req.method || 'PUT',
            routeGroup: 'x402.service.edit',
            serverRequestId,
            correlationId: callerCorrelationId,
            sourceIp,
            forwardedFor,
          });
          json(
            {
              ok: false,
              code: X402_MERCHANT_ERROR_CODES.PUBLISHER_DID_REQUIRED,
              error: `${X402_MERCHANT_ERROR_CODES.PUBLISHER_DID_REQUIRED}: Service slug "${existingSvc.slug}" is owned by another publisher.`,
            },
            403,
          );
          return;
        }
      }

      const spot = await getLiveX402SpotPrices().catch(() => null);
      const execMode = input.executionMode || (Array.isArray(input.mcpConnectors) && input.mcpConnectors.length > 0 ? 'hybrid-api-and-mcp' : 'lobby-api');
      const effectiveLobbyId =
        input.lobbyId !== undefined
          ? String(input.lobbyId).trim()
          : (opts.mode === 'edit' ? String(existingSvc?.lobbyId || '').trim() : '');
      let hasLiveLobbyKey = false;
      if (effectiveLobbyId) {
        const targetLobby = await store.getLobby(effectiveLobbyId);
        if (!targetLobby) {
          json({ ok: false, error: `Selected Swarm Lobby "${effectiveLobbyId}" was not found.` }, 404);
          return;
        }
        const lobbyAccess = await canSellerAccessLobby(
          store,
          targetLobby,
          buildNetworkBoundPrincipalEquivalents(auth.principal),
          true,
        );
        if (!lobbyAccess.allowed) {
          moderationStore?.recordDeniedAttempt({
            operation: `x402.service.${opts.mode}`,
            reasonCode: 'LOBBY_BINDING_FORBIDDEN',
            actorDid: auth.principal.canonicalDid,
            targetDid: targetLobby.created_by,
            resourceId: effectiveLobbyId,
            correlationId: callerCorrelationId,
          });
          alertsStore?.recordEventSafe({
            eventType: 'pub.authz.lobby_binding_denied',
            outcome: 'denied',
            reasonCode: 'LOBBY_BINDING_FORBIDDEN',
            verifiedActorDid: auth.principal.canonicalDid,
            targetPublisherDid: targetLobby.created_by,
            resourceKind: 'lobby',
            resourceId: effectiveLobbyId,
            httpMethod: req.method || 'POST',
            routeGroup: `x402.service.${opts.mode}`,
            serverRequestId,
            correlationId: callerCorrelationId,
            sourceIp,
            forwardedFor,
          });
          json({ ok: false, error: 'Cross-lobby key binding denied: only the owner or admin of this Swarm Lobby can bind a paid service to its API keys.' }, 403);
          return;
        }
        const keyCheck = await resolveProviderKey(
          store,
          effectiveLobbyId,
          String(input.provider || existingSvc?.provider || 'openai'),
          input.agentRoleId || existingSvc?.agentRoleId || null,
        ).catch(() => null);
        hasLiveLobbyKey = Boolean(keyCheck?.apiKey);
      }
      const backendReady =
        execMode === 'mcp-tool'
          ? Boolean(Array.isArray(input.mcpConnectors) && input.mcpConnectors.some((c) => c?.url))
          : hasLiveLobbyKey;

      const pricedRails = spot && Array.isArray(input.paymentRails)
        ? input.paymentRails.map((r) => {
            const unit = spot.pricesUsd[String(r.asset || '').toUpperCase()];
            const num = Number(r.amountDisplay);
            if (Number.isFinite(unit) && unit > 0 && Number.isFinite(num) && num > 0) {
              const usd = num * unit;
              return { ...r, amountUsdEstimate: usd < 0.1 ? Number(usd.toFixed(6)) : Number(usd.toFixed(4)) };
            }
            return r;
          })
        : input.paymentRails;

      if (
        (body as Record<string, unknown>).confirmPayeeChange !== undefined &&
        typeof (body as Record<string, unknown>).confirmPayeeChange !== 'boolean'
      ) {
        json(
          {
            ok: false,
            code: X402_MERCHANT_ERROR_CODES.PAYEE_CHANGE_CONFIRMATION_REQUIRED,
            error: 'confirmPayeeChange must be a literal boolean (true or false).',
          },
          400,
        );
        return;
      }
      // Only the authenticated seller's promoted revision can supply validation evidence.
      const rawJobServiceId = typeof body.jobServiceId === 'string' ? body.jobServiceId.trim() : '';
      const linked = rawJobServiceId ? ctx.jobServicesRuntime?.getService(rawJobServiceId) : undefined;
      const revision = linked && !linked.paused && linked.ownerId === auth.principal.canonicalDid
        ? ctx.jobServicesRuntime?.listRevisions(rawJobServiceId).find(r => r.revisionId === linked.activeRevisionId)
        : undefined;
      const report = revision?.validationReport;
      if ((rawJobServiceId || existingSvc?.promotedJob || body.jobServiceRevisionId) &&
          (!revision || revision.status !== 'active' || !report?.infraOk || !report.comparatorPassed ||
           revision.revisionId !== body.jobServiceRevisionId || revision.modelSpec.provider !== input.provider ||
           revision.modelSpec.model !== input.modelId || execMode !== 'lobby-api' ||
           revision.runnerBinding.kind !== 'lobby-provider-runner' || revision.runnerBinding.lobbyId !== effectiveLobbyId)) {
        json({ ok: false, code: 'TESTED_REVISION_MISMATCH',
          error: 'Select the active validated job revision and its original lobby, provider and model.' }, 409);
        return;
      }
      const promotedJob = revision && report ? {
        serviceId: rawJobServiceId, revisionId: revision.revisionId, revision: revision.revisionNumber,
        definitionRevision: String(revision.contract.revision), validatedAt: report.validatedAt,
        verifier: revision.contract.verifierVersion, outputSchema: publicJobSchema(revision.contract.outputSchema),
        fingerprint: createHash('sha256').update(JSON.stringify([revision.revisionId, revision.jobDefinitionSha256,
          revision.modelSpec, revision.runnerBinding, revision.skillRevisions])).digest('hex'),
      } : undefined;
      const jobServiceRef = promotedJob && { serviceId: promotedJob.serviceId, activeRevisionId: promotedJob.revisionId,
        targetValidated: true, lastValidatedAt: promotedJob.validatedAt };
      const published = x402Store.publishService({
        ...input,
        promotedJob,
        ...(promotedJob && revision ? {
          inputSchema: publicJobSchema(revision.contract.inputSchema), sampleInput: {},
          outputType: 'application/json' as const, mcpConnectors: [], attachedSkills: revision.skillRevisions.map(skill => skill.skillSlug),
        } : {}),
        slug: canonicalSlug,
        publisherDid: auth.principal.canonicalDid,
        mode: opts.mode,
        expectedRevision: typeof input.expectedRevision === 'number' ? input.expectedRevision : undefined,
        requireExpectedRevision: opts.mode === 'edit',
        confirmPayeeChange: input.confirmPayeeChange === true,
        publisherVerified: true,
        independentlyReviewed: existingSvc?.independentlyReviewed === true,
        actorRole: auth.principal.isPlatformAdmin ? 'platform_admin' : 'owner',
        requestId: getAuditRequestId(req),
        lobbyId: effectiveLobbyId || undefined,
        paymentRails: pricedRails,
        backendReady,
      });
      json(
        {
          ok: true,
          backendReady: published.backendReady,
          ...(jobServiceRef ? { jobServiceRef } : {}),
          revision: published.revision ?? 1,
          notice: published.backendReady
            ? 'Service is LIVE and ready to accept real x402 payments!'
            : 'Saved as Preview/Draft — connect an API key for this provider inside your Swarm Lobby (or switch to MCP Server Tool mode) to activate live paid x402 invocations.',
          service: {
            ...published,
            quoteUrl: `${publicOrigin}/x402/services/${encodeURIComponent(published.slug)}`,
            invokeUrl: `${publicOrigin}/x402/services/${encodeURIComponent(published.slug)}/invoke`,
          },
        },
        opts.mode === 'create' ? 201 : 200,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const code =
        msg.includes(X402_MERCHANT_ERROR_CODES.MODERATION_STORE_UNAVAILABLE)
          ? X402_MERCHANT_ERROR_CODES.MODERATION_STORE_UNAVAILABLE
          : msg.includes(X402_MERCHANT_ERROR_CODES.PUBLISHER_SUSPENDED)
            ? X402_MERCHANT_ERROR_CODES.PUBLISHER_SUSPENDED
            : msg.includes(X402_MERCHANT_ERROR_CODES.SERVICE_SLUG_CONFLICT)
              ? X402_MERCHANT_ERROR_CODES.SERVICE_SLUG_CONFLICT
              : msg.includes(X402_MERCHANT_ERROR_CODES.SERVICE_REVISION_CONFLICT)
                ? X402_MERCHANT_ERROR_CODES.SERVICE_REVISION_CONFLICT
                : msg.includes(X402_MERCHANT_ERROR_CODES.SERVICE_REVISION_REQUIRED)
                  ? X402_MERCHANT_ERROR_CODES.SERVICE_REVISION_REQUIRED
                  : msg.includes(X402_MERCHANT_ERROR_CODES.PAYEE_CHANGE_CONFIRMATION_REQUIRED)
                    ? X402_MERCHANT_ERROR_CODES.PAYEE_CHANGE_CONFIRMATION_REQUIRED
                    : msg.includes(X402_MERCHANT_ERROR_CODES.SERVICE_NOT_FOUND)
                      ? X402_MERCHANT_ERROR_CODES.SERVICE_NOT_FOUND
                      : msg.includes(X402_MERCHANT_ERROR_CODES.SERVICE_QUARANTINED)
                        ? X402_MERCHANT_ERROR_CODES.SERVICE_QUARANTINED
                        : msg.includes(X402_MERCHANT_ERROR_CODES.PUBLISHER_DID_REQUIRED)
                          ? X402_MERCHANT_ERROR_CODES.PUBLISHER_DID_REQUIRED
                          : undefined;
      if (code === X402_MERCHANT_ERROR_CODES.PUBLISHER_SUSPENDED) {
        const mod = moderationStore?.checkPublisher(auth.principal.canonicalDid);
        const resId = String(opts.forcedSlug ?? (body as Record<string, unknown>).slug ?? '').trim() || undefined;
        moderationStore?.recordDeniedAttempt({
          operation: `x402.service.${opts.mode}`,
          reasonCode: X402_MERCHANT_ERROR_CODES.PUBLISHER_SUSPENDED,
          actorDid: auth.principal.canonicalDid,
          targetDid: auth.principal.canonicalDid,
          resourceId: resId,
          correlationId: callerCorrelationId,
        });
        alertsStore?.recordEventSafe({
          eventType: 'pub.authz.suspended_write_attempt',
          outcome: 'denied',
          reasonCode: X402_MERCHANT_ERROR_CODES.PUBLISHER_SUSPENDED,
          verifiedActorDid: auth.principal.canonicalDid,
          targetPublisherDid: auth.principal.canonicalDid,
          resourceKind: 'service',
          resourceId: resId,
          httpMethod: req.method || 'POST',
          routeGroup: `x402.service.${opts.mode}`,
          serverRequestId,
          correlationId: callerCorrelationId,
          sourceIp,
          forwardedFor,
        });
        json({ ok: false, code, appealRef: mod?.appealRef, error: msg }, 403);
        return;
      }
      const status =
        code === X402_MERCHANT_ERROR_CODES.MODERATION_STORE_UNAVAILABLE
          ? 503
          : code === X402_MERCHANT_ERROR_CODES.SERVICE_SLUG_CONFLICT ||
              code === X402_MERCHANT_ERROR_CODES.SERVICE_REVISION_CONFLICT ||
              code === X402_MERCHANT_ERROR_CODES.PAYEE_CHANGE_CONFIRMATION_REQUIRED
            ? 409
            : code === X402_MERCHANT_ERROR_CODES.SERVICE_NOT_FOUND
              ? 404
              : code === X402_MERCHANT_ERROR_CODES.SERVICE_QUARANTINED ||
                  code === X402_MERCHANT_ERROR_CODES.PUBLISHER_DID_REQUIRED
                ? 403
                : 400;
      json({ ok: false, ...(code ? { code } : {}), error: msg }, status);
    }
  };

  if (path === '/api/v1/marketplace/services' && req.method === 'POST') {
    const auth = requireVerifiedSellerPrincipal(req);
    if (!auth.ok) {
      if (auth.status === 401) {
        alertsStore?.recordEventSafe({
          eventType: 'pub.auth.unauthenticated_denied',
          outcome: 'denied',
          reasonCode: auth.code,
          resourceKind: 'service',
          resourceId: 'create',
          httpMethod: 'POST',
          routeGroup: 'x402.service.create',
          serverRequestId,
          correlationId: callerCorrelationId,
          sourceIp,
          forwardedFor,
        });
      }
      json({ ok: false, code: auth.code, error: auth.error }, auth.status);
      return true;
    }
    const rawPeek = await readBody(req);
    const reqMode = rawPeek.mode === undefined ? 'create' : String(rawPeek.mode).trim();
    if (reqMode !== 'create' && reqMode !== 'edit') {
      json({ ok: false, code: 'INVALID_WRITE_MODE', error: 'Publish mode must be explicitly "create" or "edit".' }, 400);
      return true;
    }
    await handleAuthenticatedServiceWrite({ mode: reqMode, parsedBody: rawPeek });
    return true;
  }

  // 4. Service details, explicit edit (PUT), pause/resume/quarantine (PATCH), delete (DELETE) & receipts (/api/v1/marketplace/services/:slug[/receipts])
  const detailMatch = path.match(/^\/api\/v1\/marketplace\/services\/([^/]+)(?:\/(receipts))?$/);
  if (detailMatch && (req.method === 'GET' || req.method === 'PUT' || req.method === 'PATCH' || req.method === 'DELETE')) {
    const slug = decodeURIComponent(detailMatch[1]);
    const sub = detailMatch[2];
    if (req.method === 'PUT' && !sub) {
      await handleAuthenticatedServiceWrite({ mode: 'edit', forcedSlug: slug });
      return true;
    }
    if (req.method === 'PATCH' && !sub) {
      const auth = requireVerifiedSellerPrincipal(req);
      if (!auth.ok) {
        if (auth.status === 401) {
          alertsStore?.recordEventSafe({
            eventType: 'pub.auth.unauthenticated_denied',
            outcome: 'denied',
            reasonCode: auth.code,
            resourceKind: 'service',
            resourceId: slug,
            httpMethod: 'PATCH',
            routeGroup: 'x402.service.status',
            serverRequestId,
            correlationId: callerCorrelationId,
            sourceIp,
            forwardedFor,
          });
        }
        json({ ok: false, code: auth.code, error: auth.error }, auth.status);
        return true;
      }
      const body = await readBody(req);
      try {
        const claimedDid = String(body.publisherDid || '').trim();
        if (!auth.principal.isPlatformAdmin && claimedDid && !doesClaimedDidMatchPrincipal(claimedDid, auth.principal)) {
          moderationStore?.recordDeniedAttempt({
            operation: 'x402.service.status',
            reasonCode: 'SELLER_AUTH_MISMATCH',
            actorDid: auth.principal.canonicalDid,
            targetDid: claimedDid,
            claimedDid,
            resourceId: slug,
            correlationId: callerCorrelationId,
          });
          alertsStore?.recordEventSafe({
            eventType: 'pub.authz.foreign_publisher_claim',
            outcome: 'denied',
            reasonCode: 'SELLER_AUTH_MISMATCH',
            verifiedActorDid: auth.principal.canonicalDid,
            claimedPublisherDid: claimedDid,
            targetPublisherDid: claimedDid,
            resourceKind: 'service',
            resourceId: slug,
            httpMethod: 'PATCH',
            routeGroup: 'x402.service.status',
            serverRequestId,
            correlationId: callerCorrelationId,
            sourceIp,
            forwardedFor,
          });
          json({ ok: false, code: 'SELLER_AUTH_MISMATCH', error: 'Signed Seller wallet session does not match the requested publisher DID or network.' }, 403);
          return true;
        }
        const rawStatus = String(body.status || '').trim();
        if (rawStatus !== 'active' && rawStatus !== 'paused' && rawStatus !== 'quarantined') {
          json({ ok: false, error: 'status must be "active", "paused", or "quarantined".' }, 400);
          return true;
        }
        const reason = typeof body.reason === 'string' ? body.reason.trim() : undefined;
        const updated = x402Store.updateServiceStatus(slug, auth.principal.canonicalDid, rawStatus, {
          isAdmin: auth.principal.isPlatformAdmin,
          reason,
          requestId: getAuditRequestId(req),
        });
        json({ ok: true, service: updated, actedAsAdmin: auth.principal.isPlatformAdmin && updated.publisherDid !== auth.principal.canonicalDid }, 200);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes(X402_MERCHANT_ERROR_CODES.MODERATION_STORE_UNAVAILABLE)) {
          json({ ok: false, code: X402_MERCHANT_ERROR_CODES.MODERATION_STORE_UNAVAILABLE, error: msg }, 503);
          return true;
        }
        if (msg.includes(X402_MERCHANT_ERROR_CODES.PUBLISHER_SUSPENDED)) {
          const mod = moderationStore?.checkPublisher(auth.principal.canonicalDid);
          moderationStore?.recordDeniedAttempt({
            operation: 'x402.service.status',
            reasonCode: X402_MERCHANT_ERROR_CODES.PUBLISHER_SUSPENDED,
            actorDid: auth.principal.canonicalDid,
            targetDid: auth.principal.canonicalDid,
            resourceId: slug,
            correlationId: callerCorrelationId,
          });
          alertsStore?.recordEventSafe({
            eventType: 'pub.authz.suspended_write_attempt',
            outcome: 'denied',
            reasonCode: X402_MERCHANT_ERROR_CODES.PUBLISHER_SUSPENDED,
            verifiedActorDid: auth.principal.canonicalDid,
            targetPublisherDid: auth.principal.canonicalDid,
            resourceKind: 'service',
            resourceId: slug,
            httpMethod: 'PATCH',
            routeGroup: 'x402.service.status',
            serverRequestId,
            correlationId: callerCorrelationId,
            sourceIp,
            forwardedFor,
          });
          json(
            {
              ok: false,
              code: X402_MERCHANT_ERROR_CODES.PUBLISHER_SUSPENDED,
              appealRef: mod?.appealRef,
              error: msg,
            },
            403,
          );
          return true;
        }
        const status = msg.includes(X402_MERCHANT_ERROR_CODES.SERVICE_NOT_FOUND)
          ? 404
          : msg.includes(X402_MERCHANT_ERROR_CODES.PUBLISHER_DID_REQUIRED)
            ? 403
            : 400;
        json({ ok: false, error: msg }, status);
      }
      return true;
    }
    if (req.method === 'DELETE' && !sub) {
      const auth = requireVerifiedSellerPrincipal(req);
      if (!auth.ok) {
        json({ ok: false, code: auth.code, error: auth.error }, auth.status);
        return true;
      }
      const body = await readBody(req).catch(() => ({} as Record<string, unknown>));
      const claimedDid = String(body.publisherDid || url.searchParams.get('publisherDid') || '').trim();
      if (!auth.principal.isPlatformAdmin && claimedDid && !doesClaimedDidMatchPrincipal(claimedDid, auth.principal)) {
        json({ ok: false, code: 'SELLER_AUTH_MISMATCH', error: 'Signed Seller wallet session does not match the requested publisher DID or network.' }, 403);
        return true;
      }
      const reason = typeof body.reason === 'string'
        ? body.reason.trim()
        : (url.searchParams.get('reason') || '').trim() || undefined;
      try {
        x402Store.deleteService(slug, auth.principal.canonicalDid, {
          isAdmin: auth.principal.isPlatformAdmin,
          reason,
          requestId: getAuditRequestId(req),
        });
        json({ ok: true, deleted: slug, actedAsAdmin: auth.principal.isPlatformAdmin }, 200);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const status = msg.includes(X402_MERCHANT_ERROR_CODES.SERVICE_NOT_FOUND)
          ? 404
          : msg.includes(X402_MERCHANT_ERROR_CODES.PUBLISHER_DID_REQUIRED)
            ? 403
            : 400;
        json({ ok: false, error: msg }, status);
      }
      return true;
    }
    const sanitizePublicReceipt = (r: X402DeliveryReceipt) => ({
      schema: r.schema,
      receiptId: r.receiptId,
      serviceSlug: r.serviceSlug,
      agentDid: r.agentDid,
      network: r.network,
      asset: r.asset,
      amountDisplay: r.amountDisplay,
      verifiedOnChain: r.verifiedOnChain,
      settlementMode: r.settlementMode,
      dryRun: r.dryRun,
      outputContentType: r.outputContentType,
      outputSha256: r.outputSha256,
      deliveredAt: r.deliveredAt,
    });
    // Retain public receipt verification even after a listing is quarantined or deleted!
    if (sub === 'receipts') {
      const existingReceipts = x402Store.listReceipts(slug, 50);
      const svcCheck = x402Store.getService(slug);
      if (!svcCheck && existingReceipts.length === 0) {
        json({ ok: false, error: `${X402_MERCHANT_ERROR_CODES.SERVICE_NOT_FOUND}: Unknown service "${slug}".` }, 404);
        return true;
      }
      json({ ok: true, slug: svcCheck?.slug ?? slug, receipts: existingReceipts.map(sanitizePublicReceipt) }, 200);
      return true;
    }
    const svc = x402Store.getService(slug);
    if (!svc) {
      json({ ok: false, error: `${X402_MERCHANT_ERROR_CODES.SERVICE_NOT_FOUND}: Unknown service "${slug}".` }, 404);
      return true;
    }
    if (svc.status === 'retired' || !x402Store.isPromotionCurrent(svc)) {
      json({ ok: false, error: 'Listing unavailable.', code: X402_MERCHANT_ERROR_CODES.SERVICE_RETIRED }, 410);
      return true;
    }
    if (svc.status === 'quarantined') {
      const maybeAdmin = requireVerifiedSellerPrincipal(req);
      if (!maybeAdmin.ok || !maybeAdmin.principal.isPlatformAdmin) {
        json({ ok: false, code: X402_MERCHANT_ERROR_CODES.SERVICE_QUARANTINED, error: `${X402_MERCHANT_ERROR_CODES.SERVICE_QUARANTINED}: Service "${slug}" is quarantined.` }, 410);
        return true;
      }
    }
    if (moderationStore) {
      const pubMod = moderationStore.checkPublisher(svc.publisherDid);
      if (pubMod.unavailable) {
        json(
          {
            ok: false,
            code: X402_MERCHANT_ERROR_CODES.MODERATION_STORE_UNAVAILABLE,
            error: pubMod.error || `${X402_MERCHANT_ERROR_CODES.MODERATION_STORE_UNAVAILABLE}: Publisher moderation store is unavailable.`,
          },
          503,
        );
        return true;
      }
      if (pubMod.suspended) {
        const maybeAdmin = requireVerifiedSellerPrincipal(req);
        if (!maybeAdmin.ok || !maybeAdmin.principal.isPlatformAdmin) {
          json(
            {
              ok: false,
              code: X402_MERCHANT_ERROR_CODES.SERVICE_NOT_FOUND,
              error: `${X402_MERCHANT_ERROR_CODES.SERVICE_NOT_FOUND}: Service "${slug}" is currently unavailable.`,
            },
            404,
          );
          return true;
        }
      }
      const offerMod = moderationStore.isOfferApprovedForListing(
        svc.publisherDid,
        'service',
        svc.slug,
        svc.revision ?? 1,
        svc.listingId,
        computeX402ServiceTermsDigest(svc),
      );
      if (offerMod.unavailable) {
        json(
          {
            ok: false,
            code: X402_MERCHANT_ERROR_CODES.MODERATION_STORE_UNAVAILABLE,
            error: 'MODERATION_STORE_UNAVAILABLE: Publisher moderation store is unavailable.',
          },
          503,
        );
        return true;
      }
      if (!offerMod.allowed) {
        const maybeAdmin = requireVerifiedSellerPrincipal(req);
        if (!maybeAdmin.ok || !maybeAdmin.principal.isPlatformAdmin) {
          json(
            {
              ok: false,
              code: X402_MERCHANT_ERROR_CODES.SERVICE_NOT_FOUND,
              error: `${X402_MERCHANT_ERROR_CODES.SERVICE_NOT_FOUND}: Service "${slug}" is currently unavailable.`,
            },
            404,
          );
          return true;
        }
      }
    }
    json(
      {
        ok: true,
        service: {
          ...publicListing(svc),
          evaluationStatus: resolveServiceEvalStatus(x402Store, svc, ctx),
          quoteUrl: `${publicOrigin}/x402/services/${encodeURIComponent(svc.slug)}`,
          invokeUrl: `${publicOrigin}/x402/services/${encodeURIComponent(svc.slug)}/invoke`,
        },
        recentReceipts: x402Store.listReceipts(svc.slug, 10).map(sanitizePublicReceipt),
      },
      200,
    );
    return true;
  }

  // 4.4. Phase 45 Sprint 45.0.3 + 45.0.5 — Durable, config-bound signed Security Lab evaluation receipts
  const evalRcptMatch = path.match(/^\/api\/v1\/marketplace\/services\/([^/]+)\/evaluation-receipt$/);
  if (evalRcptMatch) {
    const slug = decodeURIComponent(evalRcptMatch[1]).trim().toLowerCase();
    const svc = x402Store.getService(slug);
    if (!svc) {
      json({ ok: false, code: X402_MERCHANT_ERROR_CODES.SERVICE_NOT_FOUND, error: `Unknown service "${slug}".` }, 404);
      return true;
    }
    if (req.method === 'GET') {
      const receipt = x402Store.getServiceEvaluationReceipt(slug);
      const evaluationStatus = resolveServiceEvalStatus(x402Store, svc, ctx);
      json({ ok: true, serviceConfigDigest: computeServiceConfigDigest(svc), evaluationStatus, receipt }, 200);
      return true;
    }
    if (req.method === 'POST') {
      const auth = requireVerifiedSellerPrincipal(req);
      if (!auth.ok) {
        json({ ok: false, code: auth.code, error: auth.error }, auth.status);
        return true;
      }
      const isOwnerOrAdmin =
        auth.principal.isPlatformAdmin ||
        doesClaimedDidMatchPrincipal(svc.publisherDid, auth.principal);
      if (!isOwnerOrAdmin) {
        json(
          {
            ok: false,
            code: 'EVAL_RECEIPT_PUBLISHER_MISMATCH',
            error: 'Only the verified service publisher or Platform Admin may attach an evaluation receipt.',
          },
          403,
        );
        return true;
      }
      const body = await readBody(req);
      const rawReceipt = (body.receipt ?? body) as SignedServiceEvaluationReceipt;
      const trustedKeys = resolveAuthoritativeEvalTrustedKeys(ctx);
      const expectedConfigDigest = computeServiceConfigDigest(svc);
      const check = verifyServiceEvaluationReceipt(rawReceipt, {
        serviceSlug: svc.slug,
        expectedPublisherDid: svc.publisherDid,
        expectedConfigDigest,
        expectedServiceRevision: svc.revision,
        ...(svc.modelId ? { expectedModelId: svc.modelId } : {}),
        trustedPublicKeys: trustedKeys,
        allowSelfAttestationLabel: true,
        requireControlledTargetExecution: true,
        ...(ctx.nowMs ? { nowMs: ctx.nowMs() } : {}),
      });
      if (check.status !== 'verified_in_window' && check.status !== 'self_attested') {
        json(
          {
            ok: false,
            code:
              check.status === 'expired'
                ? 'EVAL_RECEIPT_EXPIRED'
                : check.status === 'invalidated'
                  ? 'EVAL_RECEIPT_CONFIG_MISMATCH'
                  : 'EVAL_RECEIPT_INVALID',
            error: check.reason || 'Evaluation receipt failed cryptographic, scope, config-digest, or validity-window verification.',
            evaluationStatus: check,
          },
          check.status === 'expired' || check.status === 'invalidated' ? 409 : 400,
        );
        return true;
      }
      x402Store.setServiceEvaluationReceipt(slug, rawReceipt);
      json({ ok: true, evaluationStatus: check, receipt: rawReceipt }, 201);
      return true;
    }
    json({ ok: false, error: 'Method not allowed.' }, 405);
    return true;
  }

  // 4.5. Sprint 37.7.1 — Public tested-revision descriptor & owner retire endpoint
  const descMatch = path.match(/^\/api\/v1\/x402\/services\/([^/]+)\/descriptor$/);
  if (descMatch && req.method === 'GET') {
    const slug = decodeURIComponent(descMatch[1]);
    const svcObj = x402Store.getService(slug);
    if (!svcObj) {
      json({ ok: false, code: X402_MERCHANT_ERROR_CODES.SERVICE_NOT_FOUND, error: `Unknown service "${slug}".` }, 404);
      return true;
    }
    try {
      const check = x402Store.verifyQuoteMatchesListingRevision(slug, {});
      if (!check.ok) {
        json({ ok: false, code: check.code, error: 'Listing unavailable.' }, 410);
      } else {
        assertNoPrivateListingData(check.descriptor);
        json({ ok: true, descriptor: check.descriptor }, 200);
      }
    } catch (error) {
      const unavailable = String(error).includes(X402_MERCHANT_ERROR_CODES.MODERATION_STORE_UNAVAILABLE);
      json({ ok: false, error: 'Listing unavailable.' }, unavailable ? 503 : 404);
    }
    return true;
  }

  const retireMatch = path.match(/^\/api\/v1\/x402\/services\/([^/]+)\/retire$/);
  if (retireMatch && req.method === 'POST') {
    const auth = requireVerifiedSellerPrincipal(req);
    if (!auth.ok) {
      json({ ok: false, code: auth.code, error: auth.error }, auth.status);
      return true;
    }
    const slug = decodeURIComponent(retireMatch[1]);
    const body = (await readBody(req).catch(() => ({}))) as Record<string, unknown>;
    try {
      const retired = x402Store.retireService(
        slug,
        auth.principal.canonicalDid,
        typeof body.reason === 'string' ? body.reason : 'Retired by publisher',
      );
      json({ ok: true, service: retired, lifecycleState: retired.lifecycleState }, 200);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const status = msg.includes(X402_MERCHANT_ERROR_CODES.SERVICE_NOT_FOUND) ? 404 : 403;
      json({ ok: false, error: msg }, status);
    }
    return true;
  }

  // 5. Standard x402 HTTP 402 quote & invocation (/x402/services/:slug[/invoke])
  const x402Match = path.match(/^\/x402\/services\/([^/]+)(?:\/(invoke))?$/);
  if (x402Match) {
    const slug = decodeURIComponent(x402Match[1]);
    const action = x402Match[2];

    if (req.method === 'GET' && !action) {
      try {
        const quote = x402Store.buildHttp402Quote(slug, publicOrigin);
        const spot = await getLiveX402SpotPrices().catch(() => null);
        if (spot) {
          const svcObj = x402Store.getService(slug);
          if (svcObj) {
            const pricedRails = applySpotPricesToRails(svcObj.paymentRails, spot);
            quote.accepts = quote.accepts.map((a, idx) => ({
              ...a,
              amountUsdEstimate: pricedRails[idx]?.amountUsdEstimate ?? a.amountUsdEstimate,
            }));
          }
        }
        const status = url.searchParams.get('format') === 'quote' ? 200 : 402;
        res.writeHead(status, {
          'content-type': 'application/json; charset=utf-8',
          'access-control-allow-origin': '*',
          'x-payment-protocol': 'x402/v2',
        });
        res.end(JSON.stringify(quote));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes(X402_MERCHANT_ERROR_CODES.MODERATION_STORE_UNAVAILABLE)) {
          json({ ok: false, code: X402_MERCHANT_ERROR_CODES.MODERATION_STORE_UNAVAILABLE, error: msg }, 503);
          return true;
        }
        if (msg.includes(X402_MERCHANT_ERROR_CODES.PUBLISHER_SUSPENDED)) {
          json({ ok: false, code: 'SERVICE_UNAVAILABLE', error: `Service "${slug}" is currently unavailable.` }, 410);
          return true;
        }
        const status =
          msg.includes(X402_MERCHANT_ERROR_CODES.SERVICE_QUARANTINED) ||
          msg.includes(X402_MERCHANT_ERROR_CODES.SERVICE_RETIRED)
            ? 410
            : msg.includes(X402_MERCHANT_ERROR_CODES.SERVICE_NOT_FOUND)
            ? 404
            : 400;
        json({ ok: false, error: msg }, status);
      }
      return true;
    }

    if (req.method === 'POST' && action === 'invoke') {
      const svc = x402Store.getService(slug);
      const effectiveSlug = svc?.slug ?? resolveCanonicalX402ServiceSlug(slug);
      const preflightExplicitRecovery = String(req.headers['x-agent-os-recovery'] || '').trim() === '1';
      // Allow authenticated buyer recovery (`x-agent-os-recovery: 1`) of already-fulfilled / pending paid orders
      // even after a listing is quarantined or deleted; reject all non-recovery invocations immediately.
      if (!svc && !preflightExplicitRecovery) {
        json({ ok: false, error: `${X402_MERCHANT_ERROR_CODES.SERVICE_NOT_FOUND}: Unknown x402 service "${slug}".` }, 404);
        return true;
      }
      // Strict RFC 8259 + RFC 7493 (I-JSON) + RFC 8785 invocation body boundary:
      // Reject malformed JSON, duplicate keys, nonfinite numbers, unpaired UTF-16 surrogates,
      // invalid UTF-8, and non-object roots with deterministic HTTP 400 BEFORE settlement,
      // storage mutation, or provider dispatch — never silently coercing malformed JSON into `{}`!
      let body: Record<string, unknown>;
      if (typeof (req as unknown as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === 'function') {
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        const maxInvokeBytes = 1_048_576;
        // Exiting a default IncomingMessage iterator destroys the readable.
        // Keep the socket alive long enough to flush a complete 413 response.
        const inputChunks = typeof req.iterator === 'function' ? req.iterator({ destroyOnReturn: false }) : req;
        let bodyTooLarge = false;
        for await (const chunk of inputChunks) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.length;
          if (totalBytes > maxInvokeBytes) {
            bodyTooLarge = true;
            chunks.length = 0;
            break;
          }
          chunks.push(buf);
        }
        if (bodyTooLarge) {
          const errPayload = Buffer.from(
            JSON.stringify({
              ok: false,
              code: 'BODY_TOO_LARGE',
              error: 'Invocation request body exceeds maximum size limit (1 MiB).',
            }),
            'utf8',
          );
          if (typeof res.writeHead === 'function' && typeof res.write === 'function' && typeof res.end === 'function') {
            res.writeHead(413, {
              'content-type': 'application/json; charset=utf-8',
              'content-length': String(errPayload.byteLength),
              'access-control-allow-origin': '*',
              connection: 'close',
            });
            // Flush the complete 413 JSON response immediately so clients read it with zero delay,
            // then drain a bounded tail of unread bytes so Node sends a graceful FIN instead of RST.
            res.write(errPayload);
            await new Promise<void>((resolveDrain) => {
              if (req.complete || req.readableEnded || req.destroyed) {
                resolveDrain();
                return;
              }
              let drained = 0;
              const maxDrainBytes = 4 * 1024 * 1024;
              const done = () => {
                clearTimeout(timer);
                req.off('data', onData);
                req.off('end', done);
                req.off('close', done);
                req.off('error', done);
                resolveDrain();
              };
              const onData = (c: Buffer | string) => {
                drained += Buffer.isBuffer(c) ? c.length : Buffer.byteLength(c);
                if (drained >= maxDrainBytes) done();
              };
              const timer = setTimeout(done, 150);
              req.on('data', onData);
              req.once('end', done);
              req.once('close', done);
              req.once('error', done);
              req.resume();
            });
            res.end();
          } else {
            res.setHeader('Connection', 'close');
            req.resume();
            json(
              {
                ok: false,
                code: 'BODY_TOO_LARGE',
                error: 'Invocation request body exceeds maximum size limit (1 MiB).',
              },
              413,
            );
          }
          return true;
        }
        let rawText = '';
        if (chunks.length > 0) {
          try {
            rawText = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
          } catch {
            json(
              {
                ok: false,
                code: 'INVALID_REQUEST_BODY',
                error: 'INVALID_UTF8: Request body must be valid UTF-8.',
              },
              400,
            );
            return true;
          }
        }
        try {
          const parsedBody = parseStrictIJsonObject(rawText);
          body = parsedBody.value;
        } catch (err) {
          json(
            {
              ok: false,
              code: 'INVALID_REQUEST_BODY',
              error: err instanceof Error ? err.message : String(err),
            },
            400,
          );
          return true;
        }
      } else {
        body = await readBody(req);
      }
      const isDryRun = url.searchParams.get('dryRun') === '1' || body.dryRun === true;
      const input = (
        body.input && typeof body.input === 'object' && !Array.isArray(body.input) ? body.input : body
      ) as Record<string, unknown>;

      if (isDryRun) {
        if (!svc) {
          json({ ok: false, error: `${X402_MERCHANT_ERROR_CODES.SERVICE_NOT_FOUND}: Unknown x402 service "${slug}".` }, 404);
          return true;
        }
        let quote;
        try {
          quote = x402Store.buildHttp402Quote(svc.slug, publicOrigin);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes(X402_MERCHANT_ERROR_CODES.MODERATION_STORE_UNAVAILABLE)) {
            json({ ok: false, code: X402_MERCHANT_ERROR_CODES.MODERATION_STORE_UNAVAILABLE, error: msg }, 503);
            return true;
          }
          if (msg.includes(X402_MERCHANT_ERROR_CODES.PUBLISHER_SUSPENDED)) {
            json({ ok: false, code: 'SERVICE_UNAVAILABLE', error: `Service "${svc.slug}" is currently unavailable.` }, 410);
            return true;
          }
          const status =
            msg.includes(X402_MERCHANT_ERROR_CODES.SERVICE_QUARANTINED) ||
            msg.includes(X402_MERCHANT_ERROR_CODES.SERVICE_RETIRED)
              ? 410
              : 400;
          json({ ok: false, error: msg }, status);
          return true;
        }
        const execResult = await executeX402Service({
          service: svc,
          input,
          resolvedKey: null,
          dryRun: true,
        });
        let artifactUrl: string | undefined;
        let outputSha256: string;
        if (execResult.base64Data) {
          const stored = x402Store.storeArtifact(svc.slug, execResult.contentType, execResult.base64Data);
          artifactUrl = `${publicOrigin}/x402/artifacts/${stored.id}`;
          outputSha256 = stored.sha256;
        } else {
          outputSha256 = createHash('sha256').update(execResult.text || '').digest('hex');
        }
        const firstRail = svc.paymentRails[0];
        const previewReceipt: X402DeliveryReceipt = {
          schema: 'agent-os-x402-delivery-receipt/v1',
          receiptId: `rcpt_dry_${randomBytes(6).toString('hex')}`,
          serviceSlug: svc.slug,
          agentDid: svc.agentDid,
          publisherDid: svc.publisherDid,
          paymentId: quote.paymentId,
          network: firstRail.chain,
          asset: firstRail.asset,
          amountDisplay: firstRail.amountDisplay,
          payTo: firstRail.payTo,
          payer: 'dry-run-preview',
          txHash: 'dry-run-no-settlement',
          settlementMode: svc.settlementMode,
          dryRun: true,
          outputContentType: execResult.contentType,
          outputSha256,
          artifactUrl,
          deliveredAt: new Date().toISOString(),
        };
        json({
          ok: true,
          dryRun: true,
          quote,
          output: {
            contentType: execResult.contentType,
            text: execResult.contentType.startsWith('image/') ? undefined : execResult.text,
            artifactUrl,
            sha256: outputSha256,
            providerUsed: execResult.providerUsed,
            modelUsed: execResult.modelUsed,
            liveModelExecuted: execResult.liveModelExecuted,
          },
          deliveryReceipt: previewReceipt,
        });
        return true;
      }

      // Live x402-gated invocation: accept PAYMENT-SIGNATURE / X-PAYMENT OR client-known pre-payment
      // `x-payment-identifier` recovery when the buyer lost the initial response (no txHash/orderId yet).
      const rawPaymentHeader =
        (typeof req.headers['payment-signature'] === 'string' ? req.headers['payment-signature'] : '') ||
        (typeof req.headers['x-payment'] === 'string' ? req.headers['x-payment'] : '');
      const headerPaymentIdentifier =
        typeof req.headers['x-payment-identifier'] === 'string' ? req.headers['x-payment-identifier'].trim() : '';
      const isExplicitRecoveryReq = String(req.headers['x-agent-os-recovery'] || '').trim() === '1';

      type VerifiedRecoveryPrincipal =
        | { kind: 'owner_session'; identityRef: string }
        | { kind: 'paired_device'; ownerDid: string; budgetId: string; payerAddress: string; network: string }
        | { kind: 'concordium_proof'; payer: string; network: 'ccd:mainnet' | 'ccd:testnet'; verifiedRef: string };

      type EntitlementResult =
        | { entitled: false }
        | { entitled: true; boundOwnerDid?: string; boundOrderId?: string };

      const extractConcordiumDidParts = (
        did: string,
      ): { network: 'ccd:mainnet' | 'ccd:testnet'; address: string } | null => {
        const m = /^did:ccd:(mainnet|testnet):([1-9A-HJ-NP-Za-km-z]{40,60})$/.exec(did.trim());
        if (!m) return null;
        return { network: m[1] === 'testnet' ? 'ccd:testnet' : 'ccd:mainnet', address: m[2] };
      };

      /**
       * Chain-aware address/identity comparison with strict Concordium DID network provenance:
       *  - Concordium & Solana Base58 addresses are compared CASE-SENSITIVELY.
       *  - Matching a Concordium wallet DID (`did:ccd:<net>:<Base58>`) against a bare Base58 address
       *    REQUIRES `network` to match `<net>` (`ccd:mainnet` vs `ccd:testnet`) — never crossing chains!
       *  - EVM hex addresses (`eip155:*` or `0x...`) are compared case-insensitively.
       */
      const matchesChainAddress = (a?: string, b?: string, network?: string): boolean => {
        const x = (a || '').trim();
        const y = (b || '').trim();
        if (!x || !y) return false;
        const canonNet = network ? normalizeMerchantChain(network) : '';
        const isEvm =
          canonNet.startsWith('eip155:') ||
          /^0x[0-9a-f]{40}$/i.test(x) ||
          /^0x[0-9a-f]{40}$/i.test(y);
        if (isEvm) {
          const xl = x.toLowerCase();
          const yl = y.toLowerCase();
          return xl === yl || xl.endsWith(`:${yl}`) || yl.endsWith(`:${xl}`);
        }
        if (x === y) return true;
        const xDid = extractConcordiumDidParts(x);
        const yDid = extractConcordiumDidParts(y);
        if (xDid && !yDid) {
          return Boolean(canonNet && xDid.network === canonNet && xDid.address === y);
        }
        if (yDid && !xDid) {
          return Boolean(canonNet && yDid.network === canonNet && yDid.address === x);
        }
        return false;
      };

      const resolveBearerPrincipal = (): VerifiedRecoveryPrincipal | null => {
        const bearerTok = extractBearerToken(req);
        if (!bearerTok) return null;
        const ownerSess = validateSessionToken(bearerTok, 'seller-studio');
        if (ownerSess) {
          return { kind: 'owner_session', identityRef: ownerSess.identityRef };
        }
        const pairedDev = devicePairingStore ? devicePairingStore.authenticateDeviceToken(bearerTok) : null;
        if (pairedDev) {
          return {
            kind: 'paired_device',
            ownerDid: pairedDev.ownerDid,
            budgetId: pairedDev.budgetId,
            payerAddress: pairedDev.payerAddress,
            network: pairedDev.network,
          };
        }
        return null;
      };

      /** Lookup-only index key derived from a verified principal — NEVER used as final entitlement! */
      const principalLookupScope = (p: VerifiedRecoveryPrincipal): string => {
        switch (p.kind) {
          case 'owner_session':
            return p.identityRef;
          case 'paired_device':
            return p.ownerDid || p.payerAddress;
          case 'concordium_proof':
            return p.payer;
        }
      };

      /**
       * Single authoritative final-entitlement resolver separating lookup scope from authorization:
       *  - `owner_session`: authorized for exact `ownerDid`, network-pinned Concordium DID / exact chain address,
       *    or verified `OrderEngine` dedicated-wallet delegation (returning verified `boundOwnerDid` & `boundOrderId`).
       *  - `paired_device`: MUST match exact `ownerDid` AND candidate's own authoritative `budgetId` (never bypassed
       *    by owner scope or by a caller-supplied sibling order's budget!).
       *  - `concordium_proof`: MUST match BOTH exact Base58 payer AND verified Concordium network (`ccd:mainnet` | `ccd:testnet`).
       */
      const evaluatePrincipalEntitlement = (
        principal: VerifiedRecoveryPrincipal,
        rec: {
          ownerDid?: string;
          orderId?: string;
          payer?: string;
          network?: string;
          txHash?: string;
        },
      ): EntitlementResult => {
        const recNet = rec.network ? normalizeMerchantChain(rec.network) : '';
        if (principal.kind === 'owner_session') {
          if (rec.ownerDid) {
            return principal.identityRef === rec.ownerDid
              ? { entitled: true, boundOwnerDid: rec.ownerDid, boundOrderId: rec.orderId }
              : { entitled: false };
          }
          if (rec.payer && matchesChainAddress(principal.identityRef, rec.payer, recNet)) {
            return { entitled: true };
          }
          if (orderEngine && rec.orderId) {
            const boundOrd = orderEngine.getOrderStatus(rec.orderId, principal.identityRef);
            const ordNet = boundOrd?.quote?.network ? normalizeMerchantChain(boundOrd.quote.network) : '';
            if (
              boundOrd &&
              boundOrd.ownerDid === principal.identityRef &&
              (!recNet || !ordNet || ordNet === recNet) &&
              (!rec.payer || matchesChainAddress(boundOrd.payerAddress, rec.payer, recNet || ordNet)) &&
              (!rec.txHash ||
                boundOrd.settlement?.txHash?.toLowerCase() === rec.txHash.toLowerCase() ||
                boundOrd.submissionAttempt?.txHash?.toLowerCase() === rec.txHash.toLowerCase())
            ) {
              return { entitled: true, boundOwnerDid: boundOrd.ownerDid, boundOrderId: boundOrd.orderId };
            }
          }
          return { entitled: false };
        }
        if (principal.kind === 'paired_device') {
          if (rec.ownerDid) {
            if (principal.ownerDid !== rec.ownerDid) return { entitled: false };
            if (rec.orderId) {
              if (!orderEngine) return { entitled: false };
              const boundOrd = orderEngine.getOrderStatus(rec.orderId);
              if (!boundOrd || boundOrd.ownerDid !== principal.ownerDid || boundOrd.budgetId !== principal.budgetId) {
                return { entitled: false };
              }
              return { entitled: true, boundOwnerDid: boundOrd.ownerDid, boundOrderId: boundOrd.orderId };
            }
            return rec.payer && matchesChainAddress(principal.payerAddress, rec.payer, recNet)
              ? { entitled: true, boundOwnerDid: principal.ownerDid }
              : { entitled: false };
          }
          if (!rec.payer || !matchesChainAddress(principal.payerAddress, rec.payer, recNet)) {
            return { entitled: false };
          }
          if (recNet && principal.network && normalizeMerchantChain(principal.network) !== recNet) {
            return { entitled: false };
          }
          if (rec.orderId && orderEngine) {
            const boundOrd = orderEngine.getOrderStatus(rec.orderId);
            const ordNet = boundOrd?.quote?.network ? normalizeMerchantChain(boundOrd.quote.network) : '';
            if (
              !boundOrd ||
              boundOrd.ownerDid !== principal.ownerDid ||
              boundOrd.budgetId !== principal.budgetId ||
              (recNet && ordNet && ordNet !== recNet) ||
              (rec.txHash &&
                boundOrd.settlement?.txHash?.toLowerCase() !== rec.txHash.toLowerCase() &&
                boundOrd.submissionAttempt?.txHash?.toLowerCase() !== rec.txHash.toLowerCase())
            ) {
              return { entitled: false };
            }
            return { entitled: true, boundOwnerDid: boundOrd.ownerDid, boundOrderId: boundOrd.orderId };
          }
          return { entitled: true };
        }
        // `concordium_proof`: enforce verified Concordium network provenance AND exact Base58 payer!
        if (recNet !== principal.network) return { entitled: false };
        if (!rec.payer || rec.payer.trim() !== principal.payer) return { entitled: false };
        if (rec.ownerDid && !matchesChainAddress(rec.ownerDid, principal.payer, principal.network)) {
          return { entitled: false };
        }
        return { entitled: true };
      };

      const isPrincipalEntitledToRecord = (
        principal: VerifiedRecoveryPrincipal,
        rec: {
          ownerDid?: string;
          orderId?: string;
          payer?: string;
          network?: string;
          txHash?: string;
        },
      ): boolean => evaluatePrincipalEntitlement(principal, rec).entitled;

      const checkRecoveryRecordReferencesMatch = (
        rec: {
          ownerDid?: string;
          orderId?: string;
          txHash?: string;
          txEventIndex?: number;
          paymentIdentifier?: string;
          network?: string;
        },
        supplied: {
          ownerDid?: string;
          orderId?: string;
          txHash?: string;
          txEventIndex?: number;
          paymentIdentifier?: string;
          network?: string;
        },
      ): { ok: true } | { ok: false; reason: string } => {
        if (supplied.ownerDid && rec.ownerDid && rec.ownerDid !== supplied.ownerDid) {
          return { ok: false, reason: 'Supplied owner does not match stored purchase owner.' };
        }
        if (supplied.network && rec.network) {
          const suppliedCanonNet = normalizeMerchantChain(supplied.network);
          const recCanonNet = normalizeMerchantChain(rec.network);
          if (suppliedCanonNet !== recCanonNet) {
            return {
              ok: false,
              reason: `Supplied network "${suppliedCanonNet}" does not match stored purchase network "${recCanonNet}".`,
            };
          }
        }
        if (supplied.orderId && rec.orderId && rec.orderId !== supplied.orderId) {
          return { ok: false, reason: 'Supplied orderId does not match stored purchase orderId.' };
        }
        if (supplied.txHash && rec.txHash) {
          const net = rec.network || supplied.network;
          if (normalizeX402TxHashForChain(net, supplied.txHash) !== normalizeX402TxHashForChain(net, rec.txHash)) {
            return { ok: false, reason: 'Supplied txHash/settlement reference does not match stored purchase.' };
          }
        }
        if (
          supplied.txEventIndex !== undefined &&
          rec.txEventIndex !== undefined &&
          supplied.txEventIndex !== rec.txEventIndex
        ) {
          return { ok: false, reason: 'Supplied txEventIndex does not match stored purchase event index.' };
        }
        if (
          supplied.paymentIdentifier &&
          rec.paymentIdentifier &&
          supplied.paymentIdentifier !== rec.paymentIdentifier
        ) {
          return { ok: false, reason: 'Supplied paymentIdentifier does not match stored purchase operation ID.' };
        }
        return { ok: true };
      };

      const verifyRecoveryRequestDigestMatches = (
        stored: { requestDigest?: string; originalInput?: Record<string, unknown> },
        suppliedInput: Record<string, unknown>,
      ):
        | { ok: true }
        | {
            ok: false;
            code: 'request_terms_mismatch' | 'legacy_request_digest_unavailable';
            error: string;
            expectedRequestDigest?: string;
            suppliedRequestDigest?: string;
          } => {
        // Empty `{}` (or empty-body) is a pure status/artifact recovery poll; always permitted for
        // authorized buyers, including pre-644 legacy paid orders without stored digests.
        if (Object.keys(suppliedInput).length === 0) return { ok: true };
        const expectedRequestDigest =
          stored.requestDigest ??
          (stored.originalInput ? computeCanonicalX402RequestDigest(stored.originalInput) : undefined);
        if (!expectedRequestDigest) {
          return {
            ok: false,
            code: 'legacy_request_digest_unavailable',
            error:
              'This legacy paid order has no stored canonical request digest; submit an empty {} body to retrieve the previously paid result rather than new non-empty request terms.',
          };
        }
        const suppliedRequestDigest = computeCanonicalX402RequestDigest(suppliedInput);
        if (suppliedRequestDigest !== expectedRequestDigest) {
          return {
            ok: false,
            code: 'request_terms_mismatch',
            error: 'Recovery request body does not match the canonical request digest originally bound to this payment.',
            expectedRequestDigest,
            suppliedRequestDigest,
          };
        }
        return { ok: true };
      };

      const replyRequestTermsMismatch = (check: {
        code: 'request_terms_mismatch' | 'legacy_request_digest_unavailable';
        error: string;
        expectedRequestDigest?: string;
        suppliedRequestDigest?: string;
      }): true => {
        json(
          {
            ok: false,
            code: check.code,
            error: check.error,
            ...(check.expectedRequestDigest ? { expectedRequestDigest: check.expectedRequestDigest } : {}),
            ...(check.suppliedRequestDigest ? { suppliedRequestDigest: check.suppliedRequestDigest } : {}),
          },
          409,
        );
        return true;
      };

      const replyOpaqueRecoveryNotFound = (): true => {
        json(
          {
            ok: false,
            code: 'RECOVERY_PAYMENT_NOT_FOUND',
            error: 'No matching paid order found for the authenticated buyer.',
          },
          404,
        );
        return true;
      };

      const replyRecoveryAuthRequired = (): true => {
        json(
          {
            ok: false,
            code: 'RECOVERY_OWNERSHIP_PROOF_REQUIRED',
            error: 'Private delivery recovery requires verified buyer ownership.',
          },
          401,
        );
        return true;
      };

      /**
       * Verifies a Concordium buyer recovery signature INDEPENDENTLY of stored records so
       * `x-agent-os-recovery-proof` can never trigger conditional external verification or act as an
       * existence oracle against `x402Store`! Preserves the verified network (`ccd:mainnet` | `ccd:testnet`)
       * in the returned typed principal and rejects unsupported network values instead of defaulting them.
       */
      const verifyIndependentRecoveryProof = async (opts: {
        claimedPayer?: string;
        paymentIdentifier?: string;
        txHash?: string;
        network?: string;
      }): Promise<{ verified: true; principal: Extract<VerifiedRecoveryPrincipal, { kind: 'concordium_proof' }> } | { verified: false }> => {
        const recoverySigRaw = String(req.headers['x-agent-os-recovery-proof'] || '').trim();
        if (!recoverySigRaw || !accountInfoSource) return { verified: false };
        let parsedEnvelope: unknown;
        try {
          parsedEnvelope = recoverySigRaw.startsWith('{') ? JSON.parse(recoverySigRaw) : recoverySigRaw;
        } catch {
          return { verified: false };
        }
        const envObj =
          parsedEnvelope && typeof parsedEnvelope === 'object' && !Array.isArray(parsedEnvelope)
            ? (parsedEnvelope as Record<string, unknown>)
            : null;
        const headerPayer = String(req.headers['x-agent-os-recovery-payer'] || '').trim();
        const envelopePayer = typeof envObj?.account === 'string' ? envObj.account.trim() : '';
        const payer = (opts.claimedPayer || envelopePayer || headerPayer).trim();
        if (!payer) return { verified: false };
        // Exact Base58 comparison for Concordium accounts (never fold case!).
        if (opts.claimedPayer && envelopePayer && opts.claimedPayer.trim() !== envelopePayer) {
          return { verified: false };
        }
        const rawSig = envObj && 'signature' in envObj ? envObj.signature : parsedEnvelope;
        const headerNet = String(req.headers['x-agent-os-recovery-network'] || '').trim();
        const defaultCcdNet = svc?.paymentRails.find((r) => {
          const c = normalizeMerchantChain(r.chain);
          return c === 'ccd:mainnet' || c === 'ccd:testnet';
        })?.chain;
        const suppliedNetRaw = (opts.network || headerNet || defaultCcdNet || '').trim();
        const canonicalNet = suppliedNetRaw ? normalizeMerchantChain(suppliedNetRaw) : '';
        if (canonicalNet !== 'ccd:mainnet' && canonicalNet !== 'ccd:testnet') {
          return { verified: false };
        }
        const net: 'mainnet' | 'testnet' = canonicalNet === 'ccd:testnet' ? 'testnet' : 'mainnet';
        const refs = [...new Set([opts.paymentIdentifier, opts.txHash].map((r) => (r || '').trim().toLowerCase()).filter(Boolean))];
        for (const bindRef of refs) {
          try {
            const recMsg = `agent-os-x402-recover-v1:${effectiveSlug}:${bindRef}:${payer}`;
            const ok = await verifyAccountSignatureFresh(recMsg, payer, rawSig as any, net, accountInfoSource);
            if (ok) {
              return {
                verified: true,
                principal: {
                  kind: 'concordium_proof',
                  payer,
                  network: canonicalNet,
                  verifiedRef: bindRef,
                },
              };
            }
          } catch {
            // try next bindRef if any
          }
        }
        return { verified: false };
      };

      // Sync multi-worker durable marketplace store before resolving recovery or consuming payments.
      x402Store.syncFromDisk();

      /**
       * Shared fulfilled-order recovery responder.
       * For private file deliverables (`rec.privateArtifactId`), verifies that the artifact bytes
       * currently exist on disk/store and match the immutable receipt's `outputSha256` BEFORE
       * issuing a fresh private access token. If bytes are missing or corrupted, fails closed with
       * HTTP 202 `reconciliationRequired: true` (preserving the settled payment without charging
       * again, invoking any provider, or granting automatic refund eligibility). Genuinely
       * inline-only results (no `privateArtifactId`) return HTTP 200 without requiring a file.
       */
      const replyFulfilledRecovery = (
        rec: NonNullable<ReturnType<typeof x402Store.getFulfilledOrder>>,
        opts?: { paymentIdentifier?: string },
      ): true => {
        const effectivePaymentId = opts?.paymentIdentifier ?? rec.paymentIdentifier;
        let recoveredUrl: string | undefined;
        let recoveredToken: string | undefined;
        let recoveredExpiresAt: string | undefined;
        let verifiedSha256 = rec.sha256;
        if (rec.privateArtifactId) {
          const receiptSha = String(rec.receipt?.outputSha256 || '').trim().toLowerCase();
          const recordSha = String(rec.sha256 || '').trim().toLowerCase();
          const shaConsistent =
            /^[0-9a-f]{64}$/.test(receiptSha) &&
            /^[0-9a-f]{64}$/.test(recordSha) &&
            receiptSha === recordSha;
          const reissued = shaConsistent
            ? x402Store.reissuePrivateArtifactAccessToken(rec.privateArtifactId, undefined, {
                expectedSha256: receiptSha,
              })
            : null;
          if (!reissued) {
            json(
              {
                ok: false,
                dryRun: false,
                recoveredExisting: false,
                reconciliationRequired: true,
                artifactIntegrityFailure: true,
                refundEligible: false,
                code: 'ARTIFACT_RECOVERY_REQUIRED',
                ...(effectivePaymentId ? { paymentIdentifier: effectivePaymentId } : {}),
                orderRef: rec.orderRef,
                deliveryReceipt: rec.receipt,
                error:
                  'Settled payment receipt exists, but the private artifact file is missing or its SHA-256 does not match the immutable receipt. Restore the original artifact or perform operator reconciliation; no new payment or provider dispatch was triggered.',
              },
              202,
            );
            return true;
          }
          recoveredToken = reissued.accessToken;
          recoveredExpiresAt = reissued.artifact.accessExpiresAt;
          recoveredUrl = `${publicOrigin}/x402/artifacts/${reissued.artifact.id}`;
          verifiedSha256 = reissued.artifact.sha256;
        }
        json(
          {
            ok: true,
            dryRun: false,
            recoveredExisting: true,
            ...(effectivePaymentId ? { paymentIdentifier: effectivePaymentId } : {}),
            orderRef: rec.orderRef,
            output: {
              contentType: rec.contentType,
              text: rec.text,
              artifactId: rec.privateArtifactId,
              isPrivate: true,
              artifactUrl: recoveredUrl,
              privateArtifactId: rec.privateArtifactId,
              privateAccessToken: recoveredToken,
              privateDelivery: true,
              sha256: verifiedSha256,
              delivery: rec.privateArtifactId
                ? {
                    isPrivate: true,
                    artifactId: rec.privateArtifactId,
                    sha256: verifiedSha256,
                    contentType: rec.contentType,
                    retrievalPath: `/x402/artifacts/${rec.privateArtifactId}`,
                    authMethod: 'Authorization: Bearer <privateAccessToken>',
                    expiresAt: recoveredExpiresAt,
                  }
                : undefined,
              providerUsed: rec.providerUsed,
              modelUsed: rec.modelUsed,
              liveModelExecuted: rec.liveModelExecuted,
            },
            deliveryReceipt: rec.receipt,
          },
          200,
        );
        return true;
      };

      const headerIdempotencyKey =
        typeof req.headers['x-idempotency-key'] === 'string' ? req.headers['x-idempotency-key'].trim() : '';
      const headerProviderJobId =
        typeof req.headers['x-provider-job-id'] === 'string' ? req.headers['x-provider-job-id'].trim() : '';

      let parsedPayment: X402ParsedPaymentHeader | null = null;
      if (!rawPaymentHeader && isExplicitRecoveryReq && headerPaymentIdentifier) {
        // Oracle-free identifier-only recovery lookup:
        // 1. Authenticate a typed principal (owner_session, paired_device, or network-pinned concordium_proof)
        //    BEFORE consulting `x402Store` so unauthenticated & bogus-proof probes get identical 401 with zero
        //    store lookups and zero conditional external signature verification!
        // 2. Use `principalLookupScope` ONLY to locate candidate records; enforce full typed entitlement
        //    (`isPrincipalEntitledToRecord` — including paired-device `budgetId` and Concordium proof `network`!)
        //    BEFORE any request-digest check or private artifact reissue. Unauthorized & absent both return 404.
        let verifiedPrincipal = resolveBearerPrincipal();
        if (!verifiedPrincipal) {
          const proofCheck = await verifyIndependentRecoveryProof({
            paymentIdentifier: headerPaymentIdentifier,
          });
          if (proofCheck.verified) {
            verifiedPrincipal = proofCheck.principal;
          }
        }
        if (!verifiedPrincipal) {
          return replyRecoveryAuthRequired();
        }
        const lookupScope = principalLookupScope(verifiedPrincipal);
        const fulfilledById = x402Store.getFulfilledOrder(effectiveSlug, {
          paymentIdentifier: headerPaymentIdentifier,
          ownerScope: lookupScope,
        });
        if (fulfilledById) {
          const entitled = isPrincipalEntitledToRecord(verifiedPrincipal, {
            ownerDid: fulfilledById.ownerDid,
            orderId: fulfilledById.orderId,
            payer: fulfilledById.payer,
            network: fulfilledById.receipt.network,
            txHash: fulfilledById.txHash,
          });
          if (!entitled) {
            return replyOpaqueRecoveryNotFound();
          }
          const digestCheck = verifyRecoveryRequestDigestMatches(fulfilledById, input);
          if (!digestCheck.ok) {
            return replyRequestTermsMismatch(digestCheck);
          }
          return replyFulfilledRecovery(fulfilledById, { paymentIdentifier: headerPaymentIdentifier });
        }
        const pendingById = x402Store.getPendingDeliveryByLookup(effectiveSlug, {
          paymentIdentifier: headerPaymentIdentifier,
          ownerScope: lookupScope,
        });
        if (!pendingById) {
          return replyOpaqueRecoveryNotFound();
        }
        const pendingEntitled = isPrincipalEntitledToRecord(verifiedPrincipal, {
          ownerDid: pendingById.ownerDid,
          orderId: pendingById.orderId,
          payer: pendingById.payer,
          network: pendingById.network ?? pendingById.paidRail?.chain,
          txHash: pendingById.txHash,
        });
        if (!pendingEntitled) {
          return replyOpaqueRecoveryNotFound();
        }
        const pendingDigestCheck = verifyRecoveryRequestDigestMatches(pendingById, input);
        if (!pendingDigestCheck.ok) {
          return replyRequestTermsMismatch(pendingDigestCheck);
        }
        // A read-only history check must never re-enter provider dispatch.
        if (url.searchParams.get('statusOnly') === '1') {
          json({ ok: false, code: 'DELIVERY_DELAYED_HOLD', paymentStatus: 'finalized',
            deliveryStatus: 'delayed_hold', recoveryStatus: 'delayed_hold',
            supportReference: `HOLD-${headerPaymentIdentifier.slice(0, 12).toUpperCase()}` }, 202);
          return true;
        }
        // Preserve reconciliation / refund path for paid pending deliveries when the listing is
        // quarantined, deleted, or its publisher is suspended (or moderation store is unavailable),
        // without re-dispatching to the provider or admitting any new payment.
        const idPendingPubMod = svc && moderationStore ? moderationStore.checkPublisher(svc.publisherDid) : { suspended: false, unavailable: false };
        if (!svc || svc.status === 'quarantined' || idPendingPubMod.suspended || idPendingPubMod.unavailable) {
          json(
            {
              ok: false,
              pendingDelivery: true,
              reconciliationRequired: true,
              refundEligible: false,
              ...(!svc || svc.status === 'quarantined' ? { quarantined: true } : {}),
              code:
                !svc || svc.status === 'quarantined'
                  ? X402_MERCHANT_ERROR_CODES.SERVICE_QUARANTINED
                  : idPendingPubMod.unavailable
                    ? X402_MERCHANT_ERROR_CODES.MODERATION_STORE_UNAVAILABLE
                    : 'SERVICE_UNAVAILABLE',
              paymentIdentifier: pendingById.paymentIdentifier ?? headerPaymentIdentifier,
              orderId: pendingById.orderId,
              txHash: pendingById.txHash,
              error:
                'This service is currently unavailable; your paid pending order is preserved for operator reconciliation without further provider dispatch.',
            },
            202,
          );
          return true;
        }
        parsedPayment = {
          paymentId: pendingById.paymentId,
          paymentIdentifier: pendingById.paymentIdentifier ?? headerPaymentIdentifier,
          txEventIndex: pendingById.txEventIndex,
          network: pendingById.paidRail?.chain || pendingById.network || svc.paymentRails[0]?.chain || 'ccd:mainnet',
          asset: pendingById.paidRail?.asset || pendingById.asset || svc.paymentRails[0]?.asset || 'CCD',
          payTo: pendingById.paidRail?.payTo || svc.paymentRails[0]?.payTo || '',
          amountDisplay: pendingById.paidRail?.amountDisplay || pendingById.amountDisplay || '0',
          payer: pendingById.payer,
          txHash: pendingById.txHash,
          settlementKind:
            pendingById.settlementKind === 'hosted_allowance_payable' ? 'hosted_allowance_payable' : 'direct_onchain',
          orderId: pendingById.orderId,
          internalPaymentId: pendingById.internalPaymentId,
        };
      } else if (!rawPaymentHeader) {
        if (!svc) {
          json({ ok: false, error: `${X402_MERCHANT_ERROR_CODES.SERVICE_NOT_FOUND}: Unknown x402 service "${slug}".` }, 404);
          return true;
        }
        let quote;
        try {
          quote = x402Store.buildHttp402Quote(svc.slug, publicOrigin);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes(X402_MERCHANT_ERROR_CODES.MODERATION_STORE_UNAVAILABLE)) {
            json({ ok: false, code: X402_MERCHANT_ERROR_CODES.MODERATION_STORE_UNAVAILABLE, error: msg }, 503);
            return true;
          }
          if (msg.includes(X402_MERCHANT_ERROR_CODES.PUBLISHER_SUSPENDED)) {
            json({ ok: false, code: 'SERVICE_UNAVAILABLE', error: `Service "${svc.slug}" is currently unavailable.` }, 410);
            return true;
          }
          const status =
            msg.includes(X402_MERCHANT_ERROR_CODES.SERVICE_QUARANTINED) ||
            msg.includes(X402_MERCHANT_ERROR_CODES.SERVICE_RETIRED)
              ? 410
              : 400;
          json({ ok: false, error: msg }, status);
          return true;
        }
        res.writeHead(402, {
          'content-type': 'application/json; charset=utf-8',
          'access-control-allow-origin': '*',
          'x-payment-protocol': 'x402/v2',
        });
        res.end(
          JSON.stringify({
            ok: false,
            code: X402_MERCHANT_ERROR_CODES.PAYMENT_REQUIRED,
            message: 'HTTP 402 Payment Required. Submit a signed PAYMENT-SIGNATURE or X-PAYMENT header matching one of accepts[], or pass ?dryRun=1 for a free preview.',
            ...quote,
          }),
        );
        return true;
      } else {
        parsedPayment = parseX402PaymentHeader(rawPaymentHeader);
        if (parsedPayment?.paymentIdentifierConflict) {
          json(
            {
              ok: false,
              code: isExplicitRecoveryReq ? 'RECOVERY_REFERENCE_MISMATCH' : X402_MERCHANT_ERROR_CODES.PAYMENT_INVALID,
              error: parsedPayment.paymentIdentifierConflictDetail || 'Conflicting payment identifiers supplied in payment header.',
            },
            isExplicitRecoveryReq ? 403 : 400,
          );
          return true;
        }
        if (parsedPayment && headerPaymentIdentifier) {
          if (parsedPayment.paymentIdentifier && parsedPayment.paymentIdentifier !== headerPaymentIdentifier) {
            json(
              {
                ok: false,
                code: isExplicitRecoveryReq ? 'RECOVERY_REFERENCE_MISMATCH' : X402_MERCHANT_ERROR_CODES.PAYMENT_INVALID,
                error: `Supplied x-payment-identifier header ("${headerPaymentIdentifier}") disagrees with payment header identifier ("${parsedPayment.paymentIdentifier}").`,
              },
              isExplicitRecoveryReq ? 403 : 400,
            );
            return true;
          }
          if (!parsedPayment.paymentIdentifier) {
            parsedPayment.paymentIdentifier = headerPaymentIdentifier;
          }
        }
      }
      if (!parsedPayment) {
        json(
          {
            ok: false,
            code: X402_MERCHANT_ERROR_CODES.PAYMENT_INVALID,
            error: 'Could not parse PAYMENT-SIGNATURE / X-PAYMENT JSON or base64 payload.',
          },
          402,
        );
        return true;
      }
      // Moderated listing (quarantined, deleted, suspended publisher, or unavailable moderation store) gate:
      // 1. If this is an explicit buyer recovery request (`x-agent-os-recovery: 1`) carrying a payment header
      //    (`X-PAYMENT` or `PAYMENT-SIGNATURE`, as sent by first-party hosted workers and dedicated Launch wallets),
      //    run a strictly read-only recovery check BEFORE blocking new execution: authenticate, enforce ownership &
      //    budget entitlement, validate every supplied reference/network/settlement binding and non-empty request
      //    digest against durable purchase evidence, and either reissue private artifact access (200) or pause for
      //    reconciliation (202). NEVER fall through to payment admission, key resolution, or provider dispatch!
      // 2. For all non-recovery invocations on moderated/unavailable services, fail closed with 404/410/503.
      // Sprint 37.7.1: Fail closed before charge if buyer's quoted revision or disclosureDigest is stale.
      if (!isExplicitRecoveryReq && svc) {
        const expRevRaw = body.expectedRevision ?? req.headers['x-agent-os-expected-revision'];
        const expDigestRaw = body.expectedDisclosureDigest ?? req.headers['x-agent-os-expected-digest'];
        const expectedRevision =
          typeof expRevRaw === 'number' && Number.isInteger(expRevRaw)
            ? expRevRaw
            : typeof expRevRaw === 'string' && /^\d+$/.test(expRevRaw.trim())
              ? Number(expRevRaw.trim())
              : undefined;
        const expectedDisclosureDigest = typeof expDigestRaw === 'string' ? expDigestRaw.trim() : undefined;
        if ((expRevRaw !== undefined && (!Number.isSafeInteger(expectedRevision) || !expectedRevision)) ||
            (expDigestRaw !== undefined && !expectedDisclosureDigest) ||
            (svc.promotedJob && parsedPayment.settlementKind !== 'hosted_allowance_payable' && (!expectedRevision || !expectedDisclosureDigest))) {
          json({ ok: false, code: 'QUOTE_REVISION_MISMATCH', error: 'Supply the exact listing revision and disclosure digest.' }, 409);
          return true;
        }
        if (expectedRevision !== undefined || expectedDisclosureDigest) {
          const check = x402Store.verifyQuoteMatchesListingRevision(svc.slug, {
            expectedRevision,
            expectedDisclosureDigest,
          });
          if (!check.ok) {
            json({ ok: false, code: check.code, error: check.error }, check.code === X402_MERCHANT_ERROR_CODES.QUOTE_REVISION_MISMATCH ? 409 : 410);
            return true;
          }
        }
      }
      const payPubMod = svc && moderationStore ? moderationStore.checkPublisher(svc.publisherDid) : { suspended: false, unavailable: false };
      const payOfferMod =
        svc && moderationStore && !payPubMod.suspended && !payPubMod.unavailable
          ? moderationStore.isOfferApprovedForListing(
            svc.publisherDid,
            'service',
            svc.slug,
            svc.revision ?? 1,
            svc.listingId,
            computeX402ServiceTermsDigest(svc),
          )
          : { allowed: true, unavailable: false };
      const payModBlocked = payPubMod.suspended || payPubMod.unavailable || payOfferMod.unavailable || !payOfferMod.allowed;
      if (!svc || svc.status !== 'active' || svc.lifecycleState === 'retired' || !x402Store.isPromotionCurrent(svc) || payModBlocked) {
        if (isExplicitRecoveryReq) {
          const effPayId = parsedPayment.paymentIdentifier || headerPaymentIdentifier || undefined;
          const isHostedMod = parsedPayment.settlementKind === 'hosted_allowance_payable';
          const effTxHash = isHostedMod
            ? (parsedPayment.internalPaymentId ? `hosted:${parsedPayment.internalPaymentId}` : undefined)
            : (parsedPayment.txHash
                ? normalizeX402TxHashForChain(parsedPayment.network || '', parsedPayment.txHash)
                : undefined);

          let verifiedPrincipal = resolveBearerPrincipal();
          if (!verifiedPrincipal && !isHostedMod) {
            const proofCheck = await verifyIndependentRecoveryProof({
              paymentIdentifier: effPayId,
              txHash: parsedPayment.txHash,
              claimedPayer: parsedPayment.payer,
              network: parsedPayment.network,
            });
            if (proofCheck.verified) {
              verifiedPrincipal = proofCheck.principal;
            }
          }
          if (!verifiedPrincipal) {
            return replyRecoveryAuthRequired();
          }

          if (isHostedMod) {
            if (!parsedPayment.orderId || !parsedPayment.internalPaymentId) {
              return replyOpaqueRecoveryNotFound();
            }
            if (orderEngine) {
              const ord = orderEngine.getOrderStatus(parsedPayment.orderId);
              const hostedOrdValid = Boolean(
                ord &&
                  ord.fundingSource === 'hosted_balance' &&
                  ord.quote.serviceSlug === effectiveSlug &&
                  ord.settlement?.kind === 'hosted_allowance_payable' &&
                  ord.settlement.internalPaymentId === parsedPayment.internalPaymentId,
              );
              if (
                !hostedOrdValid ||
                !isPrincipalEntitledToRecord(verifiedPrincipal, {
                  ownerDid: ord!.ownerDid,
                  orderId: ord!.orderId,
                  network: ord!.quote.network,
                })
              ) {
                return replyOpaqueRecoveryNotFound();
              }
            }
          }

          const lookupScope = principalLookupScope(verifiedPrincipal);
          const moderatedLookup = {
            paymentIdentifier: effPayId,
            txHash: effTxHash,
            txEventIndex: parsedPayment.txEventIndex,
            network: parsedPayment.network || undefined,
            ownerScope: lookupScope,
          };

          const verifySuppliedReferencesMatch = (rec: {
            paymentId?: string;
            paymentIdentifier?: string;
            txHash?: string;
            txEventIndex?: number;
            orderId?: string;
            internalPaymentId?: string;
            network?: string;
            paidRail?: { chain?: string };
            receipt?: { network?: string };
          }): boolean => {
            if (effPayId && rec.paymentIdentifier && effPayId !== rec.paymentIdentifier) return false;
            if (parsedPayment!.paymentId && rec.paymentId && parsedPayment!.paymentId !== rec.paymentId) return false;
            const recNet = rec.network ?? rec.receipt?.network ?? rec.paidRail?.chain;
            if (parsedPayment!.network && recNet && normalizeMerchantChain(parsedPayment!.network) !== normalizeMerchantChain(recNet)) {
              return false;
            }
            if (effTxHash && rec.txHash) {
              const normStoredTx = rec.txHash.startsWith('hosted:')
                ? rec.txHash
                : normalizeX402TxHashForChain(recNet || parsedPayment!.network || '', rec.txHash);
              if (effTxHash !== normStoredTx) return false;
            }
            if (
              typeof parsedPayment!.txEventIndex === 'number' &&
              typeof rec.txEventIndex === 'number' &&
              parsedPayment!.txEventIndex !== rec.txEventIndex
            ) {
              return false;
            }
            if (parsedPayment!.orderId && rec.orderId && parsedPayment!.orderId !== rec.orderId) return false;
            if (
              parsedPayment!.internalPaymentId &&
              rec.internalPaymentId &&
              parsedPayment!.internalPaymentId !== rec.internalPaymentId
            ) {
              return false;
            }
            return true;
          };

          const fulfilledMod = x402Store.getFulfilledOrder(effectiveSlug, moderatedLookup);
          if (fulfilledMod) {
            const entitled = isPrincipalEntitledToRecord(verifiedPrincipal, {
              ownerDid: fulfilledMod.ownerDid,
              orderId: fulfilledMod.orderId,
              payer: fulfilledMod.payer,
              network: fulfilledMod.receipt?.network,
              txHash: fulfilledMod.txHash,
            });
            if (!entitled) {
              return replyOpaqueRecoveryNotFound();
            }
            if (
              !verifySuppliedReferencesMatch({
                ...fulfilledMod,
                internalPaymentId: fulfilledMod.txHash?.startsWith('hosted:')
                  ? fulfilledMod.txHash.slice('hosted:'.length)
                  : undefined,
              })
            ) {
              json(
                {
                  ok: false,
                  code: 'RECOVERY_REFERENCE_MISMATCH',
                  error: 'Supplied payment recovery reference does not match the recorded fulfilled order.',
                },
                403,
              );
              return true;
            }
            const digestCheck = verifyRecoveryRequestDigestMatches(fulfilledMod, input);
            if (!digestCheck.ok) {
              return replyRequestTermsMismatch(digestCheck);
            }
            return replyFulfilledRecovery(fulfilledMod, { paymentIdentifier: fulfilledMod.paymentIdentifier ?? effPayId });
          }

          const pendingMod = x402Store.getPendingDeliveryByLookup(effectiveSlug, moderatedLookup);
          if (pendingMod) {
            const pendingEntitled = isPrincipalEntitledToRecord(verifiedPrincipal, {
              ownerDid: pendingMod.ownerDid,
              orderId: pendingMod.orderId,
              payer: pendingMod.payer,
              network: pendingMod.network ?? pendingMod.paidRail?.chain,
              txHash: pendingMod.txHash,
            });
            if (!pendingEntitled) {
              return replyOpaqueRecoveryNotFound();
            }
            if (!verifySuppliedReferencesMatch(pendingMod)) {
              json(
                {
                  ok: false,
                  code: 'RECOVERY_REFERENCE_MISMATCH',
                  error: 'Supplied payment recovery reference does not match the recorded pending delivery.',
                },
                403,
              );
              return true;
            }
            const pendingDigestCheck = verifyRecoveryRequestDigestMatches(pendingMod, input);
            if (!pendingDigestCheck.ok) {
              return replyRequestTermsMismatch(pendingDigestCheck);
            }
            json(
              {
                ok: false,
                pendingDelivery: true,
                reconciliationRequired: true,
                refundEligible: false,
                ...(!svc || svc.status === 'quarantined' ? { quarantined: true } : {}),
                code:
                  !svc || svc.status === 'quarantined'
                    ? X402_MERCHANT_ERROR_CODES.SERVICE_QUARANTINED
                    : payPubMod.unavailable
                      ? X402_MERCHANT_ERROR_CODES.MODERATION_STORE_UNAVAILABLE
                      : 'SERVICE_UNAVAILABLE',
                paymentIdentifier: pendingMod.paymentIdentifier ?? effPayId,
                orderId: pendingMod.orderId,
                txHash: pendingMod.txHash,
                error:
                  'This service is currently unavailable; your paid pending order is preserved for operator reconciliation without further provider dispatch.',
              },
              202,
            );
            return true;
          }

          return replyOpaqueRecoveryNotFound();
        }
        if (!svc) {
          json({ ok: false, error: `${X402_MERCHANT_ERROR_CODES.SERVICE_NOT_FOUND}: Unknown x402 service "${slug}".` }, 404);
          return true;
        }
        if (payPubMod.unavailable || payOfferMod.unavailable) {
          json(
            {
              ok: false,
              code: X402_MERCHANT_ERROR_CODES.MODERATION_STORE_UNAVAILABLE,
              error: 'MODERATION_STORE_UNAVAILABLE: Publisher moderation store is unavailable.',
            },
            503,
          );
          return true;
        }
        if ((payPubMod.suspended || !payOfferMod.allowed) && svc.status !== 'quarantined') {
          json(
            {
              ok: false,
              code: 'SERVICE_UNAVAILABLE',
              error: `Service "${svc.slug}" is currently unavailable for new invocations.`,
            },
            410,
          );
          return true;
        }
        json(
          {
            ok: false,
            code: X402_MERCHANT_ERROR_CODES.SERVICE_QUARANTINED,
            error: `${X402_MERCHANT_ERROR_CODES.SERVICE_QUARANTINED}: Service "${svc.slug}" is quarantined and unavailable for new invocations.`,
          },
          410,
        );
        return true;
      }

      // Resolve seller's encrypted Lobby API key BEFORE consuming payment (fail-closed — never charge for an unconfigured service!).
      // Note: Explicit read-only recovery (`x-agent-os-recovery: 1`) of an ALREADY-FULFILLED purchase must still succeed
      // even if the seller's API key is temporarily offline; provider readiness is enforced before any new payment admission
      // or pending provider dispatch!
      const resolvedKey = svc.lobbyId
        ? await resolveProviderKey(store, svc.lobbyId, svc.provider, svc.agentRoleId).catch(() => null)
        : null;
      const hasLiveExecutionBackend =
        (svc.executionMode === 'mcp-tool' && Array.isArray(svc.mcpConnectors) && svc.mcpConnectors.length > 0) ||
        Boolean(resolvedKey?.apiKey);
      if (svc.promotedJob && !isExplicitRecoveryReq) {
        const pin = svc.promotedJob;
        const rev = ctx.jobServicesRuntime?.listRevisions(pin.serviceId).find(r => r.revisionId === pin.revisionId);
        if (!rev || !validateServiceInputAgainstContract(rev.contract, input).ok) {
          json({ ok: false, code: 'JOB_INPUT_INVALID', error: 'Input does not match the tested job contract.' }, 400);
          return true;
        }
      }
      const replyProviderKeyMissing = (): true => {
        json(
          {
            ok: false,
            code: X402_MERCHANT_ERROR_CODES.PROVIDER_KEY_MISSING,
            error: `Service "${svc.slug}" is in Draft / Preview Only mode (no live AI provider key in Lobby or MCP server tool configured yet). No payment was consumed. Use ?dryRun=1 for a free preview.`,
          },
          503,
        );
        return true;
      };
      const replyPendingProviderKeyMissing = (pendingRec: {
        paymentIdentifier?: string;
        orderId?: string;
        txHash?: string;
      }): true => {
        json(
          {
            ok: false,
            pendingDelivery: true,
            retryable: true,
            code: X402_MERCHANT_ERROR_CODES.PROVIDER_KEY_MISSING,
            ...(pendingRec.paymentIdentifier ? { paymentIdentifier: pendingRec.paymentIdentifier } : {}),
            ...(pendingRec.orderId ? { orderId: pendingRec.orderId } : {}),
            ...(pendingRec.txHash ? { txHash: pendingRec.txHash } : {}),
            error: `Service "${svc.slug}" provider key is temporarily unavailable; your paid pending order is preserved for recovery once the seller key is restored without charging again or dispatching to an unconfigured provider.`,
          },
          503,
        );
        return true;
      };
      if (!hasLiveExecutionBackend && !isExplicitRecoveryReq) {
        return replyProviderKeyMissing();
      }

      // 0. Full Buyer ZKP eligibility gate (covers minAge, euResident, AND notInEmbargo/requiredFacts before payment!)
      const reqFacts: string[] = [];
      if (svc.buyerRequirements?.minAge && svc.buyerRequirements.minAge >= 18) reqFacts.push('adult');
      if (svc.buyerRequirements?.euResident) reqFacts.push('eu-residence');
      if (Array.isArray(svc.buyerRequirements?.requiredFacts)) {
        for (const f of svc.buyerRequirements.requiredFacts) {
          if (f && !reqFacts.includes(f)) reqFacts.push(f);
        }
      }
      // Enforce strict ZKP proof header whenever adult/eu-residence is required OR whenever a buyer submits a proof header for verification
      const needsStrictZkpHeader = Boolean(svc.buyerRequirements?.minAge || svc.buyerRequirements?.euResident);
      const buyerProofHdr = String(req.headers['x-concordium-buyer-proof'] || req.headers['concordium-buyer-proof'] || '').trim();
      if (needsStrictZkpHeader || buyerProofHdr) {
        if (!buyerProofHdr) {
          json(
            {
              ok: false,
              code: 'BUYER_PROOF_REQUIRED',
              error: `Service "${svc.slug}" requires verified Concordium Web3 ID buyer proof (${reqFacts.join(', ')}) before paid invocation.`,
              buyerRequirements: svc.buyerRequirements,
            },
            403,
          );
          return true;
        }
        // Parse & verify structured buyer proof envelope covers ALL required facts
        let parsedProof: Record<string, unknown> | null = null;
        try {
          parsedProof = JSON.parse(buyerProofHdr.startsWith('{') ? buyerProofHdr : Buffer.from(buyerProofHdr, 'base64').toString('utf8')) as Record<string, unknown>;
        } catch {
          parsedProof = null;
        }
        const provenFacts = Array.isArray(parsedProof?.provenFacts)
          ? (parsedProof!.provenFacts as unknown[]).map(String)
          : Array.isArray(parsedProof?.facts)
            ? (parsedProof!.facts as unknown[]).map(String)
            : [];
        const hasProofPayload = Boolean(parsedProof && (parsedProof.presentation || parsedProof.proof || parsedProof.verifiablePresentation));
        const missingFacts = reqFacts.filter((f) => !provenFacts.includes(f));
        if (!parsedProof || !hasProofPayload || missingFacts.length > 0) {
          json(
            {
              ok: false,
              code: 'BUYER_PROOF_INVALID',
              error: `Buyer eligibility proof is invalid or missing required facts: [${missingFacts.join(', ')}].`,
              buyerRequirements: svc.buyerRequirements,
            },
            403,
          );
          return true;
        }
      }

      // 1. Support verified server-side Hosted Mainnet Balance settlement (`hosted_allowance_payable`) OR direct on-chain payment!
      const isHostedSettlement =
        parsedPayment.settlementKind === 'hosted_allowance_payable' &&
        Boolean(parsedPayment.orderId && parsedPayment.internalPaymentId && orderEngine);
      let consumed!: {
        rail: (typeof svc.paymentRails)[number];
        paymentId: string;
        txHash: string;
        payer: string;
        paymentIdentifier?: string;
        txEventIndex?: number;
      };
      let verifiedOnChainBlockHash: string | undefined;
      let verifiedOnChainFlag = true;
      let verifiedBuyerRef: string | undefined;
      let executionInput: Record<string, unknown> = input;
      let pendingRecoveryLockKey: string | null = null;
      let recoveredPendingDelivery = false;
      let paidOwnerDid: string | undefined;
      let paidOrderId: string | undefined = parsedPayment.orderId;

      if (isHostedSettlement) {
        const isHostedRecoveryReq = String(req.headers['x-agent-os-recovery'] || '').trim() === '1';
        const hostedBearerTok = extractBearerToken(req);
        const hostedPrincipal = resolveBearerPrincipal();
        // Oracle-free pre-store gate for hosted explicit recovery:
        // Require verified session/device auth BEFORE inspecting `orderEngine` or `x402Store`!
        if (isHostedRecoveryReq && (isProduction() || Boolean(hostedBearerTok)) && !hostedPrincipal) {
          return replyRecoveryAuthRequired();
        }
        const hostedAuthCheck = (targetOwnerDid: string, targetBudgetId?: string): boolean => {
          if (hostedPrincipal?.kind === 'owner_session') {
            return hostedPrincipal.identityRef === targetOwnerDid;
          }
          if (hostedPrincipal?.kind === 'paired_device') {
            return (
              hostedPrincipal.ownerDid === targetOwnerDid &&
              Boolean(targetBudgetId && hostedPrincipal.budgetId === targetBudgetId)
            );
          }
          return !isProduction() && !hostedBearerTok;
        };
        const ord = orderEngine!.getOrderStatus(parsedPayment.orderId!);
        const hostedOrdValid = Boolean(
          ord &&
            ord.fundingSource === 'hosted_balance' &&
            ord.quote.serviceSlug === svc.slug &&
            ord.settlement?.kind === 'hosted_allowance_payable' &&
            ord.settlement.internalPaymentId === parsedPayment.internalPaymentId,
        );
        if (!hostedOrdValid || (isHostedRecoveryReq && !hostedAuthCheck(ord!.ownerDid, ord!.budgetId))) {
          if (isHostedRecoveryReq) {
            // Identical opaque 404 for unknown orderId, mismatched internalPaymentId, and foreign owner!
            return replyOpaqueRecoveryNotFound();
          }
          json(
            {
              ok: false,
              code: X402_MERCHANT_ERROR_CODES.PAYMENT_INVALID,
              error: 'Hosted balance internal payment reference could not be verified against authoritative Spend Control ledger.',
            },
            402,
          );
          return true;
        }
        const verifiedOrd = ord!;
        // A hosted debit already has a server-pinned order. Do not rely on client-supplied fields for it.
        if (!isHostedRecoveryReq && svc.promotedJob &&
            (verifiedOrd.quote.serviceListingId !== svc.listingId ||
             verifiedOrd.quote.serviceTermsDigest !== computeX402ServiceTermsDigest(svc) || !x402Store.isPromotionCurrent(svc))) {
          json({ ok: false, reconciliationRequired: true, code: 'QUOTE_REVISION_MISMATCH',
            error: 'The accepted job changed. Reconcile the original order without dispatching a replacement.' }, 202);
          return true;
        }
        paidOwnerDid = verifiedOrd.ownerDid;
        paidOrderId = verifiedOrd.orderId;
        const matchedRail = svc.paymentRails.find(
          (r) =>
            normalizeMerchantChain(r.chain) === normalizeMerchantChain(parsedPayment.network) &&
            r.asset.toUpperCase() === parsedPayment.asset.toUpperCase(),
        );
        if (!matchedRail) {
          json({ ok: false, code: X402_MERCHANT_ERROR_CODES.PAYMENT_INVALID, error: 'Payment rail not accepted by service.' }, 402);
          return true;
        }
        const syntheticTxKey = `hosted:${parsedPayment.internalPaymentId}`;
        const hostedLookup = {
          paymentIdentifier: parsedPayment.paymentIdentifier,
          txHash: syntheticTxKey,
          network: parsedPayment.network,
          ownerScope: verifiedOrd.ownerDid,
        };

        // Resolve hosted candidates with strict CANDIDATE-BOUND entitlement (checking EACH candidate's
        // OWN authoritative order budget — NEVER `verifiedOrd.budgetId`!), so a paired device probing a
        // foreign-budget alias while holding its own valid order reference gets the exact same response
        // as probing a nonexistent alias (zero cross-budget alias existence oracle!).
        const isEntitledToHostedCandidate = (cand: {
          ownerDid?: string;
          orderId?: string;
          payer?: string;
          network?: string;
          txHash?: string;
        }): boolean => {
          if (hostedPrincipal) {
            return isPrincipalEntitledToRecord(hostedPrincipal, cand);
          }
          if (isProduction() || Boolean(hostedBearerTok)) return false;
          const candOrd = cand.orderId ? orderEngine!.getOrderStatus(cand.orderId) : null;
          const candOwner = cand.ownerDid || candOrd?.ownerDid || verifiedOrd.ownerDid;
          const candBudget = candOrd?.budgetId;
          return hostedAuthCheck(candOwner, candBudget);
        };

        const resolveEntitledHostedFulfilled = () => {
          if (!isHostedRecoveryReq) return undefined;
          if (parsedPayment.paymentIdentifier) {
            const byAlias = x402Store.getFulfilledOrder(svc.slug, {
              paymentIdentifier: parsedPayment.paymentIdentifier,
              ownerScope: verifiedOrd.ownerDid,
            });
            if (
              byAlias &&
              isEntitledToHostedCandidate({
                ownerDid: byAlias.ownerDid,
                orderId: byAlias.orderId,
                payer: byAlias.payer,
                network: byAlias.receipt.network,
                txHash: byAlias.txHash,
              })
            ) {
              return byAlias;
            }
          }
          const byTx = x402Store.getFulfilledOrder(svc.slug, {
            txHash: syntheticTxKey,
            network: parsedPayment.network,
            ownerScope: verifiedOrd.ownerDid,
          });
          if (
            byTx &&
            isEntitledToHostedCandidate({
              ownerDid: byTx.ownerDid,
              orderId: byTx.orderId,
              payer: byTx.payer,
              network: byTx.receipt.network,
              txHash: byTx.txHash,
            })
          ) {
            return byTx;
          }
          return undefined;
        };

        const resolveEntitledHostedPending = () => {
          if (parsedPayment.paymentIdentifier) {
            const byAlias = x402Store.getPendingDeliveryByLookup(svc.slug, {
              paymentIdentifier: parsedPayment.paymentIdentifier,
              ownerScope: verifiedOrd.ownerDid,
            });
            if (
              byAlias &&
              isEntitledToHostedCandidate({
                ownerDid: byAlias.ownerDid,
                orderId: byAlias.orderId,
                payer: byAlias.payer,
                network: byAlias.network ?? byAlias.paidRail?.chain,
                txHash: byAlias.txHash,
              })
            ) {
              return byAlias;
            }
          }
          const byTx = x402Store.getPendingDeliveryByLookup(svc.slug, {
            txHash: syntheticTxKey,
            network: parsedPayment.network,
            ownerScope: verifiedOrd.ownerDid,
          });
          if (
            byTx &&
            isEntitledToHostedCandidate({
              ownerDid: byTx.ownerDid,
              orderId: byTx.orderId,
              payer: byTx.payer,
              network: byTx.network ?? byTx.paidRail?.chain,
              txHash: byTx.txHash,
            })
          ) {
            return byTx;
          }
          return undefined;
        };

        const existingHostedFulfilled = resolveEntitledHostedFulfilled();
        const existingHostedPending = !existingHostedFulfilled ? resolveEntitledHostedPending() : undefined;
        let resumedHostedPending = false;
        if (existingHostedFulfilled) {
          const refCheck = checkRecoveryRecordReferencesMatch(
            {
              ownerDid: existingHostedFulfilled.ownerDid,
              orderId: existingHostedFulfilled.orderId,
              txHash: existingHostedFulfilled.txHash,
              paymentIdentifier: existingHostedFulfilled.paymentIdentifier,
              network: existingHostedFulfilled.receipt.network,
            },
            {
              ownerDid: verifiedOrd.ownerDid,
              orderId: verifiedOrd.orderId,
              txHash: syntheticTxKey,
              paymentIdentifier: parsedPayment.paymentIdentifier,
              network: parsedPayment.network,
            },
          );
          if (!refCheck.ok) {
            json(
              {
                ok: false,
                code: 'RECOVERY_REFERENCE_MISMATCH',
                error: refCheck.reason,
              },
              403,
            );
            return true;
          }
          const hostedFulfilledDigestCheck = verifyRecoveryRequestDigestMatches(existingHostedFulfilled, input);
          if (!hostedFulfilledDigestCheck.ok) {
            return replyRequestTermsMismatch(hostedFulfilledDigestCheck);
          }
          return replyFulfilledRecovery(existingHostedFulfilled);
        }
        if (isHostedRecoveryReq && svc.promotedJob &&
            (verifiedOrd.quote.serviceListingId !== svc.listingId ||
              verifiedOrd.quote.serviceTermsDigest !== computeX402ServiceTermsDigest(svc) || !existingHostedPending)) {
          json({ ok: false, reconciliationRequired: true, code: 'ORIGINAL_JOB_REQUIRED',
            error: 'Reconcile the original paid job before any new dispatch.' }, 202);
          return true;
        }
        if (existingHostedPending && (isHostedRecoveryReq || existingHostedPending.attemptCount === 0)) {
          const storedOwner = existingHostedPending.ownerDid || verifiedOrd.ownerDid;
          const refCheck = checkRecoveryRecordReferencesMatch(
            {
              ownerDid: existingHostedPending.ownerDid,
              orderId: existingHostedPending.orderId,
              txHash: existingHostedPending.txHash,
              paymentIdentifier: existingHostedPending.paymentIdentifier,
              network: existingHostedPending.network,
            },
            {
              ownerDid: verifiedOrd.ownerDid,
              orderId: verifiedOrd.orderId,
              txHash: syntheticTxKey,
              paymentIdentifier: parsedPayment.paymentIdentifier,
              network: parsedPayment.network,
            },
          );
          if (!refCheck.ok) {
            json(
              {
                ok: false,
                code: 'RECOVERY_REFERENCE_MISMATCH',
                error: refCheck.reason,
              },
              403,
            );
            return true;
          }
          const hostedPendingDigestCheck = verifyRecoveryRequestDigestMatches(existingHostedPending, input);
          if (!hostedPendingDigestCheck.ok) {
            return replyRequestTermsMismatch(hostedPendingDigestCheck);
          }
          if (!hasLiveExecutionBackend) {
            return replyPendingProviderKeyMissing(existingHostedPending);
          }
          const lockKey = buildX402PaymentRecoveryKey(svc.slug, {
            paymentIdentifier: existingHostedPending.paymentIdentifier ?? parsedPayment.paymentIdentifier,
            txHash: syntheticTxKey,
            network: parsedPayment.network,
            ownerScope: storedOwner,
          });
          if (X402_IN_FLIGHT_PENDING_RECOVERIES.has(lockKey)) {
            json(
              {
                ok: false,
                code: 'RECOVERY_IN_PROGRESS',
                error: 'Recovery for this paid order is already executing; retry shortly.',
              },
              409,
            );
            return true;
          }
          X402_IN_FLIGHT_PENDING_RECOVERIES.add(lockKey);
          pendingRecoveryLockKey = lockKey;
          recoveredPendingDelivery = true;
          resumedHostedPending = true;
          executionInput = existingHostedPending.originalInput ?? input;
          consumed = {
            rail: existingHostedPending.paidRail ?? matchedRail,
            paymentId: existingHostedPending.paymentId,
            txHash: syntheticTxKey,
            payer: existingHostedPending.payer,
            paymentIdentifier: existingHostedPending.paymentIdentifier ?? parsedPayment.paymentIdentifier,
          };
        }

        if (!resumedHostedPending) {
          if (!hasLiveExecutionBackend) {
            return replyProviderKeyMissing();
          }
          const initialLockKey = buildX402PaymentRecoveryKey(svc.slug, hostedLookup);
          if (X402_IN_FLIGHT_PENDING_RECOVERIES.has(initialLockKey)) {
            json(
              {
                ok: false,
                code: 'RECOVERY_IN_PROGRESS',
                error: 'Fulfillment for this paid order is already executing; retry shortly.',
              },
              409,
            );
            return true;
          }
          try {
            consumed = x402Store.verifyAndConsumePayment(
              svc.slug,
              {
                ...parsedPayment,
                payer: verifiedOrd.ownerDid,
                txHash: syntheticTxKey,
              },
              {
                ownerDid: verifiedOrd.ownerDid,
                orderId: verifiedOrd.orderId,
                paymentIdentifier: parsedPayment.paymentIdentifier,
                settlementKind: 'hosted_allowance_payable',
                internalPaymentId: parsedPayment.internalPaymentId,
                originalInput: executionInput,
              },
            );
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const isReplay = msg.includes(X402_MERCHANT_ERROR_CODES.PAYMENT_REPLAY_DETECTED);
            json({ ok: false, error: msg }, isReplay ? 409 : 402);
            return true;
          }
          // Share the EXACT SAME exclusive fulfillment lock between initial execution & recovery retries!
          X402_IN_FLIGHT_PENDING_RECOVERIES.add(initialLockKey);
          pendingRecoveryLockKey = initialLockKey;
        }
        verifiedOnChainFlag = false;
        verifiedBuyerRef = verifiedOrd.ownerDid;
      } else {
        // 1b. Check durable fulfilled OR pending paid job FIRST (BEFORE current-price validatePaymentHeader!),
        // so both crash-after-consume AND seller repricing during an outage recover cleanly without 409 or 402!
        let validated: ReturnType<X402ServiceMarketplaceStore['validatePaymentHeader']> | null = null;
        let resumedDirectPending = false;
        const isDirectRecoveryReq = String(req.headers['x-agent-os-recovery'] || '').trim() === '1';

        const directBearerTok = extractBearerToken(req);
        const directRecoveryProofRaw = String(req.headers['x-agent-os-recovery-proof'] || '').trim();
        const directBearerPrincipal = resolveBearerPrincipal();
        const strictDirectAuth = isDirectRecoveryReq && (isProduction() || Boolean(directBearerTok) || Boolean(directRecoveryProofRaw));
        let verifiedDirectPrincipal: VerifiedRecoveryPrincipal | null = directBearerPrincipal;

        // Oracle-free pre-store authentication gate for explicit raw-header direct recovery:
        // Raw payment headers (`X-PAYMENT` / `PAYMENT-SIGNATURE`) are unverified lookup hints, NEVER ownership proof!
        // Authenticate a typed principal (carrying budget / network provenance) independently BEFORE touching
        // `x402Store` or `verifyOnChain` so existing, foreign, and absent aliases are strictly indistinguishable.
        if (strictDirectAuth) {
          if (!verifiedDirectPrincipal && !directRecoveryProofRaw) {
            return replyRecoveryAuthRequired();
          }
          if (!verifiedDirectPrincipal && directRecoveryProofRaw) {
            const indepProof = await verifyIndependentRecoveryProof({
              claimedPayer: parsedPayment.payer,
              paymentIdentifier: parsedPayment.paymentIdentifier,
              txHash: parsedPayment.txHash,
              network: parsedPayment.network,
            });
            if (!indepProof.verified) {
              return replyRecoveryAuthRequired();
            }
            verifiedDirectPrincipal = indepProof.principal;
          }
          // When authenticated caller supplies a claimed payer in the raw header that their principal does NOT own,
          // fail with opaque 404 BEFORE store lookup!
          if (verifiedDirectPrincipal && parsedPayment.payer) {
            const claimsOwnPayer = isPrincipalEntitledToRecord(verifiedDirectPrincipal, {
              payer: parsedPayment.payer,
              network: parsedPayment.network,
              orderId: parsedPayment.orderId,
              txHash: parsedPayment.txHash,
            });
            if (!claimsOwnPayer) {
              return replyOpaqueRecoveryNotFound();
            }
          }
        }

        const directLookupOwnerScope = strictDirectAuth
          ? (verifiedDirectPrincipal ? principalLookupScope(verifiedDirectPrincipal) : undefined)
          : (directBearerPrincipal ? principalLookupScope(directBearerPrincipal) : parsedPayment.payer);
        const directLookup = {
          paymentIdentifier: parsedPayment.paymentIdentifier,
          txHash: parsedPayment.txHash,
          txEventIndex: parsedPayment.txEventIndex,
          network: parsedPayment.network,
          ownerScope: directLookupOwnerScope,
        };
        if ((parsedPayment.txHash || parsedPayment.paymentIdentifier) && isDirectRecoveryReq) {
          const fulfilled =
            x402Store.getFulfilledOrder(svc.slug, directLookup) ??
            (parsedPayment.txHash
              ? x402Store.getFulfilledOrder(svc.slug, {
                  txHash: parsedPayment.txHash,
                  txEventIndex: parsedPayment.txEventIndex,
                  network: parsedPayment.network,
                })
              : undefined);
          if (fulfilled) {
            // Check typed final entitlement FIRST (never using lookup scope as an OR bypass!)
            // before revealing any reference mismatch or request-digest conflict!
            const payerMatches =
              !parsedPayment.payer || matchesChainAddress(fulfilled.payer, parsedPayment.payer, fulfilled.receipt.network);
            const entitledToFulfilled =
              payerMatches &&
              (!strictDirectAuth ||
                Boolean(
                  verifiedDirectPrincipal &&
                    isPrincipalEntitledToRecord(verifiedDirectPrincipal, {
                      ownerDid: fulfilled.ownerDid,
                      orderId: fulfilled.orderId,
                      payer: fulfilled.payer,
                      network: fulfilled.receipt.network,
                      txHash: fulfilled.txHash,
                    }),
                ));
            if (!entitledToFulfilled) {
              return replyOpaqueRecoveryNotFound();
            }
            const refCheck = checkRecoveryRecordReferencesMatch(
              {
                ownerDid: fulfilled.ownerDid,
                orderId: fulfilled.orderId,
                txHash: fulfilled.txHash,
                txEventIndex: fulfilled.txEventIndex,
                paymentIdentifier: fulfilled.paymentIdentifier,
                network: fulfilled.receipt.network,
              },
              {
                orderId: parsedPayment.orderId,
                txHash: parsedPayment.txHash,
                txEventIndex: parsedPayment.txEventIndex,
                paymentIdentifier: parsedPayment.paymentIdentifier,
                network: parsedPayment.network,
              },
            );
            if (!refCheck.ok) {
              json(
                {
                  ok: false,
                  code: 'RECOVERY_REFERENCE_MISMATCH',
                  error: refCheck.reason,
                },
                403,
              );
              return true;
            }
            const directFulfilledDigestCheck = verifyRecoveryRequestDigestMatches(fulfilled, input);
            if (!directFulfilledDigestCheck.ok) {
              return replyRequestTermsMismatch(directFulfilledDigestCheck);
            }
            return replyFulfilledRecovery(fulfilled);
          }

          // Resume durable paid pending fulfillment job using the SAVED ORIGINAL PAID TERMS & INPUT!
          const pending =
            x402Store.getPendingDeliveryByLookup(svc.slug, directLookup) ??
            (parsedPayment.txHash
              ? x402Store.getPendingDeliveryByLookup(svc.slug, {
                  txHash: parsedPayment.txHash,
                  txEventIndex: parsedPayment.txEventIndex,
                  network: parsedPayment.network,
                })
              : undefined);
          if (pending) {
            const pendingNet = pending.network || pending.paidRail?.chain || parsedPayment.network;
            const payerMatches =
              !parsedPayment.payer || matchesChainAddress(pending.payer, parsedPayment.payer, pendingNet);
            const savedRail =
              pending.paidRail ??
              svc.paymentRails.find(
                (r) =>
                  normalizeMerchantChain(r.chain) === normalizeMerchantChain(pendingNet) &&
                  r.asset.toUpperCase() === (pending.asset || parsedPayment.asset).toUpperCase(),
              );
            // Check typed final entitlement FIRST (never using lookup scope as an OR bypass!)
            const entitledToPending =
              payerMatches &&
              (!strictDirectAuth ||
                Boolean(
                  verifiedDirectPrincipal &&
                    isPrincipalEntitledToRecord(verifiedDirectPrincipal, {
                      ownerDid: pending.ownerDid,
                      orderId: pending.orderId,
                      payer: pending.payer,
                      network: pending.network || savedRail?.chain,
                      txHash: pending.txHash,
                    }),
                ));
            if (!entitledToPending) {
              return replyOpaqueRecoveryNotFound();
            }
            const refCheck = checkRecoveryRecordReferencesMatch(
              {
                ownerDid: pending.ownerDid,
                orderId: pending.orderId,
                txHash: pending.txHash,
                txEventIndex: pending.txEventIndex,
                paymentIdentifier: pending.paymentIdentifier,
                network: pending.network,
              },
              {
                orderId: parsedPayment.orderId,
                txHash: parsedPayment.txHash,
                txEventIndex: parsedPayment.txEventIndex,
                paymentIdentifier: parsedPayment.paymentIdentifier,
                network: parsedPayment.network,
              },
            );
            if (!refCheck.ok) {
              json(
                {
                  ok: false,
                  code: 'RECOVERY_REFERENCE_MISMATCH',
                  error: refCheck.reason,
                },
                403,
              );
              return true;
            }
            if (savedRail) {
              const directPendingDigestCheck = verifyRecoveryRequestDigestMatches(pending, input);
              if (!directPendingDigestCheck.ok) {
                return replyRequestTermsMismatch(directPendingDigestCheck);
              }
              if (!hasLiveExecutionBackend) {
                return replyPendingProviderKeyMissing(pending);
              }
              const lockKey = buildX402PaymentRecoveryKey(svc.slug, {
                paymentIdentifier: pending.paymentIdentifier ?? parsedPayment.paymentIdentifier,
                txHash: pending.txHash,
                txEventIndex: pending.txEventIndex ?? parsedPayment.txEventIndex,
                network: pending.network || savedRail.chain,
                ownerScope: pending.ownerDid || pending.payer,
              });
              if (X402_IN_FLIGHT_PENDING_RECOVERIES.has(lockKey)) {
                json(
                  {
                    ok: false,
                    code: 'RECOVERY_IN_PROGRESS',
                    error: 'Recovery for this paid order is already executing; retry shortly.',
                  },
                  409,
                );
                return true;
              }
              X402_IN_FLIGHT_PENDING_RECOVERIES.add(lockKey);
              pendingRecoveryLockKey = lockKey;
              recoveredPendingDelivery = true;
              resumedDirectPending = true;
              executionInput = pending.originalInput ?? input;
              paidOwnerDid = pending.ownerDid ?? paidOwnerDid;
              paidOrderId = pending.orderId ?? paidOrderId;
              consumed = {
                rail: savedRail,
                paymentId: pending.paymentId,
                txHash: pending.txHash,
                payer: pending.payer,
                paymentIdentifier: pending.paymentIdentifier ?? parsedPayment.paymentIdentifier,
                txEventIndex: pending.txEventIndex ?? parsedPayment.txEventIndex,
              };
              verifiedBuyerRef = pending.payer;
            }
          }
        }

        if (!resumedDirectPending) {
          if (isExplicitRecoveryReq && svc.promotedJob) {
            // Without a persisted pin, a lookup cannot identify the paid revision.
            json({ ok: false, reconciliationRequired: true, code: 'ORIGINAL_JOB_REQUIRED',
              error: 'Reconcile the original paid job before any new dispatch.' }, 202);
            return true;
          }
          if (strictDirectAuth && !parsedPayment.txHash) {
            return replyOpaqueRecoveryNotFound();
          }
          try {
            // Defer event-indexed tx replay check when caller omitted txEventIndex until on-chain
            // verification resolves the exact authoritative `verifiedEventIndex`!
            validated = x402Store.validatePaymentHeader(svc.slug, parsedPayment, {
              deferEventReplayUntilVerified: parsedPayment.txEventIndex === undefined,
            });
          } catch (err) {
            if (strictDirectAuth) {
              // Explicit recovery miss: keep all invalid/foreign/replayed misses opaque 404 (zero oracle!)
              return replyOpaqueRecoveryNotFound();
            }
            const msg = err instanceof Error ? err.message : String(err);
            const isReplay = msg.includes(X402_MERCHANT_ERROR_CODES.PAYMENT_REPLAY_DETECTED);
            const status = isReplay ? 409 : 402;
            json({ ok: false, error: msg }, status);
            return true;
          }
        }

        if (!resumedDirectPending && validated) {
          // 2. Fail-closed REAL on-chain settlement verification BEFORE consuming payment or calling seller's API key!
          let verifiedOnChain: X402OnChainVerifyResult;
          try {
            verifiedOnChain = await verifyOnChain({
              rail: validated.rail,
              payment: parsedPayment,
            });
          } catch (err) {
            if (strictDirectAuth) {
              return replyOpaqueRecoveryNotFound();
            }
            const msg = err instanceof Error ? err.message : String(err);
            json(
              {
                ok: false,
                code: X402_MERCHANT_ERROR_CODES.PAYMENT_INVALID,
                error: msg,
              },
              402,
            );
            return true;
          }

          // On direct on-chain admission (both explicit recovery of paid-but-unrecorded work and normal
          // first admission), verify authoritative OrderEngine binding against the FINALIZED on-chain
          // sender/network/txHash before propagating `paidOwnerDid` / `paidOrderId` — never trusting an
          // unverified caller-supplied `orderId` as authority!
          const actualSender = (verifiedOnChain.sender || '').trim();
          const finalRailNet = normalizeMerchantChain(validated.rail.chain);
          if (strictDirectAuth) {
            const onChainEnt =
              actualSender && verifiedDirectPrincipal
                ? evaluatePrincipalEntitlement(verifiedDirectPrincipal, {
                    payer: actualSender,
                    network: finalRailNet,
                    orderId: parsedPayment.orderId,
                    txHash: verifiedOnChain.txHash,
                  })
                : ({ entitled: false } as const);
            if (!onChainEnt.entitled) {
              return replyOpaqueRecoveryNotFound();
            }
            paidOwnerDid = onChainEnt.boundOwnerDid;
            paidOrderId = onChainEnt.boundOrderId;
          } else if (orderEngine && parsedPayment.orderId) {
            const authPrincipal = directBearerPrincipal;
            if (authPrincipal) {
              const authEnt = evaluatePrincipalEntitlement(authPrincipal, {
                payer: actualSender || parsedPayment.payer,
                network: finalRailNet,
                orderId: parsedPayment.orderId,
                txHash: verifiedOnChain.txHash,
              });
              paidOwnerDid = authEnt.entitled ? authEnt.boundOwnerDid : undefined;
              paidOrderId = authEnt.entitled ? authEnt.boundOrderId : undefined;
            } else {
              const boundOrd = orderEngine.getOrderStatus(parsedPayment.orderId);
              const ordNet = boundOrd?.quote?.network ? normalizeMerchantChain(boundOrd.quote.network) : '';
              const verifiedUnauthOrder = Boolean(
                boundOrd &&
                  (!ordNet || ordNet === finalRailNet) &&
                  matchesChainAddress(boundOrd.payerAddress, actualSender || parsedPayment.payer, finalRailNet) &&
                  (boundOrd.settlement?.txHash?.toLowerCase() === verifiedOnChain.txHash.toLowerCase() ||
                    boundOrd.submissionAttempt?.txHash?.toLowerCase() === verifiedOnChain.txHash.toLowerCase()),
              );
              paidOwnerDid = verifiedUnauthOrder ? boundOrd!.ownerDid : undefined;
              paidOrderId = verifiedUnauthOrder ? boundOrd!.orderId : undefined;
            }
          } else {
            paidOwnerDid = undefined;
            paidOrderId = undefined;
          }

          // Fail closed unless the verifier proved the exact on-chain payment event index!
          const verifiedEventIndex = verifiedOnChain.verifiedEventIndex;
          if (
            typeof verifiedEventIndex !== 'number' ||
            !Number.isInteger(verifiedEventIndex) ||
            verifiedEventIndex < 0 ||
            (parsedPayment.txEventIndex !== undefined && parsedPayment.txEventIndex !== verifiedEventIndex)
          ) {
            if (strictDirectAuth) {
              return replyOpaqueRecoveryNotFound();
            }
            json(
              {
                ok: false,
                code: X402_MERCHANT_ERROR_CODES.PAYMENT_INVALID,
                error: `X402_PAYMENT_EVENT_INDEX_MISMATCH: Verifier event index (${String(verifiedEventIndex)}) did not match payment txEventIndex (${String(parsedPayment.txEventIndex)}).`,
              },
              402,
            );
            return true;
          }

          // 3. Require live execution backend before admitting a new unfulfilled payment, then atomically
          // lock replay keys (keyed strictly by verifier-proven `verifiedEventIndex`!) and persist pending job.
          if (!hasLiveExecutionBackend) {
            return replyProviderKeyMissing();
          }
          const initialDirectLockKey = buildX402PaymentRecoveryKey(svc.slug, {
            paymentIdentifier: parsedPayment.paymentIdentifier,
            txHash: verifiedOnChain.txHash,
            txEventIndex: verifiedEventIndex,
          });
          if (X402_IN_FLIGHT_PENDING_RECOVERIES.has(initialDirectLockKey)) {
            json(
              {
                ok: false,
                code: 'RECOVERY_IN_PROGRESS',
                error: 'Fulfillment for this paid order is already executing; retry shortly.',
              },
              409,
            );
            return true;
          }
          try {
            consumed = x402Store.verifyAndConsumePayment(
              svc.slug,
              {
                ...parsedPayment,
                payer: verifiedOnChain.sender || parsedPayment.payer,
                txHash: verifiedOnChain.txHash,
                txEventIndex: verifiedEventIndex,
              },
              {
                ownerDid: paidOwnerDid,
                orderId: paidOrderId,
                paymentIdentifier: parsedPayment.paymentIdentifier,
                txEventIndex: verifiedEventIndex,
                evidenceType: verifiedOnChain.verifiedEvidenceType,
                settlementKind: parsedPayment.settlementKind,
                internalPaymentId: parsedPayment.internalPaymentId,
                originalInput: executionInput,
              },
            );
          } catch (err) {
            if (strictDirectAuth) {
              return replyOpaqueRecoveryNotFound();
            }
            const msg = err instanceof Error ? err.message : String(err);
            const status = msg.includes(X402_MERCHANT_ERROR_CODES.PAYMENT_REPLAY_DETECTED) ? 409 : 402;
            json({ ok: false, error: msg }, status);
            return true;
          }
          // Share the EXACT SAME exclusive fulfillment lock between initial execution & recovery retries!
          X402_IN_FLIGHT_PENDING_RECOVERIES.add(initialDirectLockKey);
          pendingRecoveryLockKey = initialDirectLockKey;
          verifiedOnChainBlockHash = verifiedOnChain.blockHash;
          verifiedBuyerRef = consumed.payer;
        }
      }

      // 4. Record an auditable Swarm Lobby Task so the seller sees every paid order & fulfillment in their Lobby/Panel
      let lobbyTask: LobbyTask | null = null;
      const targetLobby = svc.lobbyId ? await store.getLobby(svc.lobbyId).catch(() => undefined) : undefined;
      if (targetLobby) {
        try {
          const taskSeq = await store.nextSeq(targetLobby.lobby_id);
          const nowIso = new Date().toISOString();
          const inputDigest = createHash('sha256').update(JSON.stringify(input), 'utf8').digest('hex');
          lobbyTask = {
            task_id: `x402_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`,
            lobby_id: targetLobby.lobby_id,
            org_id: targetLobby.org_id || 'default',
            assigned_by: consumed.payer,
            assigned_to: svc.agentRoleId || svc.agentName,
            assigned_at: nowIso,
            title: `[x402 Paid] ${svc.title}`.slice(0, 96),
            description: [
              `Verified on-chain x402 order for **${svc.title}** (\`${svc.slug}\`).`,
              `- **Payment:** ${consumed.rail.amountDisplay} ${consumed.rail.asset} on \`${consumed.rail.chain}\``,
              `- **On-Chain Tx:** \`${consumed.txHash}\``,
              `- **Input Digest (SHA-256, private prompt omitted):** \`${inputDigest}\``,
            ].join('\n'),
            priority: 'high',
            category: 'implementation',
            status: 'in_progress',
            started_at: nowIso,
            progress: 'Payment verified on-chain; executing specialist service agent…',
            progress_pct: 35,
            seq: taskSeq,
            room_id: 'general',
            context: {
              x402ServiceSlug: svc.slug,
              paymentId: consumed.paymentId,
              txHash: consumed.txHash,
              network: consumed.rail.chain,
              asset: consumed.rail.asset,
              amountDisplay: consumed.rail.amountDisplay,
            },
          };
          await store.upsertTask(lobbyTask);
        } catch {
          lobbyTask = null;
        }
      }

      const providerLookup = {
        paymentIdentifier: consumed.paymentIdentifier,
        txHash: consumed.txHash,
        txEventIndex: consumed.txEventIndex,
        network: consumed.rail.chain,
        ownerScope: paidOwnerDid || consumed.payer,
      };
      const replyWithWinningFulfilled = (winning: NonNullable<ReturnType<typeof x402Store.getFulfilledOrder>>): void => {
        replyFulfilledRecovery(winning);
      };

      let activeAttemptClaimId: string | undefined;
      try {
        // Single authoritative transactional dispatch admission & claim shared across all workers/processes!
        const fallbackOperationKey = `pop_${createHash('sha256')
          .update(
            `${svc.slug}|${consumed.paymentId}|${paidOrderId || ''}|${paidOwnerDid || consumed.payer}|${consumed.txHash}|${consumed.txEventIndex ?? 0}`,
          )
          .digest('hex')
          .slice(0, 32)}`;
        const candidateClaimId = `pclaim_${process.pid}_${randomBytes(6).toString('hex')}`;
        // Resolve the effective execution target ONCE and share it between scope fingerprinting and
        // outbound transport so destination URL case, model precedence, connector order & account match 100%!
        const resolvedExecTarget = resolveX402ExecutionTarget(svc, resolvedKey);
        const isMultiStageHybrid =
          resolvedExecTarget.kind === 'hybrid-api-and-mcp' && Boolean(resolvedExecTarget.mcpTarget);
        // Revalidate live publisher moderation state right before provider dispatch claim (handles cross-process suspension races
        // that committed while async payment verification was in flight): preserve paid order without dispatching to provider!
        if (moderationStore) {
          const dispatchMod = moderationStore.checkPublisher(svc.publisherDid);
          if (dispatchMod.suspended || dispatchMod.unavailable) {
            json(
              {
                ok: false,
                pendingDelivery: true,
                reconciliationRequired: true,
                refundEligible: false,
                code: dispatchMod.unavailable
                  ? X402_MERCHANT_ERROR_CODES.MODERATION_STORE_UNAVAILABLE
                  : 'SERVICE_UNAVAILABLE',
                ...(parsedPayment.paymentIdentifier ? { paymentIdentifier: parsedPayment.paymentIdentifier } : {}),
                orderRef: lobbyTask?.task_id || paidOrderId || consumed.paymentId,
                error:
                  'Service became unavailable before provider dispatch; your settled payment is preserved for operator reconciliation without invoking the provider.',
              },
              202,
            );
            return true;
          }
        }
        const claimRes = x402Store.claimPendingProviderDispatch(svc.slug, providerLookup, {
          attemptClaimId: candidateClaimId,
          fallbackOperationKey,
          serviceSupportsIdempotency: svc.providerSupportsIdempotency,
          multiStageExecution: isMultiStageHybrid,
          providerScopeFingerprint: svc.promotedJob ? 'pscope_' + createHash('sha256')
            .update(JSON.stringify([resolvedExecTarget.providerScopeFingerprint, svc.promotedJob.fingerprint])).digest('hex')
            : resolvedExecTarget.providerScopeFingerprint,
          requestedProviderJobId: headerProviderJobId || undefined,
        });
        if (claimRes.outcome === 'already_fulfilled') {
          replyWithWinningFulfilled(claimRes.fulfilled);
          return true;
        }
        if (claimRes.outcome === 'reconciliation_required') {
          const recJobId = claimRes.pending.providerJobId || headerProviderJobId || undefined;
          res.writeHead(202, {
            'content-type': 'application/json; charset=utf-8',
            'access-control-allow-origin': '*',
            ...(recJobId ? { 'x-provider-job-id': recJobId } : {}),
          });
          res.end(
            JSON.stringify({
              ok: true,
              status: 'delivery_pending',
              reconciliationRequired: true,
              ...(recJobId ? { jobId: recJobId, providerJobId: recJobId } : {}),
              orderRef: lobbyTask?.task_id || paidOrderId || consumed.paymentId,
              detail:
                'Previous provider submission is already in flight, accepted, or uncertain without a declared idempotent retry contract; preserving state for reconciliation instead of submitting a duplicate job.',
            }),
          );
          return true;
        }
        const stableProviderOpKey =
          claimRes.outcome === 'claimed' ? claimRes.operationKey : fallbackOperationKey;
        const existingRemoteProviderJobId =
          claimRes.outcome === 'claimed'
            ? claimRes.pending.providerJobId || headerProviderJobId || undefined
            : headerProviderJobId || undefined;
        activeAttemptClaimId = claimRes.outcome === 'claimed' ? claimRes.attemptClaimId : candidateClaimId;

        // Propagate outbound cancellation when caller explicitly requests lease-bound cancellation (`x-agent-os-cancel-on-close: 1`).
        const providerAbortController = new AbortController();
        const cancelOnClose =
          typeof req.headers['x-agent-os-cancel-on-close'] === 'string' &&
          req.headers['x-agent-os-cancel-on-close'].trim() === '1';
        const onReqAborted = () => {
          if (cancelOnClose && !res.writableEnded) {
            providerAbortController.abort(new Error('CALLER_CANCELLED_PROVIDER_EXECUTION'));
          }
        };
        if (cancelOnClose) {
          req.once('aborted', onReqAborted);
          res.once('close', onReqAborted);
          req.socket?.once('close', onReqAborted);
        }

        const runPinnedJob = async (): Promise<X402ExecutionResult> => {
          const pin = svc.promotedJob!;
          if (!ctx.jobServicesRuntime) throw new Error('Tested job runtime unavailable.');
          const { invocation } = await ctx.jobServicesRuntime.invokePaidRevision({
            serviceId: pin.serviceId, revisionId: pin.revisionId, publisherDid: svc.publisherDid,
            operationKey: stableProviderOpKey, input: executionInput,
            signal: cancelOnClose ? providerAbortController.signal : undefined,
            isOrderCurrent: () => {
              x402Store.syncFromDisk({ strict: true });
              const current = x402Store.getService(svc.slug);
              return !!current && current.listingId === svc.listingId && current.promotedJob?.fingerprint === pin.fingerprint &&
                x402Store.verifyQuoteMatchesListingRevision(svc.slug, { expectedRevision: svc.revision }).ok;
            },
          });
          const meta = { ok: true, contentType: 'application/json', providerUsed: svc.provider,
            modelUsed: svc.modelId, liveModelExecuted: true } as const;
          if (invocation.status !== 'committed' || !invocation.redactedOutput) {
            return { ...meta, pending: true, detail: 'Job delivery requires owner reconciliation.' };
          }
          return { ...meta, text: JSON.stringify(invocation.redactedOutput) };
        };
        const execResult = await (svc.promotedJob ? runPinnedJob() : executeX402Service({
          service: svc,
          input: executionInput,
          resolvedKey,
          resolvedTarget: resolvedExecTarget,
          dryRun: false,
          idempotencyKey: stableProviderOpKey,
          providerJobId: existingRemoteProviderJobId,
          signal: cancelOnClose ? providerAbortController.signal : undefined,
          onProviderAccepted: (jobId) => {
            x402Store.updatePendingProviderState(
              svc.slug,
              providerLookup,
              { providerJobId: jobId },
              { expectedAttemptClaimId: activeAttemptClaimId },
            );
          },
        })).finally(() => {
          if (cancelOnClose) {
            req.off('aborted', onReqAborted);
            res.off('close', onReqAborted);
            req.socket?.off('close', onReqAborted);
          }
        });

        // First-class async pending response from upstream provider (HTTP 202 Accepted):
        // Persist provider-issued job handle (if any) WITHOUT fabricating idempotency support,
        // NEVER record a delivered receipt or private artifact, and return HTTP 202!
        if (execResult.pending) {
          // Anti-stale-write check: if another worker ALREADY fulfilled while this worker got a late 202,
          // return the winning fulfilled result verbatim and NEVER downgrade to pending!
          x402Store.syncFromDisk();
          const alreadyWonOnPending = x402Store.getFulfilledOrder(svc.slug, providerLookup);
          if (alreadyWonOnPending) {
            replyWithWinningFulfilled(alreadyWonOnPending);
            return true;
          }
          const acceptedJobId = execResult.providerJobId || existingRemoteProviderJobId;
          x402Store.updatePendingProviderState(
            svc.slug,
            providerLookup,
            {
              ...(acceptedJobId ? { providerJobId: acceptedJobId } : {}),
              providerStatus: 'accepted_pending',
              error: execResult.detail || 'Upstream provider accepted async job; delivery still pending.',
            },
            { expectedAttemptClaimId: activeAttemptClaimId },
          );
          res.writeHead(202, {
            'content-type': 'application/json; charset=utf-8',
            'access-control-allow-origin': '*',
            ...(acceptedJobId ? { 'x-provider-job-id': acceptedJobId } : {}),
            ...(execResult.retryAfterSeconds !== undefined
              ? { 'retry-after': String(execResult.retryAfterSeconds) }
              : {}),
          });
          res.end(
            JSON.stringify({
              ok: true,
              status: 'delivery_pending',
              ...(svc.promotedJob ? { reconciliationRequired: true } : {}),
              ...(acceptedJobId ? { jobId: acceptedJobId, providerJobId: acceptedJobId } : {}),
              orderRef: lobbyTask?.task_id || paidOrderId || consumed.paymentId,
              detail: execResult.detail || 'Upstream provider accepted async job; delivery still pending.',
            }),
          );
          return true;
        }

        let artifactUrl: string | undefined;
        let privateArtifactId: string | undefined;
        let privateAccessToken: string | undefined;
        let outputSha256: string;
        const orderRef = lobbyTask?.task_id || `ord_${randomBytes(8).toString('hex')}`;
        if (execResult.base64Data) {
          const storedPriv = x402Store.storePrivateArtifact(svc.slug, execResult.contentType, execResult.base64Data, {
            orderRef,
            buyerRef: verifiedBuyerRef,
          });
          privateArtifactId = storedPriv.artifact.id;
          privateAccessToken = storedPriv.accessToken;
          // Header-only private URL — NEVER embed ?token= in URLs!
          artifactUrl = `${publicOrigin}/x402/artifacts/${storedPriv.artifact.id}`;
          outputSha256 = storedPriv.artifact.sha256;
        } else {
          outputSha256 = createHash('sha256').update(execResult.text || '').digest('hex');
        }
        const deliveredAt = new Date().toISOString();
        const receiptId = `rcpt_${Date.now().toString(36)}_${randomBytes(6).toString('hex')}`;

        const receipt: X402DeliveryReceipt = {
          schema: 'agent-os-x402-delivery-receipt/v1',
          receiptId,
          serviceSlug: svc.slug,
          agentDid: svc.agentDid,
          publisherDid: svc.publisherDid,
          paymentId: consumed.paymentId,
          network: consumed.rail.chain,
          asset: consumed.rail.asset,
          amountDisplay: consumed.rail.amountDisplay,
          payTo: consumed.rail.payTo,
          payer: consumed.payer,
          txHash: consumed.txHash,
          blockHash: verifiedOnChainBlockHash,
          verifiedOnChain: verifiedOnChainFlag,
          lobbyTaskId: lobbyTask?.task_id,
          settlementMode: svc.settlementMode,
          dryRun: false,
          outputContentType: execResult.contentType,
          outputSha256,
          // Never store private expiring token URLs on public receipts!
          artifactUrl: undefined,
          deliveredAt,
        };
        const commitResult = x402Store.recordFulfilledOrder({
          slug: svc.slug,
          txHash: consumed.txHash,
          paymentId: consumed.paymentId,
          ...(consumed.paymentIdentifier ? { paymentIdentifier: consumed.paymentIdentifier } : {}),
          ...(consumed.txEventIndex !== undefined ? { txEventIndex: consumed.txEventIndex } : {}),
          ...(paidOwnerDid ? { ownerDid: paidOwnerDid } : {}),
          ...(paidOrderId ? { orderId: paidOrderId } : {}),
          payer: consumed.payer,
          requestDigest: computeCanonicalX402RequestDigest(executionInput),
          orderRef,
          contentType: execResult.contentType,
          text: execResult.contentType.startsWith('image/') ? undefined : execResult.text,
          privateArtifactId,
          sha256: outputSha256,
          providerUsed: execResult.providerUsed,
          modelUsed: execResult.modelUsed,
          liveModelExecuted: execResult.liveModelExecuted,
          receipt,
          fulfilledAt: deliveredAt,
        });
        if (!commitResult.committed) {
          // Another worker already committed the winning fulfilled digest — return the winning
          // record verbatim with ZERO stale write!
          replyWithWinningFulfilled(commitResult.record);
          return true;
        }
        x402Store.recordReceipt(receipt);

        if (lobbyTask && targetLobby) {
          try {
            lobbyTask.status = 'completed';
            lobbyTask.completed_at = deliveredAt;
            lobbyTask.progress = `Delivered privately via ${execResult.providerUsed}/${execResult.modelUsed} (SHA-256 ${outputSha256.slice(0, 12)}…)`;
            lobbyTask.progress_pct = 100;
            lobbyTask.result = [
              `✓ Fulfilled paid x402 order \`${receiptId}\``,
              `- **Model Used:** \`${execResult.providerUsed} / ${execResult.modelUsed}\``,
              `- **Output SHA-256:** \`${outputSha256}\``,
              `- **Delivery Privacy:** Private buyer retrieval token issued (not published publicly)`,
              `- **Verified On-Chain Tx:** \`${consumed.txHash}\``,
            ].join('\n');
            await store.upsertTask(lobbyTask);
            const msgSeq = await store.nextSeq(targetLobby.lobby_id);
            const msg: LobbyMessage = {
              message_id: `msg_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`,
              seq: msgSeq,
              from_agent_id: svc.agentRoleId || svc.agentName,
              to_agent_id: 'all',
              message_type: 'status_update',
              content: `✓ **[x402 Paid Order Fulfilled]** ${svc.title} · Paid **${consumed.rail.amountDisplay} ${consumed.rail.asset}** (\`${consumed.rail.chain}\`, tx \`${consumed.txHash.slice(0, 16)}…\`) · Task \`${lobbyTask.task_id}\` · Model \`${execResult.modelUsed}\` · Private delivery verified (SHA-256 \`${outputSha256.slice(0, 12)}…\`)`,
              created_at: deliveredAt,
              delivered: true,
              room_id: 'general',
            };
            await store.appendMessage(targetLobby.lobby_id, msg);
          } catch {
            // Do not fail buyer delivery if Lobby audit write encounters an error
          }
        }
        json(
          {
            ok: true,
            dryRun: false,
            ...(recoveredPendingDelivery ? { recoveredPendingDelivery: true } : {}),
            ...(execResult.providerJobId ? { providerJobId: execResult.providerJobId } : {}),
            orderRef,
            output: {
              contentType: execResult.contentType,
              text: execResult.contentType.startsWith('image/') ? undefined : execResult.text,
              artifactId: privateArtifactId,
              isPrivate: true,
              artifactUrl,
              privateArtifactId,
              privateAccessToken,
              privateDelivery: true,
              sha256: outputSha256,
              delivery: privateArtifactId
                ? {
                    isPrivate: true,
                    artifactId: privateArtifactId,
                    sha256: outputSha256,
                    contentType: execResult.contentType,
                    retrievalPath: `/x402/artifacts/${privateArtifactId}`,
                  }
                : undefined,
              providerUsed: execResult.providerUsed,
              modelUsed: execResult.modelUsed,
              liveModelExecuted: execResult.liveModelExecuted,
            },
            deliveryReceipt: receipt,
          },
          200,
        );
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        // Anti-stale-error check: if another worker ALREADY fulfilled and committed a winning
        // result while this older worker failed with a late 503/network error, NEVER overwrite
        // disk, NEVER resurrect `pendingDeliveries`, and NEVER lose the winning receipt!
        x402Store.syncFromDisk();
        const alreadyWonOnErr = x402Store.getFulfilledOrder(svc.slug, providerLookup);
        if (alreadyWonOnErr) {
          replyWithWinningFulfilled(alreadyWonOnErr);
          return true;
        }
        // Unified conservative post-dispatch failure rule:
        // Only classify as `failed_retryable` when contractual idempotency is explicitly declared (`true`).
        // Undeclared (`undefined`) and `false` providers ALWAYS record `uncertain_interrupted` after
        // dispatch (preserving any `providerJobId` already persisted from headers) so restarts never
        // issue a blind second creation request!
        const nextProviderStatus: 'failed_retryable' | 'uncertain_interrupted' =
          svc.providerSupportsIdempotency === true ? 'failed_retryable' : 'uncertain_interrupted';
        const pendingRes = x402Store.recordPendingDelivery(
          {
            slug: svc.slug,
            txHash: consumed!.txHash,
            paymentId: consumed!.paymentId,
            ...(consumed!.paymentIdentifier ? { paymentIdentifier: consumed!.paymentIdentifier } : {}),
            ...(consumed!.txEventIndex !== undefined ? { txEventIndex: consumed!.txEventIndex } : {}),
            payer: consumed!.payer,
            ownerDid: paidOwnerDid,
            orderId: paidOrderId,
            network: consumed!.rail.chain,
            asset: consumed!.rail.asset,
            amountDisplay: consumed!.rail.amountDisplay,
            settlementKind: parsedPayment.settlementKind,
            internalPaymentId: parsedPayment.internalPaymentId,
            originalInput: executionInput,
            providerStatus: nextProviderStatus,
            error: errMsg,
            recordedAt: new Date().toISOString(),
          },
          { expectedAttemptClaimId: activeAttemptClaimId },
        );
        if (!pendingRes.recorded && pendingRes.alreadyFulfilled) {
          replyWithWinningFulfilled(pendingRes.alreadyFulfilled);
          return true;
        }
        // Security invariant (v5.0.0): If an on-chain transfer ALREADY finalized, NEVER silently
        // release the replay lock as if payment didn't happen — preserve the payment record and
        // surface `paid_delivery_pending` so fulfillment can be retried or refunded cleanly!
        if (lobbyTask) {
          try {
            lobbyTask.status = 'failed';
            lobbyTask.progress = `Paid on-chain; delivery failed (preserved for retry/refund): ${errMsg.slice(0, 120)}`;
            lobbyTask.result = errMsg;
            await store.upsertTask(lobbyTask);
          } catch {}
        }
        json(
          {
            ok: false,
            status: 'paid_delivery_pending',
            ...(svc.promotedJob ? { reconciliationRequired: true } : {}),
            paymentPreserved: true,
            txHash: consumed!.txHash,
            error: svc.promotedJob ? 'The original paid job requires reconciliation.' : errMsg,
            lobbyTaskId: lobbyTask?.task_id,
          },
          svc.promotedJob ? 202 : 502,
        );
      } finally {
        if (pendingRecoveryLockKey) {
          X402_IN_FLIGHT_PENDING_RECOVERIES.delete(pendingRecoveryLockKey);
        }
      }
      return true;
    }
  }

  return false;
}
