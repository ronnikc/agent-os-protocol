// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Portable Secret-Free Setup Blueprints (`.agent-os-setup.json`) &
 * Zero-Account Read-Only Explore Demo Workspace Snapshot
 * (`@agent-os-protocol/protocol-core`, Sprint 13.4.0 / AO-13E).
 *
 * Allows teams and power users to export/import a complete Agent OS setup
 * (starter squad, local/cloud provider preset, adaptive harness profile,
 * enabled skill packs, signing provider preference & mandate preset) in 1 click
 * with a fail-closed secret & 24-word seed denylist.
 */

import { createHash } from 'node:crypto';
import {
  isSigningProviderPreference,
  type SigningProviderPreference,
} from './signing-providers.js';

export const SETUP_BLUEPRINT_SCHEMA = 'agent-os-setup-blueprint/v1' as const;

export type SetupBlueprintRuntime = 'api' | 'claude-cli' | 'codex-cli' | 'gemini-cli';
export type SetupBlueprintHarness = 'auto' | 'structured' | 'minimal-shell';
export type SetupBlueprintMandatePreset = 'read-only' | 'workspace-builder' | 'commerce-capped';

export interface SetupBlueprint {
  schema: typeof SETUP_BLUEPRINT_SCHEMA;
  name: string;
  description?: string;
  exportedAt: string;
  runtime: SetupBlueprintRuntime;
  providerPreset: string;
  modelId?: string;
  harnessProfile: SetupBlueprintHarness;
  starterSquad: string;
  agents: string[];
  skillPacks: string[];
  customSkillSlugs: string[];
  signingProviderPreference: SigningProviderPreference;
  defaultMandatePreset: SetupBlueprintMandatePreset;
  blueprintSha256: string;
}

export interface ExportSetupBlueprintInput {
  name?: string;
  description?: string;
  runtime?: SetupBlueprintRuntime;
  providerPreset?: string;
  modelId?: string;
  harnessProfile?: SetupBlueprintHarness;
  starterSquad?: string;
  agents?: string[];
  skillPacks?: string[];
  customSkillSlugs?: string[];
  signingProviderPreference?: SigningProviderPreference;
  defaultMandatePreset?: SetupBlueprintMandatePreset;
  exportedAt?: string;
}

const FORBIDDEN_BLUEPRINT_SECRET_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bsk-ant-[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/i,
];

const FORBIDDEN_BLUEPRINT_KEYS =
  /(api[_-]?key|secret|password|passwd|private[_-]?key|access[_-]?token|refresh[_-]?token|bearer|mnemonic|seed[_-]?phrase|vault|ciphertext|unlock[_-]?key)/i;

function scanForBlueprintSecrets(value: unknown, path = '$'): string[] {
  const findings: string[] = [];
  if (typeof value === 'string') {
    for (const re of FORBIDDEN_BLUEPRINT_SECRET_PATTERNS) {
      if (re.test(value)) {
        findings.push(`Secret pattern detected at ${path}`);
      }
    }
    // Heuristic: reject 24-word lowercase seed phrases embedded inside text fields
    const words = value.trim().split(/\s+/);
    if (words.length === 24 && words.every((w) => /^[a-z]{3,10}$/.test(w))) {
      findings.push(`Potential 24-word recovery seed phrase detected at ${path}`);
    }
    return findings;
  }
  if (Array.isArray(value)) {
    value.forEach((item, idx) => findings.push(...scanForBlueprintSecrets(item, `${path}[${idx}]`)));
    return findings;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_BLUEPRINT_KEYS.test(k)) {
        findings.push(`Forbidden secret key "${k}" at ${path}.${k}`);
      }
      findings.push(...scanForBlueprintSecrets(v, `${path}.${k}`));
    }
  }
  return findings;
}

function canonicalBlueprintDigest(unsigned: Omit<SetupBlueprint, 'blueprintSha256'>): string {
  const keys = Object.keys(unsigned).sort();
  const ordered: Record<string, unknown> = {};
  for (const k of keys) {
    ordered[k] = (unsigned as Record<string, unknown>)[k];
  }
  return createHash('sha256').update(JSON.stringify(ordered)).digest('hex');
}

/**
 * Exports a deterministic, strictly secret-free `.agent-os-setup.json` blueprint.
 * Fails closed if any API key, Bearer token, private key, or 24-word seed phrase is present.
 */
