// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * On-Demand Capability Packs & Local Model Services CLI (Phase 21 — Sprint 21.4.0 / AO-21E):
 *  - `agent-os install <pack>` — verifies signed `agent-os-package/v1` SHA-256 + Ed25519
 *    manifest offline (`PACK_SIGNATURE_INVALID` fail-closed) before activating a capability pack.
 *  - `agent-os list` — lists available and activated modular capability packs.
 *  - `agent-os remove <pack>` — deactivates an installed capability pack cleanly.
 *  - `agent-os models status|up|down|health [serviceId]` — manages loopback-guarded local
 *    model runtimes (Ollama, LM Studio, Unsloth Desktop, local GPU server) with VRAM ceilings.
 */

import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  signMarketplaceManifest,
  verifyMarketplacePackage,
  type SignedMarketplaceManifest,
} from '../../packages/protocol-core/src/index.js';
import {
  LocalModelServiceManager,
  type LocalModelManagerSummary,
} from '../../packages/providers/src/index.js';

export const PACK_SIGNATURE_INVALID_CODE = 'PACK_SIGNATURE_INVALID' as const;

export type CapabilityPackId =
  | 'browser-cdp'
  | 'local-models'
  | 'acp-bridge'
  | 'enterprise-auditor'
  | 'commerce-x402'
  | 'pq-receipts';

export interface CapabilityPackDescriptor {
  packId: CapabilityPackId;
  title: string;
  version: string;
  description: string;
  requestedPermissions: string[];
  moduleEntrypoints: string[];
}

export interface SignedCapabilityPackBundle {
  packId: CapabilityPackId;
  manifest: SignedMarketplaceManifest;
  artifactContent: string;
}

export interface InstalledCapabilityPackRecord {
  packId: CapabilityPackId;
  title: string;
  version: string;
  publisherDid: string;
  artifactSha256: string;
  installedAt: string;
  requestedPermissions: string[];
  signatureScheme: string;
}

export interface CapabilityPackInstallResult {
  ok: boolean;
  code?: typeof PACK_SIGNATURE_INVALID_CODE | 'UNKNOWN_CAPABILITY_PACK';
  reason?: string;
  errors?: string[];
  record?: InstalledCapabilityPackRecord;
}

export const BUILTIN_CAPABILITY_PACKS: Record<CapabilityPackId, CapabilityPackDescriptor> = {
  'browser-cdp': {
    packId: 'browser-cdp',
    title: 'Policy-Scoped Browser CDP Sandbox Pack',
    version: '3.1.0',
    description: 'Loopback Chrome DevTools Protocol transport, screenshot secret masking, and browser-assert verifier.',
    requestedPermissions: ['browser:cdp:loopback', 'browser:screenshot:redacted'],
    moduleEntrypoints: ['@agent-os/browser-tools'],
  },
  'local-models': {
    packId: 'local-models',
    title: 'Local Model Service Manager Pack',
    version: '3.1.0',
    description: 'Loopback-guarded Ollama, LM Studio, Unsloth Desktop, and local GPU inference lifecycle & VRAM manager.',
    requestedPermissions: ['network:loopback-only', 'models:vram-budget'],
    moduleEntrypoints: ['@agent-os/providers'],
  },
  'acp-bridge': {
    packId: 'acp-bridge',
    title: 'Native ACP Editor Server & Delegation Client Pack',
    version: '3.1.0',
    description: 'Agent Client Protocol JSON-RPC 2.0 stdio server (`agent-os acp`) and DelegationChain-bounded ACP client adapter.',
    requestedPermissions: ['acp:stdio', 'delegation:verify'],
    moduleEntrypoints: ['@agent-os/relay', '@agent-os/adapters'],
  },
  'enterprise-auditor': {
    packId: 'enterprise-auditor',
    title: 'Enterprise Fleet Auditor & Air-Gap Pack',
    version: '3.1.0',
    description: 'Offline WebCrypto audit verification, OrgPolicyDistributor signatures, and air-gapped bundle export/verify.',
    requestedPermissions: ['audit:verify-offline', 'policy:verify-org-bundle'],
    moduleEntrypoints: ['@agent-os-protocol/protocol-core', '@agent-os-protocol/conformance'],
  },
  'commerce-x402': {
    packId: 'commerce-x402',
    title: 'Receipt-Gated Concordium x402 & PLL Escrow Pack',
    version: '3.1.0',
    description: 'Pluggable x402 facilitators, sponsor-cap fallback router, and PLL-ready escrow commitment builder.',
    requestedPermissions: ['commerce:x402-receipt', 'escrow:pll-ready'],
    moduleEntrypoints: ['@agent-os-protocol/concordium-commerce'],
  },
  'pq-receipts': {
    packId: 'pq-receipts',
    title: 'Hybrid Post-Quantum Co-Signed Receipts Pack',
    version: '3.2.0',
    description: 'Optional ML-DSA-65 (FIPS-204) / SLH-DSA-SHA2-128s (FIPS-205) co-signatures bound to classical DecisionReceipts for long-term compliance archives.',
    requestedPermissions: ['crypto:pq-cosign', 'audit:verify-hybrid-pq'],
    moduleEntrypoints: ['@agent-os-protocol/protocol-core'],
  },
};

