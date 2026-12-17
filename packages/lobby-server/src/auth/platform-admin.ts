// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Fixed Platform Admin & Network-Bound Concordium Seller Session Authority.
 *
 * Security invariants:
 *  - Every seller/marketplace mutation MUST authenticate via a cryptographically verified
 *    session token (`Authorization: Bearer <token>`). Untrusted body/query publisher strings
 *    NEVER establish identity or grant authority.
 *  - Identities are strictly network-bound (`did:ccd:mainnet:<addr>` != `did:ccd:testnet:<addr>`).
 *  - The fixed platform admin role is bound exclusively to the verified mainnet Concordium wallet
 *    `did:ccd:mainnet:4DCywKkv7jegSt2oJoYuhwm7nJHJYN4zh4vzRdfcFKHSpFxq3H` (plus any optional
 *    mainnet DIDs listed in `AGENT_OS_PLATFORM_ADMIN_DIDS`). A testnet session or an
 *    unauthenticated claim NEVER receives admin authority.
 */

import type { IncomingMessage } from 'node:http';
import { validateSessionToken } from './identityProof.js';

export const FIXED_PLATFORM_ADMIN_WALLET_ADDRESS =
  '4DCywKkv7jegSt2oJoYuhwm7nJHJYN4zh4vzRdfcFKHSpFxq3H' as const;

export const FIXED_PLATFORM_ADMIN_MAINNET_DID =
  `did:ccd:mainnet:${FIXED_PLATFORM_ADMIN_WALLET_ADDRESS}` as const;

const STRICT_CONCORDIUM_DID_RE = /^did:ccd:(mainnet|testnet):([1-9A-HJ-NP-Za-km-z]{40,60})$/;
const STRICT_MAINNET_DID_RE = /^did:ccd:mainnet:([1-9A-HJ-NP-Za-km-z]{40,60})$/;
const CONCORDIUM_BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]{40,60}$/;

export interface VerifiedConcordiumPrincipal {
  canonicalDid: string;
  network: 'mainnet' | 'testnet';
  address: string;
  isPlatformAdmin: boolean;
  lobbyScope: string;
}

export function parseStrictConcordiumDid(
  rawInput: string | undefined | null,
): { canonicalDid: string; network: 'mainnet' | 'testnet'; address: string } | null {
  const raw = String(rawInput || '').trim();
  const match = raw.match(STRICT_CONCORDIUM_DID_RE);
  if (!match) return null;
  const network = match[1] as 'mainnet' | 'testnet';
  const address = match[2];
  return {
    canonicalDid: `did:ccd:${network}:${address}`,
    network,
    address,
  };
}

/**
 * Resolves a caller-supplied Concordium identity string (for validation against a verified principal
 * or for public challenge initiation) WITHOUT ever equating mainnet and testnet.
 */
export function parseConcordiumAddressOrDid(
  rawInput: string | undefined | null,
  defaultNetwork: 'mainnet' | 'testnet' = 'mainnet',
): { canonicalDid: string; network: 'mainnet' | 'testnet'; address: string; explicitNetwork: boolean } | null {
  const raw = String(rawInput || '').trim();
  if (!raw) return null;
  const strict = parseStrictConcordiumDid(raw);
  if (strict) {
    return { ...strict, explicitNetwork: true };
  }
  if (CONCORDIUM_BASE58_RE.test(raw)) {
    return {
      canonicalDid: `did:ccd:${defaultNetwork}:${raw}`,
      network: defaultNetwork,
      address: raw,
      explicitNetwork: false,
    };
  }
  return null;
}

/**
 * Returns the exact set of authorized mainnet platform admin DIDs.
 * Always includes the fixed founder admin wallet `FIXED_PLATFORM_ADMIN_MAINNET_DID`.
 */
export function getPlatformAdminDids(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const admins = new Set<string>([FIXED_PLATFORM_ADMIN_MAINNET_DID]);
  const extra = String(env.AGENT_OS_PLATFORM_ADMIN_DIDS || '').trim();
  if (extra) {
    for (const part of extra.split(',')) {
      const candidate = part.trim();
      if (STRICT_MAINNET_DID_RE.test(candidate)) {
        admins.add(candidate);
      }
    }
  }
  return admins;
}

