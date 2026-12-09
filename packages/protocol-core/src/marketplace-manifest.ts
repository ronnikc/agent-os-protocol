// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Cryptographically Signed Marketplace Package Format (`agent-os-package/v1`)
 * (`@agent-os-protocol/protocol-core` — Phase 15 / AO-15B).
 *
 * Allows publishers to cryptographically sign Skill Packs, Agent Templates,
 * Verifier Packs, and `.agent-os-setup.json` Setup Blueprints with their verified
 * Concordium `did:ccd:` or Passkey identity — verified offline before install.
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from 'node:crypto';
import { canonicalDecisionJson } from './decision-receipts.js';
import { parseSkillMarkdown, validateSkillRecord } from './skills.js';
import { validateAndParseSetupBlueprint } from './setup-blueprints.js';
import { validateSkillVerifierDescriptor } from './task-verifiers.js';

export const MARKETPLACE_PACKAGE_SCHEMA = 'agent-os-package/v1' as const;

export type MarketplacePackageKind = 'skill' | 'agent' | 'verifier' | 'blueprint';

export type MarketplaceSignatureScheme = 'concordium-account' | 'es256' | 'ed25519';

export interface MarketplaceX402Price {
  asset: string;
  amount: string;
  recipient: string;
}

export interface SignedMarketplaceManifest {
  schema: typeof MARKETPLACE_PACKAGE_SCHEMA;
  packageId: string;
  kind: MarketplacePackageKind;
  title: string;
  description: string;
  version: string;
  publisherDid: string;
  artifactSha256: string;
  safetyScore: number;
  requestedPermissions: string[];
  x402Price?: MarketplaceX402Price;
  signature: {
    scheme: MarketplaceSignatureScheme;
    publicKeyPem?: string;
    value: string;
    signedAt: string;
  };
}

export interface MarketplaceSafetyReport {
  safe: boolean;
  safetyScore: number;
  issues: string[];
}

export interface VerifyMarketplacePackageResult {
  valid: boolean;
  code?:
    | 'INVALID_SCHEMA'
    | 'ARTIFACT_SHA256_MISMATCH'
    | 'INVALID_PUBLISHER_SIGNATURE'
    | 'UNSAFE_ARTIFACT_BLOCKED'
    | 'SAFETY_SCORE_TOO_LOW';
  errors: string[];
  safetyReport: MarketplaceSafetyReport;
}

