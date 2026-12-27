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

export interface PluginHookDeclaration {
  id: string;
  event: 'pre_tool' | 'post_tool' | 'pre_commit' | 'post_review' | 'on_session_start';
  command: string;
  description: string;
  requiredPermissions?: string[];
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
  /** Phase 49 (`P03`): optional executable hooks — ALWAYS disabled by default until separately approved. */
  hooks?: PluginHookDeclaration[];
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
  hooks?: PluginHookDeclaration[];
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
    ...(Array.isArray(input.hooks) && input.hooks.length > 0 ? { hooks: input.hooks } : {}),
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
    ...(Array.isArray(manifest.hooks) && manifest.hooks.length > 0 ? { hooks: manifest.hooks } : {}),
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

// ── Phase 49 / Sprint 49.0.3 (`P03`) — Signed Plugin Install Preview & Disabled-by-Default Hooks ──

export const PLUGIN_INSTALL_PREVIEW_SCHEMA = 'agent-os/plugin-install-preview/v1' as const;

export type PluginInstallErrorCode =
  | 'PLUGIN_SIGNATURE_INVALID'
  | 'PLUGIN_UNTRUSTED_PUBLISHER'
  | 'PLUGIN_SAFETY_BLOCKED'
  | 'PLUGIN_POLICY_BLOCKED'
  | 'PLUGIN_PREVIEW_DRIFT'
  | 'PLUGIN_APPROVAL_REQUIRED'
  | 'PLUGIN_HOOKS_APPROVAL_REQUIRED'
  | 'PLUGIN_HOOK_NOT_FOUND';

export class PluginInstallError extends Error {
  public readonly status: number;
  public readonly code: PluginInstallErrorCode;

