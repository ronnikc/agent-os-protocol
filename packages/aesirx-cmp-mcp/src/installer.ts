// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital
//
// Phase 4 Sprint 4.2.0 — Preview-first, idempotent, owner-reviewable AesirX CMP installer
// & configurator for JavaScript/Next.js and WordPress sites.

import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import {
  CONSENT_NEGOTIATION_PROTOCOL_VERSION,
  createSignedDisclosureManifest,
  validateDisclosureManifest,
  type DisclosureManifest,
  type DisclosurePurpose,
  type Ieee7012AgreementId,
} from '@agent-os/consent-negotiation';
import { detectSiteFramework, type DetectedFramework } from './scanner.js';

export interface PlannedFileWrite {
  relativePath: string;
  action: 'create' | 'update' | 'unchanged';
  content: string;
}

export interface InstallerToolResult {
  ok: boolean;
  framework: DetectedFramework;
  applied: boolean;
  idempotentNoOp: boolean;
  plannedWrites: PlannedFileWrite[];
  rollbackSteps: string[];
  notes: string[];
  error?: string;
}

export interface AesirxSiteConfig {
  schemaVersion: string;
  framework: DetectedFramework;
  failClosedTrackingGate: boolean;
  gpcEnforced: boolean;
  ccpaOptOutSupported: boolean;
  flags: {
    phase3Enabled: boolean;
    agentMutationsEnabled: boolean;
    phase4NegotiationEnabled: boolean;
    x401Enabled: boolean;
    x402Enabled: boolean;
  };
  verifyAndAccess: {
    enabled: boolean;
    verifierBaseUrl: string | null;
    wallets: string[];
  };
  agentNegotiation: {
    supportedIeee7012Terms: Ieee7012AgreementId[];
  };
  websiteIdSlot: {
    status: 'parked_pending_concordium_spec';
    note: string;
  };
}

const SECRET_LIKE_PATTERN = /(-----BEGIN (PRIVATE|RSA|EC|OPENSSH) KEY-----|sk_live_|sk-ant-|AIza[0-9A-Za-z_-]{35}|seed_phrase|mnemonic)/i;

function assertNoSecrets(text: string): void {
  if (SECRET_LIKE_PATTERN.test(text)) {
    throw new Error('Refusing to write private key or secret material into site CMP configuration.');
  }
}

function resolveConfigPath(workspaceDir: string, framework: DetectedFramework): string {
  if (framework === 'wordpress') {
    return join(workspaceDir, 'wp-content', 'plugins', 'aesirx-consent', 'aesirx-phase4-config.json');
  }
  return join(workspaceDir, 'aesirx-cmp.config.json');
}

function resolveManifestPath(workspaceDir: string, framework: DetectedFramework): string {
  if (framework === 'wordpress') {
    return join(workspaceDir, 'wp-content', 'plugins', 'aesirx-consent', 'aesirx-disclosure-manifest.json');
  }
  if (framework === 'nextjs-app' || framework === 'nextjs-pages' || framework === 'react-vite') {
    return join(workspaceDir, 'public', '.well-known', 'aesirx-disclosure-manifest.json');
  }
  return join(workspaceDir, '.well-known', 'aesirx-disclosure-manifest.json');
}

function defaultSiteConfig(framework: DetectedFramework): AesirxSiteConfig {
  return {
    schemaVersion: CONSENT_NEGOTIATION_PROTOCOL_VERSION,
    framework,
    failClosedTrackingGate: true,
    gpcEnforced: true,
    ccpaOptOutSupported: true,
    flags: {
      phase3Enabled: false,
      agentMutationsEnabled: false,
      phase4NegotiationEnabled: false,
      x401Enabled: false,
      x402Enabled: false,
    },
    verifyAndAccess: {
      enabled: false,
      verifierBaseUrl: null,
      wallets: [],
    },
    agentNegotiation: {
      supportedIeee7012Terms: ['IEEE-7012:SD-BASE'],
    },
    websiteIdSlot: {
      status: 'parked_pending_concordium_spec',
      note: 'Reserved for official Concordium Website ID integration (Phase 4 Sprint 4.4.0)',
    },
  };
}

async function readOrDefaultConfig(workspaceDir: string, framework: DetectedFramework): Promise<AesirxSiteConfig> {
  const cfgPath = resolveConfigPath(workspaceDir, framework);
  if (existsSync(cfgPath)) {
    try {
      return JSON.parse(await readFile(cfgPath, 'utf8')) as AesirxSiteConfig;
    } catch {
      return defaultSiteConfig(framework);
    }
  }
  return defaultSiteConfig(framework);
}