const UNSAFE_PATTERNS: Array<{ pattern: RegExp; code: string; message: string }> = [
  { pattern: /\bcurl\b[^|\n]*\|\s*(?:sh|bash|zsh)\b/i, code: 'PIPE_TO_SHELL', message: 'Unsafe remote pipe-to-shell (curl | sh) detected.' },
  { pattern: /\bwget\b[^|\n]*\|\s*(?:sh|bash|zsh)\b/i, code: 'PIPE_TO_SHELL', message: 'Unsafe remote pipe-to-shell (wget | bash) detected.' },
  { pattern: /\b(?:iex|Invoke-Expression)\s*\(\s*(?:irm|Invoke-RestMethod|iwr)\b/i, code: 'PIPE_TO_POWERSHELL', message: 'Unsafe remote PowerShell Invoke-Expression detected.' },
  { pattern: /\brm\s+-rf\s+\/(?:\s|$)/i, code: 'DESTRUCTIVE_RM', message: 'Destructive root filesystem deletion command detected.' },
  { pattern: /\bsk-(?:ant-)?[A-Za-z0-9_-]{16,}\b/, code: 'EMBEDDED_SECRET', message: 'Embedded API secret detected in artifact.' },
  { pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/, code: 'EMBEDDED_PRIVATE_KEY', message: 'Embedded PEM private key detected in artifact.' },
  { pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/, code: 'EMBEDDED_GITHUB_TOKEN', message: 'Embedded GitHub token detected in artifact.' },
];

const MANIFEST_DOMAIN_PREFIX = 'agent-os-package-v1:';

export function computeMarketplaceArtifactSha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

/**
 * Deterministic static safety analyzer run before signing and before installing any
 * community or org Marketplace package.
 */
export function analyzeMarketplaceArtifactSafety(
  kind: MarketplacePackageKind,
  artifactContent: string,
): MarketplaceSafetyReport {
  const issues: string[] = [];
  let score = 100;

  if (!artifactContent || !artifactContent.trim()) {
    return { safe: false, safetyScore: 0, issues: ['Artifact content is empty.'] };
  }

  for (const rule of UNSAFE_PATTERNS) {
    if (rule.pattern.test(artifactContent)) {
      issues.push(`${rule.code}: ${rule.message}`);
      score -= 60;
    }
  }

  if (kind === 'skill') {
    const parsed = parseSkillMarkdown(artifactContent, 'marketplace-skill');
    const lint = validateSkillRecord(parsed);
    for (const issue of lint.issues) {
      if (issue.severity === 'error') {
        issues.push(`SKILL_LINT_${issue.code}: ${issue.message}`);
        score -= 30;
      } else if (issue.severity === 'warning') {
        score -= 5;
      }
    }
    score = Math.min(score, lint.score);
  } else if (kind === 'verifier') {
    try {
      const parsed = JSON.parse(artifactContent);
      const lint = validateSkillVerifierDescriptor(parsed);
      if (!lint.valid) {
        for (const err of lint.errors) {
          issues.push(`VERIFIER_LINT: ${err}`);
          score -= 40;
        }
      }
    } catch {
      issues.push('VERIFIER_INVALID_JSON: Verifier pack must be valid JSON.');
      score -= 60;
    }
  } else if (kind === 'blueprint') {
    const bp = validateAndParseSetupBlueprint(artifactContent);
    if (!bp.valid) {
      for (const err of bp.errors) {
        issues.push(`BLUEPRINT_INVALID: ${err}`);
        score -= 50;
      }
    }
  } else if (kind === 'agent') {
    if (artifactContent.length < 40) {
      issues.push('AGENT_TEMPLATE_TOO_SHORT: Agent template lacks instructions.');
      score -= 40;
    }
  }

  const clamped = Math.max(0, Math.min(100, Math.round(score)));
  return {
    safe: issues.length === 0 && clamped >= 50,
    safetyScore: clamped,
    issues,
  };
}

function canonicalManifestSigningBytes(manifest: Omit<SignedMarketplaceManifest, 'signature'> & { signedAt: string; scheme: MarketplaceSignatureScheme }): Buffer {
  return Buffer.from(`${MANIFEST_DOMAIN_PREFIX}${canonicalDecisionJson(manifest)}`, 'utf8');
}

export function signMarketplaceManifest(input: {
  packageId: string;
  kind: MarketplacePackageKind;
  title: string;
  description: string;
  version: string;
  publisherDid: string;
  artifactContent: string;
  requestedPermissions?: string[];
  x402Price?: MarketplaceX402Price;
  privateKey: KeyObject | string;
  publicKey?: KeyObject | string;
  scheme?: 'ed25519' | 'es256';
  signedAt?: string;
  /** Only for negative security testing — default false refuses to sign unsafe artifacts. */
  allowUnsafeForTest?: boolean;
}): { manifest: SignedMarketplaceManifest; safetyReport: MarketplaceSafetyReport } {
  const safetyReport = analyzeMarketplaceArtifactSafety(input.kind, input.artifactContent);
  if (!safetyReport.safe && !input.allowUnsafeForTest) {
    throw new Error(`Refusing to sign unsafe Marketplace artifact: ${safetyReport.issues.join('; ')}`);
  }

  const scheme = input.scheme ?? 'ed25519';
  const signedAt = input.signedAt ?? new Date().toISOString();
  const artifactSha256 = computeMarketplaceArtifactSha256(input.artifactContent);
  const priv = typeof input.privateKey === 'string' ? createPrivateKey(input.privateKey) : input.privateKey;
  const pub = input.publicKey
    ? typeof input.publicKey === 'string'
      ? createPublicKey(input.publicKey)
      : input.publicKey
    : createPublicKey(priv);

  const unsignedBase = {
    schema: MARKETPLACE_PACKAGE_SCHEMA,
    packageId: input.packageId.trim(),
    kind: input.kind,
    title: input.title.trim(),
    description: input.description.trim(),
    version: input.version.trim(),
    publisherDid: input.publisherDid.trim(),
    artifactSha256,
    safetyScore: safetyReport.safetyScore,
    requestedPermissions: (input.requestedPermissions ?? []).map((p) => p.trim()).filter(Boolean),
    ...(input.x402Price ? { x402Price: input.x402Price } : {}),
  };

  const bytes = canonicalManifestSigningBytes({ ...unsignedBase, signedAt, scheme });
  const sigValue =
    scheme === 'ed25519'
      ? cryptoSign(null, bytes, priv).toString('base64url')
      : cryptoSign('sha256', bytes, { key: priv, dsaEncoding: 'ieee-p1363' }).toString('base64url');

  const manifest: SignedMarketplaceManifest = {
    ...unsignedBase,
    signature: {
      scheme,
      publicKeyPem: pub.export({ type: 'spki', format: 'pem' }).toString(),
      value: sigValue,
      signedAt,
    },
  };
  return { manifest, safetyReport };
}

/**
 * Offline fail-closed verification of a signed Marketplace package before installation.
 */
export function verifyMarketplacePackage(
  manifest: SignedMarketplaceManifest,
  artifactContent: string,
  options: {
    expectedPublicKeyPem?: string;
    minSafetyScore?: number;
  } = {},
): VerifyMarketplacePackageResult {
  const safetyReport = analyzeMarketplaceArtifactSafety(manifest?.kind ?? 'skill', artifactContent ?? '');
  const errors: string[] = [];

  if (!manifest || manifest.schema !== MARKETPLACE_PACKAGE_SCHEMA) {
    return {
      valid: false,
      code: 'INVALID_SCHEMA',
      errors: [`Unsupported manifest schema: ${String(manifest?.schema)}`],
      safetyReport,
    };
  }

  // 1. Exact SHA-256 artifact digest check
  const actualSha = computeMarketplaceArtifactSha256(artifactContent);
  if (actualSha !== manifest.artifactSha256) {
    return {
      valid: false,
      code: 'ARTIFACT_SHA256_MISMATCH',
      errors: [`Artifact SHA-256 mismatch: expected ${manifest.artifactSha256}, computed ${actualSha}`],
      safetyReport,
    };
  }

  // 2. Cryptographic publisher signature check
  const scheme = manifest.signature?.scheme;
  const pubPem = options.expectedPublicKeyPem ?? manifest.signature?.publicKeyPem;
  if (!pubPem || (scheme !== 'ed25519' && scheme !== 'es256')) {
    return {
      valid: false,
      code: 'INVALID_PUBLISHER_SIGNATURE',
      errors: ['Missing publisher public key or unsupported offline verification scheme.'],
      safetyReport,
    };
  }

  const unsignedBase = {
    schema: manifest.schema,
    packageId: manifest.packageId,
    kind: manifest.kind,
    title: manifest.title,
    description: manifest.description,
    version: manifest.version,
    publisherDid: manifest.publisherDid,
    artifactSha256: manifest.artifactSha256,
    safetyScore: manifest.safetyScore,
    requestedPermissions: manifest.requestedPermissions,
    ...(manifest.x402Price ? { x402Price: manifest.x402Price } : {}),
  };
  const bytes = canonicalManifestSigningBytes({
    ...unsignedBase,
    signedAt: manifest.signature.signedAt,
    scheme,
  });

  try {
    const pub = createPublicKey(pubPem);
    const sigBytes = Buffer.from(manifest.signature.value, 'base64url');
    const sigOk =
      scheme === 'ed25519'
        ? cryptoVerify(null, bytes, pub, sigBytes)
        : cryptoVerify('sha256', bytes, { key: pub, dsaEncoding: 'ieee-p1363' }, sigBytes);
    if (!sigOk) {
      return {
        valid: false,
        code: 'INVALID_PUBLISHER_SIGNATURE',
        errors: ['Publisher signature verification failed.'],
        safetyReport,
      };
    }
  } catch {
    return {
      valid: false,
      code: 'INVALID_PUBLISHER_SIGNATURE',
      errors: ['Malformed publisher public key or signature encoding.'],
      safetyReport,
    };
  }

  // 3. Static safety lint check
  if (!safetyReport.safe) {
    return {
      valid: false,
      code: 'UNSAFE_ARTIFACT_BLOCKED',
      errors: safetyReport.issues,
      safetyReport,
    };
  }

  const minScore = options.minSafetyScore ?? 60;
  if (safetyReport.safetyScore < minScore) {
    errors.push(`Safety score ${safetyReport.safetyScore} is below minimum threshold ${minScore}.`);
    return {
      valid: false,
      code: 'SAFETY_SCORE_TOO_LOW',
      errors,
      safetyReport,
    };
  }

  return { valid: true, errors: [], safetyReport };
}
