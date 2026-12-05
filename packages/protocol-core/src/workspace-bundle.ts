// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Portable Secret-Free Workspace Backup & Restore Bundle (.agent-os-bundle.json)
 *
 * Exports custom agents, skills, pinned memories, goal blackboards, automation rules,
 * and FinOps guard policies into a verifiable, secret-free JSON bundle.
 * Guaranteed zero API keys, tokens, vault entries, or private keys (R7-06).
 */

import { createHash } from 'node:crypto';
import { redactSensitiveText } from './guardrails.js';

export const WORKSPACE_BUNDLE_SCHEMA_VERSION = '1.0' as const;

const FORBIDDEN_KEY_PATTERN = /(api[_-]?key|secret|password|passwd|private[_-]?key|access[_-]?token|refresh[_-]?token|bearer|vault|credential|signing[_-]?key|webhook[_-]?secret|client[_-]?secret|auth[_-]?header|authorization)/i;

const SECRET_VALUE_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bsk-ant-[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/i,
];

export interface WorkspaceBundleAgent {
  slug: string;
  name: string;
  description?: string;
  content?: string;
}

export interface WorkspaceBundleSkill {
  slug: string;
  name: string;
  description?: string;
  content?: string;
}

export interface WorkspaceBundleMemory {
  id: string;
  scope?: string;
  agentSlug?: string;
  title?: string;
  content: string;
  tags?: string[];
  pinned?: boolean;
}

export interface WorkspaceBundleBlackboard {
  id: string;
  goalTitle: string;
  status?: string;
  decisions?: string[];
  openQuestions?: string[];
  artifacts?: string[];
}

export interface WorkspaceBundleAutomation {
  id: string;
  name: string;
  enabled: boolean;
  trigger: { kind: string; expression?: string; eventType?: string };
  targetAgent: string;
  promptTemplate: string;
  cooldownMs?: number;
  maxBudgetUsd?: number;
}

export interface WorkspaceBundleData {
  schemaVersion: typeof WORKSPACE_BUNDLE_SCHEMA_VERSION;
  exportedAt: string;
  workspaceName: string;
  protocolVersion: string;
  agents: WorkspaceBundleAgent[];
  skills: WorkspaceBundleSkill[];
  pinnedMemories: WorkspaceBundleMemory[];
  blackboards: WorkspaceBundleBlackboard[];
  automationRules: WorkspaceBundleAutomation[];
  finopsPolicy?: Record<string, unknown>;
  redactionStats: {
    strippedFields: number;
    redactedStrings: number;
  };
}

export interface WorkspaceBundle extends WorkspaceBundleData {
  sha256: string;
}

export interface WorkspaceBundleExportInput {
  workspaceName: string;
  protocolVersion?: string;
  agents?: WorkspaceBundleAgent[];
  skills?: WorkspaceBundleSkill[];
  pinnedMemories?: WorkspaceBundleMemory[];
  blackboards?: WorkspaceBundleBlackboard[];
  automationRules?: WorkspaceBundleAutomation[];
  finopsPolicy?: Record<string, unknown>;
}

export interface WorkspaceBundleExportResult {
  bundle: WorkspaceBundle;
  strippedSecretFields: number;
  redactedStrings: number;
}

export interface WorkspaceBundleValidationResult {
  valid: boolean;
  rejectedReasons: string[];
  computedSha256?: string;
}

export interface WorkspaceBundleImportResult {
  ok: boolean;
  rejectedReasons: string[];
  bundle?: WorkspaceBundle;
  summary?: {
    workspaceName: string;
    agentsCount: number;
    skillsCount: number;
    pinnedMemoriesCount: number;
    blackboardsCount: number;
    automationRulesCount: number;
  };
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`).join(',')}}`;
}

export function computeBundleSha256(data: WorkspaceBundleData): string {
  return createHash('sha256').update(stableJson(data), 'utf8').digest('hex');
}