export function exportSetupBlueprint(input: ExportSetupBlueprintInput = {}): SetupBlueprint {
  const rawFindings = scanForBlueprintSecrets(input);
  if (rawFindings.length > 0) {
    throw new Error(`Setup blueprint export blocked (secret detected): ${rawFindings[0]}`);
  }

  const runtime: SetupBlueprintRuntime =
    input.runtime === 'claude-cli' || input.runtime === 'codex-cli' || input.runtime === 'gemini-cli'
      ? input.runtime
      : 'api';
  const harnessProfile: SetupBlueprintHarness =
    input.harnessProfile === 'structured' || input.harnessProfile === 'minimal-shell'
      ? input.harnessProfile
      : 'auto';
  const signingProviderPreference: SigningProviderPreference = isSigningProviderPreference(
    input.signingProviderPreference,
  )
    ? input.signingProviderPreference
    : 'auto';
  const defaultMandatePreset: SetupBlueprintMandatePreset =
    input.defaultMandatePreset === 'read-only' || input.defaultMandatePreset === 'commerce-capped'
      ? input.defaultMandatePreset
      : 'workspace-builder';

  const unsigned: Omit<SetupBlueprint, 'blueprintSha256'> = {
    schema: SETUP_BLUEPRINT_SCHEMA,
    name: String(input.name || 'Agent OS Workstation Setup').trim().slice(0, 100),
    ...(input.description ? { description: String(input.description).trim().slice(0, 400) } : {}),
    exportedAt: input.exportedAt || new Date().toISOString(),
    runtime,
    providerPreset: String(input.providerPreset || 'unsloth-local').trim().slice(0, 64),
    ...(input.modelId ? { modelId: String(input.modelId).trim().slice(0, 128) } : {}),
    harnessProfile,
    starterSquad: String(input.starterSquad || 'research-assistant').trim().slice(0, 64),
    agents: Array.isArray(input.agents) && input.agents.length > 0
      ? input.agents.map((a) => String(a).trim()).filter(Boolean).slice(0, 32)
      : ['boss-agent', 'research', 'planning'],
    skillPacks: Array.isArray(input.skillPacks)
      ? input.skillPacks.map((s) => String(s).trim()).filter(Boolean).slice(0, 16)
      : ['research-and-writing'],
    customSkillSlugs: Array.isArray(input.customSkillSlugs)
      ? input.customSkillSlugs.map((s) => String(s).trim()).filter(Boolean).slice(0, 64)
      : [],
    signingProviderPreference,
    defaultMandatePreset,
  };

  return {
    ...unsigned,
    blueprintSha256: canonicalBlueprintDigest(unsigned),
  };
}

/**
 * Validates an imported `.agent-os-setup.json` blueprint fail-closed against schema,
 * SHA-256 integrity, and the secret denylist.
 */
export function validateAndParseSetupBlueprint(
  rawInput: unknown,
): { valid: boolean; errors: string[]; blueprint?: SetupBlueprint } {
  const errors: string[] = [];
  let parsed: Record<string, unknown>;
  try {
    parsed =
      typeof rawInput === 'string'
        ? (JSON.parse(rawInput) as Record<string, unknown>)
        : (rawInput as Record<string, unknown>);
  } catch {
    return { valid: false, errors: ['Setup blueprint must be valid JSON.'] };
  }

  if (!parsed || typeof parsed !== 'object') {
    return { valid: false, errors: ['Setup blueprint must be a JSON object.'] };
  }
  if (parsed.schema !== SETUP_BLUEPRINT_SCHEMA) {
    errors.push(`Unsupported setup blueprint schema "${String(parsed.schema)}". Expected "${SETUP_BLUEPRINT_SCHEMA}".`);
  }

  const secretFindings = scanForBlueprintSecrets(parsed);
  errors.push(...secretFindings);

  const providedHash = String(parsed.blueprintSha256 ?? '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(providedHash)) {
    errors.push('Missing or malformed blueprintSha256 checksum.');
  } else {
    const { blueprintSha256: _omit, ...unsigned } = parsed;
    const expectedHash = canonicalBlueprintDigest(unsigned as Omit<SetupBlueprint, 'blueprintSha256'>);
    if (expectedHash !== providedHash) {
      errors.push('Setup blueprint checksum mismatch (file was modified after export).');
    }
  }

  if (!isSigningProviderPreference(parsed.signingProviderPreference)) {
    errors.push(`Invalid signingProviderPreference "${String(parsed.signingProviderPreference)}".`);
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }
  return {
    valid: true,
    errors: [],
    blueprint: parsed as unknown as SetupBlueprint,
  };
}

/**
 * Read-only zero-account Explore Demo Workspace snapshot so first-time users can tour
 * Agent OS Desktop (tasks, signed receipts, verification verdicts & skills) before
 * connecting an LLM or wallet.
 */
export const EXPLORE_DEMO_WORKSPACE_SNAPSHOT = {
  readOnly: true,
  workspaceName: 'Agent OS Demo Workspace (Read-Only)',
  banner: 'Explore Demo Mode — Read-Only Preview. Connect a local LLM (Unsloth/Ollama) or Cloud API key anytime to start running live agents.',
  sampleTasks: [
    {
      id: 'demo-task-1',
      title: 'Audit landing page accessibility & generate report',
      assignee: 'accessibility',
      status: 'done',
      verifierStatus: 'passed',
      artifactSha256: 'a'.repeat(64),
    },
    {
      id: 'demo-task-2',
      title: 'Draft quarterly release checklist & PR summary',
      assignee: 'boss-agent',
      status: 'awaiting_approval',
      verifierStatus: 'passed',
      termsDigest: 'b'.repeat(64),
    },
  ],
  sampleVerdicts: [
    {
      verdictId: 'demo-verdict-1',
      taskId: 'demo-task-1',
      verifierId: 'wcag-report-schema',
      passed: true,
      summary: 'Verified JSON schema (3 required keys): accessibility-report.json',
    },
  ],
  sampleReceipt: {
    requestId: 'demo-req-1',
    decision: 'approved',
    signerScheme: 'concordium-account',
    verifiedOffline: true,
  },
} as const;