  constructor(status: number, code: PluginInstallErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'PluginInstallError';
    this.status = status;
    this.code = code;
  }
}

export type PublisherTrustStatus =
  | 'trusted_pinned_publisher'
  | 'untrusted_self_supplied_key'
  | 'invalid_signature';

export interface PluginPermissionDiff {
  alreadyAllowed: string[];
  newlyRequested: string[];
  blockedByPolicy: string[];
}

export interface PluginHookPreviewItem {
  id: string;
  event: PluginHookDeclaration['event'];
  command: string;
  description: string;
  enabled: false;
  approvalStatus: 'disabled_pending_separate_approval';
  blockedCode: 'PLUGIN_HOOKS_APPROVAL_REQUIRED';
}

export interface SignedPluginInstallPreview {
  schema: typeof PLUGIN_INSTALL_PREVIEW_SCHEMA;
  packageId: string;
  kind: MarketplacePackageKind;
  title: string;
  version: string;
  publisherDid: string;
  artifactSha256: string;
  signatureValid: boolean;
  /** Valid signature proves cryptographic provenance ONLY — never hook execution rights. */
  signatureProvesProvenanceOnly: true;
  publisherTrust: PublisherTrustStatus;
  verificationCode?: VerifyMarketplacePackageResult['code'];
  verificationErrors: string[];
  safetyReport: MarketplaceSafetyReport;
  permissionDiff: PluginPermissionDiff;
  hooks: PluginHookPreviewItem[];
  hooksDisabledByDefault: true;
  separateHookApprovalRequired: boolean;
  installAllowed: boolean;
  installBlockReason?: string;
  installPreviewDigest: string;
  hooksDigest: string;
}

export interface InstalledSignedPluginRecord {
  schema: typeof PLUGIN_INSTALL_PREVIEW_SCHEMA;
  packageId: string;
  version: string;
  publisherDid: string;
  publisherTrust: PublisherTrustStatus;
  artifactSha256: string;
  installedAt: string;
  installedBy: string;
  installPreviewDigest: string;
  approvedPermissions: string[];
  hooks: Array<{
    id: string;
    event: PluginHookDeclaration['event'];
    command: string;
    description: string;
    enabled: boolean;
    approvedAt: string | null;
    approvedBy: string | null;
  }>;
  hooksDigest: string;
}

/**
 * Generates an offline, fail-closed install preview for a signed Marketplace plugin bundle.
 * Discloses publisher trust, static safety report, permission diff against workspace policy,
 * and locks all executable hooks to `enabled: false` (`PLUGIN_HOOKS_APPROVAL_REQUIRED`).
 */
export function previewSignedPluginInstall(input: {
  manifest: SignedMarketplaceManifest;
  artifactContent: string;
  /** Pinned trusted publisher public keys keyed by `publisherDid`. */
  trustedPublisherKeys?: Record<string, string>;
  /** Permissions already granted by workspace policy. */
  workspaceAllowedPermissions?: readonly string[];
  /** Permissions explicitly forbidden by workspace policy (e.g. `net:egress` in `local_only`). */
  workspaceBlockedPermissions?: readonly string[];
  /** When true, require publisher key to be pinned in `trustedPublisherKeys` for install. */
  requirePinnedPublisher?: boolean;
  minSafetyScore?: number;
}): SignedPluginInstallPreview {
  const pinnedKey = input.trustedPublisherKeys?.[input.manifest.publisherDid];
  const verifyRes = verifyMarketplacePackage(input.manifest, input.artifactContent, {
    expectedPublicKeyPem: pinnedKey,
    minSafetyScore: input.minSafetyScore,
  });

  const signatureValid = verifyRes.code !== 'INVALID_PUBLISHER_SIGNATURE'
    && verifyRes.code !== 'ARTIFACT_SHA256_MISMATCH'
    && verifyRes.code !== 'INVALID_SCHEMA';

  const publisherTrust: PublisherTrustStatus = !signatureValid
    ? 'invalid_signature'
    : pinnedKey
      ? 'trusted_pinned_publisher'
      : 'untrusted_self_supplied_key';

  const allowedSet = new Set((input.workspaceAllowedPermissions ?? []).map((p) => p.trim()).filter(Boolean));
  const blockedSet = new Set((input.workspaceBlockedPermissions ?? []).map((p) => p.trim()).filter(Boolean));
  const requested = (input.manifest.requestedPermissions ?? []).map((p) => p.trim()).filter(Boolean);

  const alreadyAllowed = requested.filter((p) => allowedSet.has(p) && !blockedSet.has(p));
  const blockedByPolicy = requested.filter((p) => blockedSet.has(p));
  const newlyRequested = requested.filter((p) => !allowedSet.has(p) && !blockedSet.has(p));

  const hooks: PluginHookPreviewItem[] = (input.manifest.hooks ?? []).map((h) => ({
    id: String(h.id).trim(),
    event: h.event,
    command: String(h.command).trim(),
    description: String(h.description || '').trim(),
    enabled: false,
    approvalStatus: 'disabled_pending_separate_approval',
    blockedCode: 'PLUGIN_HOOKS_APPROVAL_REQUIRED',
  }));

  const hooksDigest = createHash('sha256')
    .update(JSON.stringify(hooks.map((h) => ({ id: h.id, event: h.event, command: h.command }))))
    .digest('hex');

  let installAllowed = verifyRes.valid && blockedByPolicy.length === 0;
  let installBlockReason: string | undefined;
  if (!verifyRes.valid) {
    installBlockReason = `${verifyRes.code}: ${verifyRes.errors.join('; ')}`;
  } else if (input.requirePinnedPublisher && publisherTrust !== 'trusted_pinned_publisher') {
    installAllowed = false;
    installBlockReason = `PLUGIN_UNTRUSTED_PUBLISHER: Publisher "${input.manifest.publisherDid}" is not pinned in trustedPublisherKeys.`;
  } else if (blockedByPolicy.length > 0) {
    installBlockReason = `PLUGIN_POLICY_BLOCKED: Requested permissions blocked by workspace policy: ${blockedByPolicy.join(', ')}.`;
  }

  const installPreviewDigest = createHash('sha256')
    .update(
      JSON.stringify({
        schema: PLUGIN_INSTALL_PREVIEW_SCHEMA,
        packageId: input.manifest.packageId,
        version: input.manifest.version,
        publisherDid: input.manifest.publisherDid,
        artifactSha256: input.manifest.artifactSha256,
        publisherTrust,
        requestedPermissions: requested,
        hooksDigest,
      }),
    )
    .digest('hex');

  return {
    schema: PLUGIN_INSTALL_PREVIEW_SCHEMA,
    packageId: input.manifest.packageId,
    kind: input.manifest.kind,
    title: input.manifest.title,
    version: input.manifest.version,
    publisherDid: input.manifest.publisherDid,
    artifactSha256: input.manifest.artifactSha256,
    signatureValid,
    signatureProvesProvenanceOnly: true,
    publisherTrust,
    verificationCode: verifyRes.code,
    verificationErrors: verifyRes.errors,
    safetyReport: verifyRes.safetyReport,
    permissionDiff: {
      alreadyAllowed,
      newlyRequested,
      blockedByPolicy,
    },
    hooks,
    hooksDisabledByDefault: true,
    separateHookApprovalRequired: hooks.length > 0,
    installAllowed,
    installBlockReason,
    installPreviewDigest,
    hooksDigest,
  };
}

/**
 * Installs a verified signed plugin from its pinned install preview.
 * Always leaves executable hooks strictly DISABLED (`enabled: false`). Attempting to
 * auto-enable hooks at install time fails closed (`403 PLUGIN_HOOKS_APPROVAL_REQUIRED`).
 */
export function installSignedPluginFromPreview(
  preview: SignedPluginInstallPreview,
  approval: {
    confirmed: boolean;
    previewDigest: string;
    installedBy: string;
    /** Must NEVER be true at install time — hooks require a separate explicit approval ceremony. */
    enableHooksOnInstall?: boolean;
  },
): InstalledSignedPluginRecord {
  if (approval.enableHooksOnInstall && preview.hooks.length > 0) {
    throw new PluginInstallError(
      403,
      'PLUGIN_HOOKS_APPROVAL_REQUIRED',
      'Valid publisher signature proves provenance only. Executable hooks cannot be enabled during plugin install; approve hooks in a separate step after install.',
    );
  }
  if (!approval.confirmed) {
    throw new PluginInstallError(400, 'PLUGIN_APPROVAL_REQUIRED', 'Explicit operator confirmation is required to install plugin.');
  }
  if (approval.previewDigest !== preview.installPreviewDigest) {
    throw new PluginInstallError(409, 'PLUGIN_PREVIEW_DRIFT', 'Plugin install previewDigest mismatch; regenerate preview.');
  }
  if (!preview.signatureValid) {
    throw new PluginInstallError(403, 'PLUGIN_SIGNATURE_INVALID', preview.installBlockReason ?? 'Invalid plugin signature.');
  }
  if (!preview.safetyReport.safe) {
    throw new PluginInstallError(403, 'PLUGIN_SAFETY_BLOCKED', preview.safetyReport.issues.join('; '));
  }
  if (!preview.installAllowed) {
    const code = preview.installBlockReason?.startsWith('PLUGIN_UNTRUSTED_PUBLISHER')
      ? 'PLUGIN_UNTRUSTED_PUBLISHER'
      : 'PLUGIN_POLICY_BLOCKED';
    throw new PluginInstallError(403, code, preview.installBlockReason ?? 'Plugin install blocked by policy.');
  }

  return {
    schema: PLUGIN_INSTALL_PREVIEW_SCHEMA,
    packageId: preview.packageId,
    version: preview.version,
    publisherDid: preview.publisherDid,
    publisherTrust: preview.publisherTrust,
    artifactSha256: preview.artifactSha256,
    installedAt: new Date().toISOString(),
    installedBy: String(approval.installedBy || 'operator').trim(),
    installPreviewDigest: preview.installPreviewDigest,
    approvedPermissions: [
      ...preview.permissionDiff.alreadyAllowed,
      ...preview.permissionDiff.newlyRequested,
    ],
    hooks: preview.hooks.map((h) => ({
      id: h.id,
      event: h.event,
      command: h.command,
      description: h.description,
      enabled: false,
      approvedAt: null,
      approvedBy: null,
    })),
    hooksDigest: preview.hooksDigest,
  };
}

/**
 * Separately authorizes specific executable hooks on an already-installed signed plugin,
 * pinned to exact `artifactSha256` and `hooksDigest`.
 */
export function approvePluginHooksSeparately(
  installed: InstalledSignedPluginRecord,
  approval: {
    confirmed: boolean;
    artifactSha256: string;
    hooksDigest: string;
    hookIds: readonly string[];
    approvedBy: string;
  },
): InstalledSignedPluginRecord {
  if (!approval.confirmed) {
    throw new PluginInstallError(403, 'PLUGIN_HOOKS_APPROVAL_REQUIRED', 'Separate explicit confirmation is required to enable plugin hooks.');
  }
  if (approval.artifactSha256 !== installed.artifactSha256 || approval.hooksDigest !== installed.hooksDigest) {
    throw new PluginInstallError(409, 'PLUGIN_PREVIEW_DRIFT', 'Plugin artifact or hook definitions changed; re-review hooks before approving.');
  }
  const requestedIds = new Set(approval.hookIds.map((id) => id.trim()).filter(Boolean));
  if (requestedIds.size === 0) {
    throw new PluginInstallError(400, 'PLUGIN_HOOK_NOT_FOUND', 'Specify at least one hookId to approve.');
  }
  const existingIds = new Set(installed.hooks.map((h) => h.id));
  for (const id of requestedIds) {
    if (!existingIds.has(id)) {
      throw new PluginInstallError(404, 'PLUGIN_HOOK_NOT_FOUND', `Hook "${id}" not found on plugin "${installed.packageId}".`);
    }
  }
  const now = new Date().toISOString();
  const approvedBy = String(approval.approvedBy || 'operator').trim();
  return {
    ...installed,
    hooks: installed.hooks.map((h) =>
      requestedIds.has(h.id)
        ? { ...h, enabled: true, approvedAt: now, approvedBy }
        : h,
    ),
  };
}

/**
 * Runtime execution guard for plugin hooks — ALWAYS fails closed with
 * `403 PLUGIN_HOOKS_APPROVAL_REQUIRED` unless that specific hook received separate approval.
 */
export function assertPluginHookExecutionAllowed(
  installed: InstalledSignedPluginRecord,
  hookId: string,
): void {
  const hook = installed.hooks.find((h) => h.id === hookId);
  if (!hook) {
    throw new PluginInstallError(404, 'PLUGIN_HOOK_NOT_FOUND', `Hook "${hookId}" not declared on plugin "${installed.packageId}".`);
  }
  if (!hook.enabled || !hook.approvedAt || !hook.approvedBy) {
    throw new PluginInstallError(
      403,
      'PLUGIN_HOOKS_APPROVAL_REQUIRED',
      `Executable hook "${hookId}" on plugin "${installed.packageId}" is disabled until separately approved.`,
    );
  }
}