/**
 * Checks whether an ALREADY-VERIFIED canonical Concordium DID holds the fixed platform admin role.
 * Strictly requires `did:ccd:mainnet:<address>`; testnet DIDs always return `false`.
 */
export function isPlatformAdminDid(
  canonicalDid: string | undefined | null,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const parsed = parseStrictConcordiumDid(canonicalDid);
  if (!parsed || parsed.network !== 'mainnet') return false;
  return getPlatformAdminDids(env).has(parsed.canonicalDid);
}

export function extractBearerAuthorization(req: IncomingMessage): string {
  const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';
  const m = auth.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : '';
}

/**
 * Strictly authenticates a seller / platform-admin wallet session from `Authorization: Bearer <token>`.
 * Never falls back to unauthenticated body/query identity strings.
 */
export function requireVerifiedSellerPrincipal(
  req: IncomingMessage,
  opts: { scope?: string; env?: NodeJS.ProcessEnv } = {},
):
  | { ok: true; principal: VerifiedConcordiumPrincipal }
  | { ok: false; status: 401; code: 'SELLER_AUTH_REQUIRED' | 'SELLER_AUTH_INVALID'; error: string } {
  const scope = opts.scope ?? 'seller-studio';
  const token = extractBearerAuthorization(req);
  if (!token) {
    return {
      ok: false,
      status: 401,
      code: 'SELLER_AUTH_REQUIRED',
      error:
        'Verified Concordium wallet session required. Sign in with your Concordium Wallet and send Authorization: Bearer <token>.',
    };
  }
  const session = validateSessionToken(token, scope);
  if (!session) {
    return {
      ok: false,
      status: 401,
      code: 'SELLER_AUTH_INVALID',
      error: 'Wallet session token is invalid or expired. Please sign in with your Concordium Wallet again.',
    };
  }
  const parsed = parseStrictConcordiumDid(session.identityRef);
  if (!parsed) {
    return {
      ok: false,
      status: 401,
      code: 'SELLER_AUTH_INVALID',
      error: 'Wallet session does not carry a valid network-bound Concordium did:ccd:(mainnet|testnet): identity.',
    };
  }
  return {
    ok: true,
    principal: {
      canonicalDid: parsed.canonicalDid,
      network: parsed.network,
      address: parsed.address,
      isPlatformAdmin: isPlatformAdminDid(parsed.canonicalDid, opts.env),
      lobbyScope: session.lobbyId,
    },
  };
}

/**
 * Checks whether a claimed publisher DID string matches an authenticated principal on the EXACT same network.
 * Rejects cross-network mismatches (e.g., testnet session claiming a mainnet DID or vice versa).
 */
export function doesClaimedDidMatchPrincipal(
  claimedDid: string | undefined | null,
  principal: VerifiedConcordiumPrincipal,
): boolean {
  const raw = String(claimedDid || '').trim();
  if (!raw) return true; // omitted -> server derives directly from verified principal
  const parsed = parseConcordiumAddressOrDid(raw, principal.network);
  if (!parsed) return false;
  if (parsed.explicitNetwork && parsed.network !== principal.network) return false;
  return parsed.address === principal.address && parsed.canonicalDid === principal.canonicalDid;
}

/**
 * Network-bound identity equivalence set for matching lobby ownership/membership rows.
 * Only matches the principal's exact network DID (and legacy network-less mainnet bare address
 * when the verified principal is on mainnet). Never cross-matches mainnet <-> testnet!
 */
export function buildNetworkBoundPrincipalEquivalents(principal: VerifiedConcordiumPrincipal): Set<string> {
  const eq = new Set<string>([principal.canonicalDid]);
  if (principal.network === 'mainnet') {
    eq.add(principal.address);
    eq.add(`concordium:${principal.address}`);
  }
  return eq;
}