async function planOrApplyWrite(
  workspaceDir: string,
  absPath: string,
  content: string,
  apply: boolean
): Promise<PlannedFileWrite> {
  assertNoSecrets(content);
  const rel = relative(workspaceDir, absPath).replace(/\\/g, '/');
  let action: 'create' | 'update' | 'unchanged' = 'create';
  if (existsSync(absPath)) {
    const existing = await readFile(absPath, 'utf8');
    action = existing === content ? 'unchanged' : 'update';
  }
  if (apply && action !== 'unchanged') {
    await mkdir(dirname(absPath), { recursive: true });
    await writeFile(absPath, content, 'utf8');
  }
  return { relativePath: rel, action, content };
}

export async function cmpInstall(params: {
  workspaceDir: string;
  framework?: DetectedFramework;
  apply?: boolean;
}): Promise<InstallerToolResult> {
  const framework = params.framework ?? (await detectSiteFramework(params.workspaceDir));
  const apply = Boolean(params.apply);
  const cfgPath = resolveConfigPath(params.workspaceDir, framework);
  const cfg = await readOrDefaultConfig(params.workspaceDir, framework);
  const serialized = JSON.stringify(cfg, null, 2) + '\n';
  const write = await planOrApplyWrite(params.workspaceDir, cfgPath, serialized, apply);

  const notes =
    framework === 'wordpress'
      ? [
          'Install or update aesirxio/wordpress-consent-plugin and keep Phase 3/4 flags inert until configured.',
          'Preview mode is default; pass apply: true after reviewing plannedWrites.',
        ]
      : [
          'Install `aesirx-consent` (pinned release) and wrap your layout with fail-closed CMP gating.',
          'Preview mode is default; pass apply: true after reviewing plannedWrites.',
        ];

  return {
    ok: true,
    framework,
    applied: apply,
    idempotentNoOp: write.action === 'unchanged',
    plannedWrites: [write],
    rollbackSteps: [`Delete ${write.relativePath} or run cmp_rollback to revert cleanly.`],
    notes,
  };
}

export async function cmpConfigureConsent(params: {
  workspaceDir: string;
  controllerName: string;
  controllerOrigin: string;
  controllerContact: string;
  policyVersion: string;
  policyUrl: string;
  includeFirstPartyAnalytics?: boolean;
  includeCoarseInterestPersonalization?: boolean;
  apply?: boolean;
}): Promise<InstallerToolResult & { manifest?: DisclosureManifest }> {
  const framework = await detectSiteFramework(params.workspaceDir);
  const apply = Boolean(params.apply);

  const purposes: DisclosurePurpose[] = [
    {
      id: 'strictly-necessary',
      legalBasis: 'strictly-necessary',
      description: 'Session security and consent receipt storage strictly necessary to deliver requested pages.',
      dataCollected: ['session-csrf-token', 'consent-receipt-id'],
      terminalStorageItems: [
        { name: '__Host-aesirx-session', kind: 'cookie', durationSeconds: 3600, strictlyNecessary: true },
      ],
      namedRecipients: [],
      retentionDays: 1,
    },
  ];
  const terms: Ieee7012AgreementId[] = ['IEEE-7012:SD-BASE'];

  if (params.includeFirstPartyAnalytics) {
    terms.push('IEEE-7012:FIRST-PARTY-ONLY');
    purposes.push({
      id: 'first-party-analytics',
      legalBasis: 'consent',
      description: 'Aggregated first-party pageview measurement hosted by controller with zero third-party sharing.',
      dataCollected: ['page-path', 'referrer-domain'],
      terminalStorageItems: [
        { name: 'aesirx_fp_analytics', kind: 'localStorage', durationSeconds: 86400 * 30, strictlyNecessary: false },
      ],
      namedRecipients: [],
      retentionDays: 30,
      involvesSaleOrSharing: false,
      involvesCrossSiteTracking: false,
    });
  }

  if (params.includeCoarseInterestPersonalization) {
    terms.push('IEEE-7012:INTENT-PERSONALIZATION');
    purposes.push({
      id: 'personalization',
      legalBasis: 'consent',
      description: 'First-party content ordering driven solely by user-provided coarse interest categories.',
      dataCollected: ['user-coarse-interest-categories'],
      terminalStorageItems: [
        { name: 'aesirx_topic_prefs', kind: 'localStorage', durationSeconds: 86400 * 14, strictlyNecessary: false },
      ],
      namedRecipients: [],
      retentionDays: 14,
      involvesSaleOrSharing: false,
      involvesCrossSiteTracking: false,
    });
  }

  const manifest = createSignedDisclosureManifest({
    schemaVersion: CONSENT_NEGOTIATION_PROTOCOL_VERSION,
    controllerName: params.controllerName,
    controllerOrigin: params.controllerOrigin,
    controllerContact: params.controllerContact,
    policyVersion: params.policyVersion,
    policyUrl: params.policyUrl,
    supportedRegimes: ['eu-opt-in', 'us-opt-out'],
    supportedIeee7012Terms: terms,
    purposes,
    websiteIdSlot: {
      status: 'parked_pending_concordium_spec',
      note: 'Reserved for official Concordium Website ID integration (Sprint 4.4.0)',
    },
  });

  const check = validateDisclosureManifest(manifest);
  if (!check.valid) {
    return {
      ok: false,
      framework,
      applied: false,
      idempotentNoOp: false,
      plannedWrites: [],
      rollbackSteps: [],
      notes: [],
      error: check.issues.map((i) => `${i.code}: ${i.message}`).join('; '),
    };
  }

  const manifestPath = resolveManifestPath(params.workspaceDir, framework);
  const serialized = JSON.stringify(manifest, null, 2) + '\n';
  const write = await planOrApplyWrite(params.workspaceDir, manifestPath, serialized, apply);

  return {
    ok: true,
    framework,
    applied: apply,
    idempotentNoOp: write.action === 'unchanged',
    plannedWrites: [write],
    rollbackSteps: [`Remove ${write.relativePath} or revert to previous policyVersion.`],
    notes: [`Validated ePD 5(3) Disclosure Manifest (hash=${manifest.disclosureHash.slice(0, 16)}...).`],
    manifest,
  };
}