function redactAllSecrets(input: string): { value: string; changed: boolean } {
  let out = redactSensitiveText(input).text;
  for (const pattern of SECRET_VALUE_PATTERNS) {
    out = out.replace(new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`), '[REDACTED]');
  }
  return { value: out, changed: out !== input };
}

function stripSecretsDeep(
  value: unknown,
  counters: { strippedSecretFields: number; redactedStrings: number },
): unknown {
  if (typeof value === 'string') {
    const res = redactAllSecrets(value);
    if (res.changed) counters.redactedStrings += 1;
    return res.value;
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripSecretsDeep(item, counters));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEY_PATTERN.test(k)) {
      counters.strippedSecretFields += 1;
      continue;
    }
    out[k] = stripSecretsDeep(v, counters);
  }
  return out;
}

function scanForForbiddenSecrets(value: unknown, path: string, findings: string[]): void {
  if (typeof value === 'string') {
    for (const pattern of SECRET_VALUE_PATTERNS) {
      if (pattern.test(value)) {
        findings.push(`Secret pattern detected at ${path || 'root'}`);
        break;
      }
    }
    return;
  }
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((item, idx) => scanForForbiddenSecrets(item, `${path}[${idx}]`, findings));
    return;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const nextPath = path ? `${path}.${k}` : k;
    if (FORBIDDEN_KEY_PATTERN.test(k)) {
      findings.push(`Forbidden secret field "${nextPath}" is not allowed in portable workspace bundles.`);
    }
    scanForForbiddenSecrets(v, nextPath, findings);
  }
}

export function exportWorkspaceBundle(input: WorkspaceBundleExportInput): WorkspaceBundleExportResult {
  const counters = { strippedSecretFields: 0, redactedStrings: 0 };

  const sanitizedAgents = stripSecretsDeep(input.agents ?? [], counters) as WorkspaceBundleAgent[];
  const sanitizedSkills = stripSecretsDeep(input.skills ?? [], counters) as WorkspaceBundleSkill[];
  const sanitizedMemories = stripSecretsDeep(input.pinnedMemories ?? [], counters) as WorkspaceBundleMemory[];
  const sanitizedBlackboards = stripSecretsDeep(input.blackboards ?? [], counters) as WorkspaceBundleBlackboard[];
  const sanitizedAutomations = stripSecretsDeep(input.automationRules ?? [], counters) as WorkspaceBundleAutomation[];
  const sanitizedFinops = input.finopsPolicy
    ? (stripSecretsDeep(input.finopsPolicy, counters) as Record<string, unknown>)
    : undefined;

  const data: WorkspaceBundleData = {
    schemaVersion: WORKSPACE_BUNDLE_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    workspaceName: redactAllSecrets(input.workspaceName || 'default-workspace').value,
    protocolVersion: input.protocolVersion || '1.5.0',
    agents: sanitizedAgents,
    skills: sanitizedSkills,
    pinnedMemories: sanitizedMemories,
    blackboards: sanitizedBlackboards,
    automationRules: sanitizedAutomations,
    ...(sanitizedFinops ? { finopsPolicy: sanitizedFinops } : {}),
    redactionStats: {
      strippedFields: counters.strippedSecretFields,
      redactedStrings: counters.redactedStrings,
    },
  };

  const sha256 = computeBundleSha256(data);
  return {
    bundle: { ...data, sha256 },
    strippedSecretFields: counters.strippedSecretFields,
    redactedStrings: counters.redactedStrings,
  };
}

export function validateWorkspaceBundle(raw: unknown): WorkspaceBundleValidationResult {
  const rejectedReasons: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { valid: false, rejectedReasons: ['Bundle must be a JSON object.'] };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== WORKSPACE_BUNDLE_SCHEMA_VERSION) {
    rejectedReasons.push(`Unsupported schemaVersion "${String(obj.schemaVersion ?? '')}" (expected "${WORKSPACE_BUNDLE_SCHEMA_VERSION}").`);
  }
  if (typeof obj.workspaceName !== 'string' || !obj.workspaceName.trim()) {
    rejectedReasons.push('Missing or empty workspaceName.');
  }
  for (const field of ['agents', 'skills', 'pinnedMemories', 'blackboards', 'automationRules']) {
    if (!Array.isArray(obj[field])) {
      rejectedReasons.push(`Bundle field "${field}" must be an array.`);
    }
  }
  if (typeof obj.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(obj.sha256)) {
    rejectedReasons.push('Missing or malformed sha256 integrity digest.');
  }

  // Fail closed on any forbidden secret key or secret token anywhere in the bundle
  scanForForbiddenSecrets(obj, '', rejectedReasons);

  // Verify SHA-256 integrity
  const { sha256, ...rest } = obj;
  let computedSha256: string | undefined;
  if (typeof sha256 === 'string' && /^[a-f0-9]{64}$/i.test(sha256)) {
    computedSha256 = computeBundleSha256(rest as unknown as WorkspaceBundleData);
    if (computedSha256 !== sha256.toLowerCase()) {
      rejectedReasons.push(`SHA-256 mismatch: expected ${sha256}, computed ${computedSha256}.`);
    }
  }

  return {
    valid: rejectedReasons.length === 0,
    rejectedReasons,
    computedSha256,
  };
}

export function importWorkspaceBundle(raw: unknown): WorkspaceBundleImportResult {
  const validation = validateWorkspaceBundle(raw);
  if (!validation.valid) {
    return { ok: false, rejectedReasons: validation.rejectedReasons };
  }
  const bundle = raw as WorkspaceBundle;
  return {
    ok: true,
    rejectedReasons: [],
    bundle,
    summary: {
      workspaceName: bundle.workspaceName,
      agentsCount: bundle.agents.length,
      skillsCount: bundle.skills.length,
      pinnedMemoriesCount: bundle.pinnedMemories.length,
      blackboardsCount: bundle.blackboards.length,
      automationRulesCount: bundle.automationRules.length,
    },
  };
}
