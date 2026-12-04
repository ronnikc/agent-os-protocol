// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Canonical Phase 3 Origin Wallet, Trust Quality, Genesis Network Identity, and
 * OpenID4VP presentation contracts for Agent OS Protocol.
 *
 * Trust Quality Ladder (ordered highest to lowest):
 *   - `national_authority`: Derived from a regulated/government-issued Origin ID
 *     (Concordium IdP, EUDI Wallet PID, Google Wallet mDL, or Apple Wallet mDL).
 *   - `predicate_attested`: Derived from a predicate-only attestation (e.g. EU Age
 *     Attestation `age_over_18`); never promoted to full identity.
 *   - `self_asserted`: Standalone passkey or local key with no verified Origin ID.
 */

export type TrustQuality =
  | 'national_authority'
  | 'predicate_attested'
  | 'self_asserted';

export const TRUST_QUALITY_RANK: Readonly<Record<TrustQuality, number>> = {
  self_asserted: 0,
  predicate_attested: 1,
  national_authority: 2,
};

export function meetsTrustQuality(actual: TrustQuality, required: TrustQuality): boolean {
  return TRUST_QUALITY_RANK[actual] >= TRUST_QUALITY_RANK[required];
}

export type OriginWalletId =
  | 'concordium-idp'
  | 'eudi-pid'
  | 'eudi-age'
  | 'google-mdl'
  | 'apple-mdl';

export type WalletProofFormat =
  | 'concordium-web3id'
  | 'dc+sd-jwt'
  | 'mso_mdoc'
  | 'mso_mdoc_zk';

export type VerificationEnvironment = 'production' | 'testnet' | 'sandbox' | 'fixture';

export interface WalletCapabilityProfile {
  id: OriginWalletId;
  displayName: string;
  format: WalletProofFormat;
  /** Maximum trust quality this wallet profile is allowed to establish. */
  trustQuality: TrustQuality;
  supportedPredicates: string[];
  /** Whether this profile is currently enabled for verification on this server. */
  enabled: boolean;
  /** Explicit human-readable explanation whenever `enabled` is false. */
  gatedReason?: string;
  environment: VerificationEnvironment;
  protocol: 'openid4vp' | 'concordium-web3id' | 'digital-credentials-api';
}

export interface OriginPresentationRequest {
  sessionId: string;
  walletId: OriginWalletId;
  origin: string;
  tenant: string;
  purpose: string;
  policyVersion: string;
  nonce: string;
  requestedPredicates: string[];
  /** Protocol-specific request payload (e.g. OpenID4VP DCQL query / Web3 ID statement). */
  protocolRequest: Record<string, unknown>;
  createdAt: string;
  expiresAt: string;
}

export type VerdictStatus = 'pending' | 'verified' | 'rejected' | 'expired';

/**
 * Redacted, zero-PII verification verdict emitted by an Origin Wallet verifier.
 * Raw government identifiers, dates of birth, names, and full presentations MUST
 * never appear in this object or in server logs.
 */
export interface OriginVerificationVerdict {
  sessionId: string;
  status: VerdictStatus;
  walletId: OriginWalletId;
  /** Trust quality actually established (never exceeds the wallet profile ceiling). */
  trustQuality: TrustQuality;
  origin: string;
  tenant: string;
  purpose: string;
  policyVersion: string;
  verifiedPredicates: string[];
  issuerId?: string;
  issuerCountry?: string;
  statusListVersion?: string;
  /** Non-reversible pairwise hash scoped to (origin, tenant, issuer) when continuity is requested. */
  pairwiseSubjectHash?: string;
  verifiedAt?: string;
  expiresAt: string;
  reason?: string;
}

// ── Genesis-Bound Concordium Network Identity ─────────────────────────────

export const CONCORDIUM_MAINNET_GENESIS_PREFIX = '9dd9ca4d19e9393877d2c44b70f89acb';
export const CONCORDIUM_TESTNET_GENESIS_PREFIX = '4221332d34e1694168c2a0c0b3fd0f27';