export async function cmpEnableVerifyAndAccess(params: {
  workspaceDir: string;
  verifierBaseUrl: string;
  wallets: string[];
  apply?: boolean;
}): Promise<InstallerToolResult> {
  const framework = await detectSiteFramework(params.workspaceDir);
  const apply = Boolean(params.apply);
  assertNoSecrets(params.verifierBaseUrl);

  const cfgPath = resolveConfigPath(params.workspaceDir, framework);
  const cfg = await readOrDefaultConfig(params.workspaceDir, framework);
  cfg.flags.phase3Enabled = true;
  cfg.verifyAndAccess = {
    enabled: true,
    verifierBaseUrl: params.verifierBaseUrl,
    wallets: [...new Set(params.wallets)],
  };

  const serialized = JSON.stringify(cfg, null, 2) + '\n';
  const write = await planOrApplyWrite(params.workspaceDir, cfgPath, serialized, apply);

  return {
    ok: true,
    framework,
    applied: apply,
    idempotentNoOp: write.action === 'unchanged',
    plannedWrites: [write],
    rollbackSteps: [`Set verifyAndAccess.enabled = false in ${write.relativePath}.`],
    notes: ['Multi-wallet Verify & Access configured with zero embedded private keys.'],
  };
}

export async function cmpEnableAgentNegotiation(params: {
  workspaceDir: string;
  supportedIeee7012Terms?: Ieee7012AgreementId[];
  x401Enabled?: boolean;
  x402Enabled?: boolean;
  apply?: boolean;
}): Promise<InstallerToolResult> {
  const framework = await detectSiteFramework(params.workspaceDir);
  const apply = Boolean(params.apply);
  const cfgPath = resolveConfigPath(params.workspaceDir, framework);
  const cfg = await readOrDefaultConfig(params.workspaceDir, framework);

  cfg.flags.phase4NegotiationEnabled = true;
  cfg.flags.x401Enabled = params.x401Enabled ?? true;
  cfg.flags.x402Enabled = params.x402Enabled ?? false;
  if (params.supportedIeee7012Terms && params.supportedIeee7012Terms.length > 0) {
    cfg.agentNegotiation.supportedIeee7012Terms = [...new Set(params.supportedIeee7012Terms)];
  }
  // Explicitly preserve Concordium Website ID parked status until official spec ships
  cfg.websiteIdSlot = {
    status: 'parked_pending_concordium_spec',
    note: 'Reserved for official Concordium Website ID integration (Phase 4 Sprint 4.4.0)',
  };

  const serialized = JSON.stringify(cfg, null, 2) + '\n';
  const write = await planOrApplyWrite(params.workspaceDir, cfgPath, serialized, apply);

  return {
    ok: true,
    framework,
    applied: apply,
    idempotentNoOp: write.action === 'unchanged',
    plannedWrites: [write],
    rollbackSteps: [`Set flags.phase4NegotiationEnabled = false in ${write.relativePath}.`],
    notes: ['Agentic IEEE 7012 / ePD 5(3) negotiation enabled; Website ID slot remains parked pending Concordium spec.'],
  };
}

export async function cmpRollback(params: { workspaceDir: string }): Promise<{ removed: string[] }> {
  const framework = await detectSiteFramework(params.workspaceDir);
  const targets = [
    resolveConfigPath(params.workspaceDir, framework),
    resolveManifestPath(params.workspaceDir, framework),
  ];
  const removed: string[] = [];
  for (const target of targets) {
    if (existsSync(target)) {
      await rm(target, { force: true });
      removed.push(relative(params.workspaceDir, target).replace(/\\/g, '/'));
    }
  }
  return { removed };
}
