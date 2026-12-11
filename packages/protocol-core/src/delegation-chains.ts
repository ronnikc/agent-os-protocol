// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Hierarchical Sub-Agent Delegation Chains & Least-Privilege Attenuation
 * (`@agent-os-protocol/protocol-core` — Phase 20 / AO-20B).
 *
 * Enables safe multi-hop delegation (`Human Root -> Boss Agent -> Specialist -> External Agent`)
 * with:
 *   - Strict mathematical subset attenuation (`DELEGATION_ATTENUATION_VIOLATION` on any
 *     wider tool/action, browser origin, spend cap, or TTL).
 *   - Hard `maxDelegationDepth` cap (default `2`, absolute max `5` — `DELEGATION_DEPTH_EXCEEDED`).
 *   - Instant cascading revocation (`DELEGATION_CHAIN_REVOKED`) when the root human mandate
 *     or ANY ancestor node is revoked.
 *   - Cryptographic Ed25519 / ES256 link verification and `rootHumanDid` + `delegationChainDigest`
 *     audit attribution.
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  randomUUID,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from 'node:crypto';
import { canonicalDecisionJson } from './decision-receipts.js';

export const DELEGATION_LINK_SCHEMA = 'agent-os-delegation-link/v1' as const;
export const DELEGATION_DOMAIN_PREFIX = 'agent-os-delegation-v1:' as const;
export const DEFAULT_MAX_DELEGATION_DEPTH = 2;
export const ABSOLUTE_MAX_DELEGATION_DEPTH = 5;

export type DelegationErrorCode =
  | 'DELEGATION_ATTENUATION_VIOLATION'
  | 'DELEGATION_DEPTH_EXCEEDED'
  | 'DELEGATION_CHAIN_REVOKED'
  | 'DELEGATION_EXPIRED'
  | 'INVALID_DELEGATION_SIGNATURE'
  | 'UNTRUSTED_DELEGATION_ROOT'
  | 'DELEGATION_CHAIN_BROKEN'
  | 'ACTION_NOT_ALLOWED'
  | 'ORIGIN_NOT_ALLOWED'
  | 'SPEND_CAP_EXCEEDED';

export class DelegationAttenuationError extends Error {
  readonly code: DelegationErrorCode;

  constructor(code: DelegationErrorCode, message: string) {
    super(message);
    this.name = 'DelegationAttenuationError';
    this.code = code;
  }
}

export interface DelegationCapabilities {
  /** Allowed actions/tools (subset attenuation enforced at every hop). */
  allowedActions: string[];
  /** Optional allowed HTTPS browser/API origins (subset attenuation enforced at every hop). */
  allowedOrigins?: string[];
  /** Maximum spend budget in USD (child cap MUST be <= remaining parent cap). */
  maxSpendUsd: number;
  /** ISO-8601 expiration timestamp (child expiry MUST be <= parent expiry). */
  expiresAt: string;
}

export interface DelegationLinkBody {
  schema: typeof DELEGATION_LINK_SCHEMA;
  linkId: string;
  depth: number;
  maxDelegationDepth: number;
  rootHumanDid: string;
  issuerDid: string;
  delegateDid: string;
  parentLinkId?: string;
  parentLinkDigest?: string;
  capabilities: DelegationCapabilities;
  issuedAt: string;
}

export interface SignedDelegationLink extends DelegationLinkBody {
  linkDigest: string;
  alg: 'ed25519' | 'es256';
  publicKeyPem: string;
  signature: string;
}

export interface DelegationChain {
  rootHumanDid: string;
  links: SignedDelegationLink[];
  chainDigest: string;
}

export interface DelegationRevocationEntry {
  target: string;
  reason: string;
  revokedAt: string;
}

export class DelegationRevocationRegistry {
  private readonly revoked = new Map<string, DelegationRevocationEntry>();

  revoke(nodeIdOrDid: string, reason = 'Revoked by operator'): DelegationRevocationEntry {
    const key = nodeIdOrDid.trim();
    const entry: DelegationRevocationEntry = {
      target: key,
      reason,
      revokedAt: new Date().toISOString(),
    };
    this.revoked.set(key, entry);
    return entry;
  }

  isRevoked(nodeIdOrDid: string): boolean {
    return this.revoked.has(nodeIdOrDid.trim());
  }