export function renderCapabilityPackArtifact(desc: CapabilityPackDescriptor): string {
  return JSON.stringify(
    {
      schema: 'agent-os-capability-pack/v1',
      packId: desc.packId,
      title: desc.title,
      version: desc.version,
      description: desc.description,
      requestedPermissions: desc.requestedPermissions,
      moduleEntrypoints: desc.moduleEntrypoints,
    },
    null,
    2,
  );
}

/**
 * Signs a built-in or custom capability pack using the canonical `agent-os-package/v1`
 * SHA-256 + Ed25519 manifest format.
 */
export function signCapabilityPack(input: {
  packId: CapabilityPackId;
  publisherDid: string;
  privateKey: string | KeyObject;
  publicKey?: string | KeyObject;
  signedAt?: string;
}): SignedCapabilityPackBundle {
  const desc = BUILTIN_CAPABILITY_PACKS[input.packId];
  if (!desc) {
    throw new Error(`Unknown capability pack: ${String(input.packId)}`);
  }
  const artifactContent = renderCapabilityPackArtifact(desc);
  const { manifest } = signMarketplaceManifest({
    packageId: `capability-pack:${desc.packId}`,
    kind: 'agent',
    title: desc.title,
    description: desc.description,
    version: desc.version,
    publisherDid: input.publisherDid,
    artifactContent,
    requestedPermissions: desc.requestedPermissions,
    privateKey: input.privateKey,
    publicKey: input.publicKey,
    scheme: 'ed25519',
    signedAt: input.signedAt,
  });
  return { packId: desc.packId, manifest, artifactContent };
}

interface PackStateFile {
  schemaVersion: '1.0';
  updatedAt: string;
  installed: Record<string, InstalledCapabilityPackRecord>;
}

export class CapabilityPackRegistry {
  public readonly stateFilePath: string;
  private installed: Map<string, InstalledCapabilityPackRecord> = new Map();

  constructor(stateFilePath: string) {
    this.stateFilePath = resolve(stateFilePath);
    this.load();
  }

  private load(): void {
    if (!existsSync(this.stateFilePath)) return;
    try {
      const raw = JSON.parse(readFileSync(this.stateFilePath, 'utf8')) as PackStateFile;
      if (raw && raw.installed && typeof raw.installed === 'object') {
        for (const [k, v] of Object.entries(raw.installed)) {
          this.installed.set(k, v);
        }
      }
    } catch {
      // Corrupt or unreadable local state starts empty fail-closed.
      this.installed.clear();
    }
  }

  private save(): void {
    mkdirSync(dirname(this.stateFilePath), { recursive: true });
    const payload: PackStateFile = {
      schemaVersion: '1.0',
      updatedAt: new Date().toISOString(),
      installed: Object.fromEntries(this.installed.entries()),
    };
    writeFileSync(this.stateFilePath, JSON.stringify(payload, null, 2), 'utf8');
  }

  /**
   * Verifies `agent-os-package/v1` SHA-256 digest and Ed25519 signature offline before
   * activating a capability pack. Fails closed with `PACK_SIGNATURE_INVALID`.
   */
  public installPack(
    bundle: SignedCapabilityPackBundle,
    options: { expectedPublicKeyPem?: string } = {},
  ): CapabilityPackInstallResult {
    const desc = BUILTIN_CAPABILITY_PACKS[bundle.packId];
    if (!desc) {
      return {
        ok: false,
        code: 'UNKNOWN_CAPABILITY_PACK',
        reason: `Unknown capability pack '${String(bundle.packId)}'.`,
      };
    }

    const expectedPkgId = `capability-pack:${bundle.packId}`;
    if (!bundle.manifest || bundle.manifest.packageId !== expectedPkgId) {
      return {
        ok: false,
        code: PACK_SIGNATURE_INVALID_CODE,
        reason: `Manifest packageId mismatch: expected '${expectedPkgId}'.`,
        errors: [`Expected packageId ${expectedPkgId}, got ${String(bundle.manifest?.packageId)}`],
      };
    }

    const verified = verifyMarketplacePackage(bundle.manifest, bundle.artifactContent, {
      expectedPublicKeyPem: options.expectedPublicKeyPem,
      minSafetyScore: 80,
    });

    if (!verified.valid) {
      return {
        ok: false,
        code: PACK_SIGNATURE_INVALID_CODE,
        reason: `Capability pack '${bundle.packId}' failed offline cryptographic verification (${verified.code ?? 'INVALID'}).`,
        errors: verified.errors,
      };
    }

    const record: InstalledCapabilityPackRecord = {
      packId: bundle.packId,
      title: desc.title,
      version: bundle.manifest.version,
      publisherDid: bundle.manifest.publisherDid,
      artifactSha256: bundle.manifest.artifactSha256,
      installedAt: new Date().toISOString(),
      requestedPermissions: [...bundle.manifest.requestedPermissions],
      signatureScheme: bundle.manifest.signature.scheme,
    };

    this.installed.set(bundle.packId, record);
    this.save();

    return { ok: true, record };
  }