export interface ValidatedNetworkRef {
  canonicalCaip2: string;
  namedNetwork?: 'mainnet' | 'testnet';
  genesisPrefix: string;
  isCustomLocalStack: boolean;
}

/**
 * Validates and canonicalizes a Concordium network reference (supporting legacy
 * named networks `mainnet`/`testnet`, CAIP-2 `ccd:<32-hex-genesis-prefix>`, and
 * full 64-hex genesis hashes for custom Local Stack chains).
 *
 * Throws on malformed or conflicting values so wrong networks never authorize
 * enrollment, registry writes, proofs, or payments.
 */
export function validateGenesisNetworkRef(
  input: string,
  expectedGenesisHash?: string,
): ValidatedNetworkRef {
  const raw = input.trim();
  if (!raw) throw new Error('Network reference is required');

  let ref: ValidatedNetworkRef;
  if (raw === 'mainnet' || raw === `ccd:${CONCORDIUM_MAINNET_GENESIS_PREFIX}`) {
    ref = {
      canonicalCaip2: `ccd:${CONCORDIUM_MAINNET_GENESIS_PREFIX}`,
      namedNetwork: 'mainnet',
      genesisPrefix: CONCORDIUM_MAINNET_GENESIS_PREFIX,
      isCustomLocalStack: false,
    };
  } else if (raw === 'testnet' || raw === `ccd:${CONCORDIUM_TESTNET_GENESIS_PREFIX}`) {
    ref = {
      canonicalCaip2: `ccd:${CONCORDIUM_TESTNET_GENESIS_PREFIX}`,
      namedNetwork: 'testnet',
      genesisPrefix: CONCORDIUM_TESTNET_GENESIS_PREFIX,
      isCustomLocalStack: false,
    };
  } else {
    const caipMatch = raw.match(/^ccd:([0-9a-f]{32})$/i);
    const fullHexMatch = raw.match(/^([0-9a-f]{64})$/i);
    if (!caipMatch && !fullHexMatch) {
      throw new Error(`Malformed Concordium network reference "${raw}"`);
    }
    const prefix = (caipMatch ? caipMatch[1] : fullHexMatch![1].slice(0, 32)).toLowerCase();
    const namedNetwork =
      prefix === CONCORDIUM_MAINNET_GENESIS_PREFIX
        ? 'mainnet'
        : prefix === CONCORDIUM_TESTNET_GENESIS_PREFIX
          ? 'testnet'
          : undefined;
    ref = {
      canonicalCaip2: `ccd:${prefix}`,
      ...(namedNetwork ? { namedNetwork } : {}),
      genesisPrefix: prefix,
      isCustomLocalStack: !namedNetwork,
    };
  }

  if (expectedGenesisHash) {
    const normalizedExpected = expectedGenesisHash.trim().toLowerCase();
    if (!/^[0-9a-f]{32,64}$/.test(normalizedExpected)) {
      throw new Error('Malformed expected genesis hash');
    }
    if (!normalizedExpected.startsWith(ref.genesisPrefix)) {
      throw new Error(
        `Network reference ${ref.canonicalCaip2} does not match expected genesis prefix ${normalizedExpected.slice(0, 32)}`,
      );
    }
  }

  return ref;
}

/**
 * Guard against accidental PII persistence in redacted verdicts or audit logs.
 */
const FORBIDDEN_PII_KEYS = new Set([
  'birth_date',
  'birthdate',
  'dob',
  'given_name',
  'family_name',
  'document_number',
  'personal_administrative_number',
  'portrait',
  'signature_usual_mark',
  'street_address',
  'raw_presentation',
]);

export function assertNoPiiInVerdict(verdict: unknown): void {
  const seen = new Set<unknown>();
  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (FORBIDDEN_PII_KEYS.has(key.toLowerCase())) {
        throw new Error(`Forbidden PII field "${key}" detected in redacted verdict`);
      }
      walk(value);
    }
  };
  walk(verdict);
}