  getRevocation(nodeIdOrDid: string): DelegationRevocationEntry | undefined {
    return this.revoked.get(nodeIdOrDid.trim());
  }

  list(): DelegationRevocationEntry[] {
    return [...this.revoked.values()];
  }
}

export function revokeDelegationNode(
  registry: DelegationRevocationRegistry,
  nodeIdOrDid: string,
  reason = 'Revoked by operator',
): DelegationRevocationEntry {
  return registry.revoke(nodeIdOrDid, reason);
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function normalizeCapabilities(cap: DelegationCapabilities): DelegationCapabilities {
  const allowedActions = [...new Set(cap.allowedActions.map((a) => a.trim()).filter(Boolean))].sort();
  const allowedOrigins = cap.allowedOrigins
    ? [...new Set(cap.allowedOrigins.map((o) => o.trim().toLowerCase().replace(/\/+$/, '')).filter(Boolean))].sort()
    : undefined;
  return {
    allowedActions,
    ...(allowedOrigins !== undefined ? { allowedOrigins } : {}),
    maxSpendUsd: Number(cap.maxSpendUsd),
    expiresAt: cap.expiresAt,
  };
}

function stripLinkSignature(link: SignedDelegationLink): DelegationLinkBody {
  return {
    schema: link.schema,
    linkId: link.linkId,
    depth: link.depth,
    maxDelegationDepth: link.maxDelegationDepth,
    rootHumanDid: link.rootHumanDid,
    issuerDid: link.issuerDid,
    delegateDid: link.delegateDid,
    ...(link.parentLinkId ? { parentLinkId: link.parentLinkId } : {}),
    ...(link.parentLinkDigest ? { parentLinkDigest: link.parentLinkDigest } : {}),
    capabilities: link.capabilities,
    issuedAt: link.issuedAt,
  };
}

export function computeDelegationLinkDigest(body: DelegationLinkBody): string {
  return sha256Hex(`${DELEGATION_DOMAIN_PREFIX}${canonicalDecisionJson(body)}`);
}

export function computeDelegationChainDigest(links: readonly SignedDelegationLink[]): string {
  return sha256Hex(
    `${DELEGATION_DOMAIN_PREFIX}chain:${canonicalDecisionJson(links.map((l) => l.linkDigest))}`,
  );
}

function signDelegationBody(
  body: DelegationLinkBody,
  params: { privateKey: KeyObject | string; publicKey?: KeyObject | string; alg?: 'ed25519' | 'es256' },
): SignedDelegationLink {
  const alg = params.alg ?? 'ed25519';
  const priv = typeof params.privateKey === 'string' ? createPrivateKey(params.privateKey) : params.privateKey;
  const pub = params.publicKey
    ? typeof params.publicKey === 'string'
      ? createPublicKey(params.publicKey)
      : params.publicKey
    : createPublicKey(priv);
  const bytes = Buffer.from(`${DELEGATION_DOMAIN_PREFIX}${canonicalDecisionJson(body)}`, 'utf8');
  const sig =
    alg === 'ed25519'
      ? cryptoSign(null, bytes, priv).toString('base64url')
      : cryptoSign('sha256', bytes, { key: priv, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  return {
    ...body,
    linkDigest: computeDelegationLinkDigest(body),
    alg,
    publicKeyPem: pub.export({ type: 'spki', format: 'pem' }).toString(),
    signature: sig,
  };
}

function verifyLinkSignature(link: SignedDelegationLink): boolean {
  try {
    const body = stripLinkSignature(link);
    if (link.linkDigest !== computeDelegationLinkDigest(body)) return false;
    const pub = createPublicKey(link.publicKeyPem);
    const bytes = Buffer.from(`${DELEGATION_DOMAIN_PREFIX}${canonicalDecisionJson(body)}`, 'utf8');
    const sig = Buffer.from(link.signature, 'base64url');
    if (link.alg === 'ed25519') {
      return cryptoVerify(null, bytes, pub, sig);
    }
    return (
      cryptoVerify('sha256', bytes, { key: pub, dsaEncoding: 'ieee-p1363' }, sig) ||
      cryptoVerify('sha256', bytes, pub, sig)
    );
  } catch {
    return false;
  }
}

/**
 * Checks strict mathematical subset attenuation from `parent` to `child`.
 */
export function checkDelegationAttenuation(
  parent: DelegationCapabilities,
  child: DelegationCapabilities,
  parentSpentUsd = 0,
): { ok: true } | { ok: false; code: 'DELEGATION_ATTENUATION_VIOLATION'; reason: string } {
  // 1. Actions/tools MUST be a strict subset of parent.allowedActions
  const parentHasWildcard = parent.allowedActions.includes('*');
  if (!parentHasWildcard) {
    const parentActionSet = new Set(parent.allowedActions);
    for (const action of child.allowedActions) {
      if (action === '*' || !parentActionSet.has(action)) {
        return {
          ok: false,
          code: 'DELEGATION_ATTENUATION_VIOLATION',
          reason: `Child action "${action}" exceeds parent allowedActions [${parent.allowedActions.join(', ')}].`,
        };
      }
    }
  }
  if (child.allowedActions.length === 0) {
    return {
      ok: false,
      code: 'DELEGATION_ATTENUATION_VIOLATION',
      reason: 'Child delegation must declare at least one allowed action.',
    };
  }

  // 2. Origins: if parent constrains allowedOrigins, child MUST constrain to a subset
  if (parent.allowedOrigins && parent.allowedOrigins.length > 0) {
    if (!child.allowedOrigins || child.allowedOrigins.length === 0) {
      return {
        ok: false,
        code: 'DELEGATION_ATTENUATION_VIOLATION',
        reason: 'Child delegation cannot remove parent allowedOrigins restriction.',
      };
    }
    const parentOrigins = new Set(parent.allowedOrigins.map((o) => o.toLowerCase().replace(/\/+$/, '')));
    for (const origin of child.allowedOrigins) {
      const norm = origin.toLowerCase().replace(/\/+$/, '');
      if (!parentOrigins.has(norm)) {
        return {
          ok: false,
          code: 'DELEGATION_ATTENUATION_VIOLATION',
          reason: `Child origin "${origin}" exceeds parent allowedOrigins.`,
        };
      }
    }
  }

  // 3. Spend cap: childCap <= remainingParentCap
  const remainingParentCap = Math.max(0, Number(parent.maxSpendUsd) - Math.max(0, Number(parentSpentUsd)));
  if (!Number.isFinite(child.maxSpendUsd) || child.maxSpendUsd < 0) {
    return {
      ok: false,
      code: 'DELEGATION_ATTENUATION_VIOLATION',
      reason: 'Child maxSpendUsd must be a non-negative finite number.',
    };
  }
  if (child.maxSpendUsd > remainingParentCap + 1e-9) {
    return {
      ok: false,
      code: 'DELEGATION_ATTENUATION_VIOLATION',
      reason: `Child maxSpendUsd ($${child.maxSpendUsd}) exceeds remaining parent cap ($${remainingParentCap}).`,
    };
  }

  // 4. TTL: childExpiry <= parentExpiry
  const parentExp = Date.parse(parent.expiresAt);
  const childExp = Date.parse(child.expiresAt);
  if (!Number.isFinite(parentExp) || !Number.isFinite(childExp)) {
    return {
      ok: false,
      code: 'DELEGATION_ATTENUATION_VIOLATION',
      reason: 'Delegation expiresAt must be a valid ISO-8601 timestamp.',
    };
  }
  if (childExp > parentExp) {
    return {
      ok: false,
      code: 'DELEGATION_ATTENUATION_VIOLATION',
      reason: `Child expiresAt (${child.expiresAt}) exceeds parent expiresAt (${parent.expiresAt}).`,
    };
  }

  return { ok: true };
}

export interface IssueRootHumanDelegationInput {
  linkId?: string;
  rootHumanDid: string;
  delegateDid: string;
  capabilities: DelegationCapabilities;
  maxDelegationDepth?: number;
  privateKey: KeyObject | string;
  publicKey?: KeyObject | string;
  alg?: 'ed25519' | 'es256';
  issuedAt?: string;
}

/**
 * Issues a depth-0 root human delegation chain (`Human -> Boss / Primary Agent`).
 */
export function issueRootHumanDelegation(input: IssueRootHumanDelegationInput): DelegationChain {
  const depthCap = input.maxDelegationDepth ?? DEFAULT_MAX_DELEGATION_DEPTH;
  if (!Number.isInteger(depthCap) || depthCap < 0 || depthCap > ABSOLUTE_MAX_DELEGATION_DEPTH) {
    throw new DelegationAttenuationError(
      'DELEGATION_DEPTH_EXCEEDED',
      `maxDelegationDepth must be an integer between 0 and ${ABSOLUTE_MAX_DELEGATION_DEPTH} (got ${depthCap}).`,
    );
  }
  const normalizedCap = normalizeCapabilities(input.capabilities);
  if (normalizedCap.allowedActions.length === 0) {
    throw new DelegationAttenuationError(
      'DELEGATION_ATTENUATION_VIOLATION',
      'Root delegation must specify at least one allowed action.',
    );
  }

  const body: DelegationLinkBody = {
    schema: DELEGATION_LINK_SCHEMA,
    linkId: input.linkId?.trim() || `del_root_${randomUUID().slice(0, 10)}`,
    depth: 0,
    maxDelegationDepth: depthCap,
    rootHumanDid: input.rootHumanDid.trim(),
    issuerDid: input.rootHumanDid.trim(),
    delegateDid: input.delegateDid.trim(),
    capabilities: normalizedCap,
    issuedAt: input.issuedAt ?? new Date().toISOString(),
  };
  const signed = signDelegationBody(body, {
    privateKey: input.privateKey,
    publicKey: input.publicKey,
    alg: input.alg,
  });

  return {
    rootHumanDid: body.rootHumanDid,
    links: [signed],
    chainDigest: computeDelegationChainDigest([signed]),
  };
}

export interface IssueChildDelegationInput {
  parentChain: DelegationChain;
  linkId?: string;
  delegateDid: string;
  capabilities: DelegationCapabilities;
  /** Spend already consumed by the parent before delegating (reduces remaining parent cap). */
  parentSpentUsd?: number;
  maxDelegationDepth?: number;
  parentPrivateKey: KeyObject | string;
  parentPublicKey?: KeyObject | string;
  alg?: 'ed25519' | 'es256';
  issuedAt?: string;
  revocations?: DelegationRevocationRegistry;
  nowMs?: number;
}

/**
 * Extends a verified `DelegationChain` by issuing a strictly attenuated child link.
 * Fails closed with `DELEGATION_DEPTH_EXCEEDED`, `DELEGATION_ATTENUATION_VIOLATION`, or `DELEGATION_CHAIN_REVOKED`.
 */
export function issueChildDelegation(input: IssueChildDelegationInput): DelegationChain {
  const parentCheck = verifyDelegationChain(input.parentChain, {
    revocations: input.revocations,
    nowMs: input.nowMs,
  });
  if (!parentCheck.valid) {
    throw new DelegationAttenuationError(parentCheck.code, parentCheck.reason);
  }

  const parentLink = input.parentChain.links[input.parentChain.links.length - 1];
  const nextDepth = parentLink.depth + 1;
  const effectiveMaxDepth = Math.min(
    parentLink.maxDelegationDepth,
    input.maxDelegationDepth ?? parentLink.maxDelegationDepth,
    ABSOLUTE_MAX_DELEGATION_DEPTH,
  );

  if (nextDepth > parentLink.maxDelegationDepth || nextDepth > ABSOLUTE_MAX_DELEGATION_DEPTH) {
    throw new DelegationAttenuationError(
      'DELEGATION_DEPTH_EXCEEDED',
      `Cannot delegate at depth ${nextDepth}: exceeds maxDelegationDepth (${parentLink.maxDelegationDepth}).`,
    );
  }

  const normalizedCap = normalizeCapabilities(input.capabilities);
  const attenuation = checkDelegationAttenuation(
    parentLink.capabilities,
    normalizedCap,
    input.parentSpentUsd ?? 0,
  );
  if (!attenuation.ok) {
    throw new DelegationAttenuationError(attenuation.code, attenuation.reason);
  }

  const body: DelegationLinkBody = {
    schema: DELEGATION_LINK_SCHEMA,
    linkId: input.linkId?.trim() || `del_hop${nextDepth}_${randomUUID().slice(0, 10)}`,
    depth: nextDepth,
    maxDelegationDepth: effectiveMaxDepth,
    rootHumanDid: input.parentChain.rootHumanDid,
    issuerDid: parentLink.delegateDid,
    delegateDid: input.delegateDid.trim(),
    parentLinkId: parentLink.linkId,
    parentLinkDigest: parentLink.linkDigest,
    capabilities: normalizedCap,
    issuedAt: input.issuedAt ?? new Date().toISOString(),
  };

  const signedChild = signDelegationBody(body, {
    privateKey: input.parentPrivateKey,
    publicKey: input.parentPublicKey,
    alg: input.alg,
  });

  const links = [...input.parentChain.links, signedChild];
  return {
    rootHumanDid: input.parentChain.rootHumanDid,
    links,
    chainDigest: computeDelegationChainDigest(links),
  };
}

export interface VerifyDelegationChainOptions {
  revocations?: DelegationRevocationRegistry;
  nowMs?: number;
  /** Optional action to enforce against the effective leaf capabilities. */
  action?: string;
  /** Optional HTTPS origin to enforce against the effective leaf capabilities. */
  origin?: string;
  /** Optional USD spend amount to enforce against the effective leaf maxSpendUsd. */
  amountUsd?: number;
  /** Optional expected leaf delegate DID. */
  expectedDelegateDid?: string;
  /**
   * Strongly recommended root-of-trust allowlist of trusted root human SPKI PEM public keys.
   * When provided, depth-0 `link.publicKeyPem` MUST match one of these keys (fails closed with `UNTRUSTED_DELEGATION_ROOT`).
   */
  trustedRootPublicKeys?: string[];
  /**
   * Optional DID-to-SPKI-PEM key resolver enforcing cryptographic issuer key binding on every hop.
   * When provided, every link's `publicKeyPem` MUST match the resolved key for `link.issuerDid`.
   */
  resolvePublicKey?: (did: string) => string | undefined;
}

export type VerifyDelegationChainResult =
  | {
      valid: true;
      rootHumanDid: string;
      effectiveLeafDid: string;
      depth: number;
      chainDigest: string;
      effectiveCapabilities: DelegationCapabilities;
    }
  | {
      valid: false;
      code: DelegationErrorCode;
      reason: string;
      failedAtDepth?: number;
    };

/**
 * Cryptographically verifies an entire hierarchical `DelegationChain` from depth 0 (root human)
 * to the leaf agent, enforcing depth caps, signature integrity, strict subset attenuation at
 * every hop, expiration, and instant cascading revocation.
 */
function normalizeSpkiDerHex(pem: string): string | null {
  try {
    return createPublicKey(pem).export({ type: 'spki', format: 'der' }).toString('hex');
  } catch {
    return null;
  }
}

export function verifyDelegationChain(
  chain: DelegationChain,
  options: VerifyDelegationChainOptions = {},
): VerifyDelegationChainResult {
  if (!chain || !Array.isArray(chain.links) || chain.links.length === 0) {
    return {
      valid: false,
      code: 'DELEGATION_CHAIN_BROKEN',
      reason: 'Delegation chain must contain at least one signed link.',
    };
  }

  const nowMs = options.nowMs ?? Date.now();
  const rev = options.revocations;

  // Check root human revocation first (instant cascading revocation)
  if (rev?.isRevoked(chain.rootHumanDid)) {
    const entry = rev.getRevocation(chain.rootHumanDid);
    return {
      valid: false,
      code: 'DELEGATION_CHAIN_REVOKED',
      reason: `Root human DID "${chain.rootHumanDid}" revoked (${entry?.reason ?? 'revoked'}).`,
      failedAtDepth: 0,
    };
  }

  const expectedChainDigest = computeDelegationChainDigest(chain.links);
  if (chain.chainDigest !== expectedChainDigest) {
    return {
      valid: false,
      code: 'DELEGATION_CHAIN_BROKEN',
      reason: 'Delegation chainDigest does not match signed links.',
    };
  }

  let prev: SignedDelegationLink | null = null;
  let rootDepthLimit = DEFAULT_MAX_DELEGATION_DEPTH;

  for (let i = 0; i < chain.links.length; i += 1) {
    const link = chain.links[i];
    if (link.schema !== DELEGATION_LINK_SCHEMA) {
      return {
        valid: false,
        code: 'DELEGATION_CHAIN_BROKEN',
        reason: `Unsupported delegation link schema at depth ${i}.`,
        failedAtDepth: i,
      };
    }
    if (link.depth !== i) {
      return {
        valid: false,
        code: 'DELEGATION_CHAIN_BROKEN',
        reason: `Expected contiguous depth ${i}, got ${link.depth}.`,
        failedAtDepth: i,
      };
    }
    if (link.rootHumanDid !== chain.rootHumanDid) {
      return {
        valid: false,
        code: 'DELEGATION_CHAIN_BROKEN',
        reason: `Link rootHumanDid mismatch at depth ${i}.`,
        failedAtDepth: i,
      };
    }

    if (i === 0) {
      if (link.issuerDid !== chain.rootHumanDid) {
        return {
          valid: false,
          code: 'DELEGATION_CHAIN_BROKEN',
          reason: 'Depth-0 link issuerDid must match rootHumanDid.',
          failedAtDepth: 0,
        };
      }
      if (link.maxDelegationDepth < 0 || link.maxDelegationDepth > ABSOLUTE_MAX_DELEGATION_DEPTH) {
        return {
          valid: false,
          code: 'DELEGATION_DEPTH_EXCEEDED',
          reason: `Root maxDelegationDepth (${link.maxDelegationDepth}) exceeds absolute limit (${ABSOLUTE_MAX_DELEGATION_DEPTH}).`,
          failedAtDepth: 0,
        };
      }
      rootDepthLimit = link.maxDelegationDepth;
    } else if (prev) {
      if (i > rootDepthLimit || i > prev.maxDelegationDepth || i > ABSOLUTE_MAX_DELEGATION_DEPTH) {
        return {
          valid: false,
          code: 'DELEGATION_DEPTH_EXCEEDED',
          reason: `Delegation depth ${i} exceeds configured maxDelegationDepth (${Math.min(rootDepthLimit, prev.maxDelegationDepth)}).`,
          failedAtDepth: i,
        };
      }
      if (link.parentLinkId !== prev.linkId || link.parentLinkDigest !== prev.linkDigest) {
        return {
          valid: false,
          code: 'DELEGATION_CHAIN_BROKEN',
          reason: `Broken parent link reference at depth ${i}.`,
          failedAtDepth: i,
        };
      }
      if (link.issuerDid !== prev.delegateDid) {
        return {
          valid: false,
          code: 'DELEGATION_CHAIN_BROKEN',
          reason: `Issuer DID "${link.issuerDid}" at depth ${i} does not match parent delegate "${prev.delegateDid}".`,
          failedAtDepth: i,
        };
      }
      if (link.maxDelegationDepth > prev.maxDelegationDepth) {
        return {
          valid: false,
          code: 'DELEGATION_ATTENUATION_VIOLATION',
          reason: `Child maxDelegationDepth (${link.maxDelegationDepth}) cannot exceed parent (${prev.maxDelegationDepth}).`,
          failedAtDepth: i,
        };
      }
      const attenuation = checkDelegationAttenuation(prev.capabilities, link.capabilities);
      if (!attenuation.ok) {
        return {
          valid: false,
          code: attenuation.code,
          reason: attenuation.reason,
          failedAtDepth: i,
        };
      }
    }

    // Cascading revocation check at every link (linkId, issuerDid, delegateDid)
    if (rev) {
      for (const idToCheck of [link.linkId, link.issuerDid, link.delegateDid]) {
        if (rev.isRevoked(idToCheck)) {
          const entry = rev.getRevocation(idToCheck);
          return {
            valid: false,
            code: 'DELEGATION_CHAIN_REVOKED',
            reason: `Delegation node "${idToCheck}" at depth ${i} is revoked (${entry?.reason ?? 'revoked'}).`,
            failedAtDepth: i,
          };
        }
      }
    }

    if (!verifyLinkSignature(link)) {
      return {
        valid: false,
        code: 'INVALID_DELEGATION_SIGNATURE',
        reason: `Invalid cryptographic signature on delegation link "${link.linkId}" at depth ${i}.`,
        failedAtDepth: i,
      };
    }

    if (i === 0 && options.trustedRootPublicKeys !== undefined) {
      const linkSpki = normalizeSpkiDerHex(link.publicKeyPem);
      const trustedSet = new Set(
        options.trustedRootPublicKeys
          .map((k) => normalizeSpkiDerHex(k))
          .filter((k): k is string => k !== null),
      );
      if (!linkSpki || !trustedSet.has(linkSpki)) {
        return {
          valid: false,
          code: 'UNTRUSTED_DELEGATION_ROOT',
          reason: `Root delegation link "${link.linkId}" signer key is not in trustedRootPublicKeys.`,
          failedAtDepth: 0,
        };
      }
    }

    if (options.resolvePublicKey) {
      const expectedPem = options.resolvePublicKey(link.issuerDid);
      const expectedSpki = expectedPem ? normalizeSpkiDerHex(expectedPem) : null;
      const actualSpki = normalizeSpkiDerHex(link.publicKeyPem);
      if (!expectedSpki || !actualSpki || expectedSpki !== actualSpki) {
        return {
          valid: false,
          code: 'INVALID_DELEGATION_SIGNATURE',
          reason: `Delegation link "${link.linkId}" at depth ${i} publicKeyPem does not match resolved key for issuerDid "${link.issuerDid}".`,
          failedAtDepth: i,
        };
      }
    }

    const expMs = Date.parse(link.capabilities.expiresAt);
    if (!Number.isFinite(expMs) || expMs <= nowMs) {
      return {
        valid: false,
        code: 'DELEGATION_EXPIRED',
        reason: `Delegation link "${link.linkId}" at depth ${i} expired at ${link.capabilities.expiresAt}.`,
        failedAtDepth: i,
      };
    }

    prev = link;
  }

  const leaf = chain.links[chain.links.length - 1];
  if (options.expectedDelegateDid && leaf.delegateDid !== options.expectedDelegateDid) {
    return {
      valid: false,
      code: 'DELEGATION_CHAIN_BROKEN',
      reason: `Leaf delegate "${leaf.delegateDid}" does not match expected delegate "${options.expectedDelegateDid}".`,
      failedAtDepth: leaf.depth,
    };
  }

  if (options.action) {
    const allowed = leaf.capabilities.allowedActions;
    if (!allowed.includes('*') && !allowed.includes(options.action)) {
      return {
        valid: false,
        code: 'ACTION_NOT_ALLOWED',
        reason: `Action "${options.action}" is not permitted by leaf delegation "${leaf.linkId}".`,
        failedAtDepth: leaf.depth,
      };
    }
  }

  if (options.origin && leaf.capabilities.allowedOrigins && leaf.capabilities.allowedOrigins.length > 0) {
    const normOrigin = options.origin.trim().toLowerCase().replace(/\/+$/, '');
    const allowedOrigins = new Set(leaf.capabilities.allowedOrigins.map((o) => o.toLowerCase().replace(/\/+$/, '')));
    if (!allowedOrigins.has(normOrigin)) {
      return {
        valid: false,
        code: 'ORIGIN_NOT_ALLOWED',
        reason: `Origin "${options.origin}" is outside leaf delegation allowedOrigins.`,
        failedAtDepth: leaf.depth,
      };
    }
  }

  if (typeof options.amountUsd === 'number') {
    if (!Number.isFinite(options.amountUsd) || options.amountUsd < 0) {
      return {
        valid: false,
        code: 'SPEND_CAP_EXCEEDED',
        reason: `Requested spend amount must be a non-negative finite number (got ${options.amountUsd}).`,
        failedAtDepth: leaf.depth,
      };
    }
    if (options.amountUsd > leaf.capabilities.maxSpendUsd + 1e-9) {
      return {
        valid: false,
        code: 'SPEND_CAP_EXCEEDED',
        reason: `Requested spend $${options.amountUsd} exceeds leaf delegation cap $${leaf.capabilities.maxSpendUsd}.`,
        failedAtDepth: leaf.depth,
      };
    }
  }

  return {
    valid: true,
    rootHumanDid: chain.rootHumanDid,
    effectiveLeafDid: leaf.delegateDid,
    depth: leaf.depth,
    chainDigest: chain.chainDigest,
    effectiveCapabilities: leaf.capabilities,
  };
}