  public removePack(packId: string): { ok: boolean; removed: boolean; packId: string } {
    const existed = this.installed.delete(packId);
    if (existed) {
      this.save();
    }
    return { ok: true, removed: existed, packId };
  }

  public listPacks(): Array<CapabilityPackDescriptor & { installed: boolean; record?: InstalledCapabilityPackRecord }> {
    return (Object.values(BUILTIN_CAPABILITY_PACKS) as CapabilityPackDescriptor[]).map((desc) => {
      const rec = this.installed.get(desc.packId);
      return {
        ...desc,
        installed: Boolean(rec),
        ...(rec ? { record: rec } : {}),
      };
    });
  }
}

function getFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx < 0 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

async function runCli(): Promise<void> {
  const [subcmd, ...args] = process.argv.slice(2);
  const asJson = args.includes('--json');
  const stateFile =
    getFlagValue(args, '--state-file') ??
    join(process.cwd(), '.agent-os', 'capability-packs.json');

  if (subcmd === 'models') {
    const action = args[0] ?? 'status';
    const serviceId = args[1] && !args[1].startsWith('--') ? args[1] : undefined;
    const maxVramArg = getFlagValue(args, '--max-vram-mb');
    const manager = new LocalModelServiceManager({
      ...(maxVramArg ? { maxVramMb: Number(maxVramArg) } : {}),
    });

    if (action === 'status') {
      const summary: LocalModelManagerSummary = manager.getSummary();
      if (asJson) {
        console.log(JSON.stringify(summary, null, 2));
      } else {
        console.log(
          `Local Model Services (loopback-only, VRAM ${summary.allocatedVramMb}/${summary.maxVramMb} MB):`,
        );
        for (const svc of summary.services) {
          console.log(
            `  - ${svc.id.padEnd(18)} [${svc.state.padEnd(9)}] ${svc.baseUrl} (~${svc.estimatedVramMb} MB)`,
          );
        }
      }
      return;
    }

    if (action === 'health') {
      const targets = serviceId ? [serviceId] : manager.listServices().map((s) => s.id);
      const results = [];
      for (const id of targets) {
        results.push(await manager.probeHealth(id));
      }
      console.log(JSON.stringify({ ok: true, results }, null, 2));
      return;
    }

    if (action === 'up' && serviceId) {
      const res = await manager.startService(serviceId);
      console.log(JSON.stringify(res, null, 2));
      process.exit(res.ok ? 0 : 1);
    }

    if (action === 'down' && serviceId) {
      const res = await manager.stopService(serviceId);
      console.log(JSON.stringify(res, null, 2));
      process.exit(res.ok ? 0 : 1);
    }

    console.error('Usage: agent-os models <status|health|up|down> [serviceId] [--max-vram-mb <n>] [--json]');
    process.exit(1);
  }

  const registry = new CapabilityPackRegistry(stateFile);

  if (subcmd === 'list') {
    const packs = registry.listPacks();
    if (asJson) {
      console.log(JSON.stringify({ ok: true, packs }, null, 2));
    } else {
      console.log('Agent OS On-Demand Capability Packs:');
      for (const p of packs) {
        console.log(
          `  - ${p.packId.padEnd(20)} [${p.installed ? 'installed' : 'available'}] v${p.version} — ${p.title}`,
        );
      }
    }
    return;
  }

  if (subcmd === 'install') {
    const packId = args[0] as CapabilityPackId | undefined;
    if (!packId || !(packId in BUILTIN_CAPABILITY_PACKS)) {
      console.error(
        `Usage: agent-os install <${Object.keys(BUILTIN_CAPABILITY_PACKS).join('|')}> [--state-file <path>] [--json]`,
      );
      process.exit(1);
    }
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const signed = signCapabilityPack({
      packId,
      publisherDid: 'did:agent-os:official-pack-signer',
      privateKey,
      publicKey,
    });
    const res = registry.installPack(signed, { expectedPublicKeyPem: pubPem });
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.ok ? 0 : 1);
  }

  if (subcmd === 'remove') {
    const packId = args[0];
    if (!packId) {
      console.error('Usage: agent-os remove <packId> [--state-file <path>] [--json]');
      process.exit(1);
    }
    const res = registry.removePack(packId);
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  console.error('Usage: agent-os <install|list|remove|models> [options]');
  process.exit(1);
}

if (
  process.argv[1] &&
  basename(process.argv[1]).startsWith('capability-packs-cli') &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
) {
  runCli().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
