// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * CVSS-Style MCP Skill Vector (`MSV:1/...`) Policy Bitmask & Attenuation Guard.
 *
 * Inspired by Black Hat MEA 2025 AI-SOC-Agent's MSV notation and hardened for
 * Agent OS Protocol's fail-closed cryptographic governance:
 *  - Compact, human-readable, canonically signable capability vector:
 *      `MSV:1/SIEM:Y/EDR:N/CTI:Y/CASE:Y/DAC:Y/NET:N/KB:Y/ENG:N/RB:Y/CBOM:Y/SK:isolate_endpoint=N`
 *  - Strict subset attenuation (`assertMsvAttenuation`): a delegated child agent can NEVER
 *    widen any group or tool override from `N` -> `Y` (`MSV_ATTENUATION_VIOLATION`).
 *  - Hard containment invariant (`SOC_CONTAINMENT_RECEIPT_REQUIRED`): destructive/irreversible
 *    SOC actions (`isolate_endpoint`, `kill_process`, `disable_user`, `close_alert`,
 *    `apply_detection_rule`) ALWAYS require a verified `DecisionReceipt` even if enabled in MSV.
 */

import { createHash } from 'node:crypto';

export const MSV_INVALID_FORMAT_CODE = 'MSV_INVALID_FORMAT' as const;
export const MSV_ATTENUATION_VIOLATION_CODE = 'MSV_ATTENUATION_VIOLATION' as const;
export const MSV_TOOL_DISABLED_CODE = 'MSV_TOOL_DISABLED' as const;
export const SOC_CONTAINMENT_RECEIPT_REQUIRED_CODE = 'SOC_CONTAINMENT_RECEIPT_REQUIRED' as const;

export const MSV_GROUPS = [
  'SIEM',
  'EDR',
  'CTI',
  'CASE',
  'DAC',
  'NET',
  'KB',
  'ENG',
  'RB',
  'CBOM',
] as const;

export type MsvGroup = (typeof MSV_GROUPS)[number];

export const MSV_GROUP_LABELS: Record<MsvGroup, string> = {
  SIEM: 'SIEM / Log Search & Alerts',
  EDR: 'Endpoint Detection & Response',
  CTI: 'Cyber Threat Intelligence & IOC Enrichment',
  CASE: 'Incident Case Management',
  DAC: 'Detection-as-Code Rules & Exception Diffs',
  NET: 'Asset / DCIM / IPAM Lookup',
  KB: 'Knowledge Base & Client Environment',
  ENG: 'Engineering Issue / PR Tracking',
  RB: 'SOC Runbooks & Playbooks',
  CBOM: 'Offline Cryptographic Asset Discovery (CBOM)',
};

/** Tool-to-group mapping for built-in Agent OS SOC / Blue-Team MCP tools. */
export const SOC_TOOL_GROUP_MAP: Record<string, MsvGroup> = {
  // SIEM / Triage
  soc_triage_alert: 'SIEM',
  soc_search_alerts: 'SIEM',
  soc_close_alert: 'SIEM',
  close_alert: 'SIEM',
  // CTI
  soc_extract_iocs: 'CTI',
  soc_enrich_ioc: 'CTI',
  // CASE
  soc_build_case: 'CASE',
  soc_request_user_verification: 'CASE',
  // DAC
  soc_validate_detection_rule: 'DAC',
  soc_diff_rule_exception: 'DAC',
  soc_detect_coverage_gaps: 'DAC',
  apply_detection_rule: 'DAC',
  // EDR / Containment
  isolate_endpoint: 'EDR',
  release_endpoint_isolation: 'EDR',
  kill_process: 'EDR',
  disable_user: 'EDR',
  // RB
  soc_list_runbooks: 'RB',
  soc_propose_runbook_skill: 'RB',
  // CBOM
  cbom_scan_workspace: 'CBOM',
  cbom_summarize_quantum_risk: 'CBOM',
};

/**
 * Irreversible or high-impact SOC containment / mutation tools that MUST ALWAYS require
 * a verified human `DecisionReceipt` — even when enabled in the agent's MSV.
 */
export const SOC_RECEIPT_REQUIRED_TOOLS = new Set<string>([
  'isolate_endpoint',
  'release_endpoint_isolation',
  'kill_process',
  'disable_user',
  'close_alert',
  'soc_close_alert',
  'apply_detection_rule',
]);

export interface ParsedMcpSkillVector {
  version: '1';
  groups: Record<MsvGroup, boolean>;
  toolOverrides: Record<string, boolean>;
  canonical: string;
  sha256: string;
}

export const DEFAULT_SOC_READONLY_MSV =
  'MSV:1/SIEM:Y/EDR:N/CTI:Y/CASE:Y/DAC:Y/NET:N/KB:Y/ENG:N/RB:Y/CBOM:Y';

const TOOL_NAME_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/i;

export function createDefaultMsvGroups(overrides?: Partial<Record<MsvGroup, boolean>>): Record<MsvGroup, boolean> {
  const base: Record<MsvGroup, boolean> = {
    SIEM: false,
    EDR: false,
    CTI: false,
    CASE: false,
    DAC: false,
    NET: false,
    KB: false,
    ENG: false,
    RB: false,
    CBOM: false,
  };
  if (overrides) {
    for (const g of MSV_GROUPS) {
      if (typeof overrides[g] === 'boolean') base[g] = overrides[g]!;
    }
  }
  return base;
}

export function formatMcpSkillVector(
  groups: Record<MsvGroup, boolean>,
  toolOverrides: Record<string, boolean> = {},
): string {
  const parts: string[] = ['MSV:1'];
  for (const g of MSV_GROUPS) {
    parts.push(`${g}:${groups[g] ? 'Y' : 'N'}`);
  }
  const sortedTools = Object.keys(toolOverrides).sort((a, b) => a.localeCompare(b));
  for (const tool of sortedTools) {
    parts.push(`SK:${tool}=${toolOverrides[tool] ? 'Y' : 'N'}`);
  }
  return parts.join('/');
}

export function computeMcpSkillVectorSha256(canonicalMsv: string): string {
  return createHash('sha256').update(canonicalMsv, 'utf8').digest('hex');
}

export function parseMcpSkillVector(raw: string): ParsedMcpSkillVector {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) {
    throw new Error(`${MSV_INVALID_FORMAT_CODE}: MCP Skill Vector cannot be empty.`);
  }
  const tokens = trimmed.split('/').filter(Boolean);
  const header = tokens[0];
  if (header !== 'MSV:1') {
    throw new Error(`${MSV_INVALID_FORMAT_CODE}: MSV must begin with "MSV:1/" (got "${header ?? ''}").`);
  }

  const groups = createDefaultMsvGroups();
  const toolOverrides: Record<string, boolean> = {};
  const validGroups = new Set<string>(MSV_GROUPS);

  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.startsWith('SK:')) {
      const rest = token.slice(3);
      const eq = rest.indexOf('=');
      if (eq <= 0) {
        throw new Error(`${MSV_INVALID_FORMAT_CODE}: Invalid SK override "${token}" (expected SK:<tool>=Y|N).`);
      }
      const toolName = rest.slice(0, eq).trim();
      const flag = rest.slice(eq + 1).trim().toUpperCase();
      if (!TOOL_NAME_RE.test(toolName) || (flag !== 'Y' && flag !== 'N')) {
        throw new Error(`${MSV_INVALID_FORMAT_CODE}: Invalid SK override "${token}".`);
      }
      toolOverrides[toolName] = flag === 'Y';
      continue;
    }

    const colon = token.indexOf(':');
    if (colon <= 0) {
      throw new Error(`${MSV_INVALID_FORMAT_CODE}: Invalid metric token "${token}".`);
    }
    const groupName = token.slice(0, colon).trim().toUpperCase();
    const flag = token.slice(colon + 1).trim().toUpperCase();
    if (!validGroups.has(groupName) || (flag !== 'Y' && flag !== 'N')) {
      throw new Error(`${MSV_INVALID_FORMAT_CODE}: Unknown group or flag "${token}".`);
    }
    groups[groupName as MsvGroup] = flag === 'Y';
  }

  const canonical = formatMcpSkillVector(groups, toolOverrides);
  return {
    version: '1',
    groups,
    toolOverrides,
    canonical,
    sha256: computeMcpSkillVectorSha256(canonical),
  };
}

/**
 * Resolves whether a given tool is enabled under an MSV.
 * Explicit `SK:<tool>=Y|N` overrides take precedence over group-level flags; unknown tools fail closed.
 */
export function isToolEnabledByMsv(
  vector: ParsedMcpSkillVector,
  toolName: string,
  explicitGroup?: MsvGroup,
): boolean {
  if (Object.prototype.hasOwnProperty.call(vector.toolOverrides, toolName)) {
    return Boolean(vector.toolOverrides[toolName]);
  }
  const group = explicitGroup ?? SOC_TOOL_GROUP_MAP[toolName];
  if (!group) return false;
  return Boolean(vector.groups[group]);
}

/**
 * Enforces strict subset attenuation for delegated agents:
 * child MSV can NEVER enable any group or tool that is disabled in the parent MSV.
 */
export function assertMsvAttenuation(
  parentMsv: ParsedMcpSkillVector | string,
  childMsv: ParsedMcpSkillVector | string,
): { ok: true } | { ok: false; code: typeof MSV_ATTENUATION_VIOLATION_CODE; violations: string[] } {
  const parent = typeof parentMsv === 'string' ? parseMcpSkillVector(parentMsv) : parentMsv;
  const child = typeof childMsv === 'string' ? parseMcpSkillVector(childMsv) : childMsv;
  const violations: string[] = [];

  for (const g of MSV_GROUPS) {
    if (child.groups[g] && !parent.groups[g]) {
      violations.push(`Group "${g}" widened from N -> Y.`);
    }
  }

  const allToolNames = new Set<string>([
    ...Object.keys(parent.toolOverrides),
    ...Object.keys(child.toolOverrides),
    ...Object.keys(SOC_TOOL_GROUP_MAP),
  ]);
  for (const tool of allToolNames) {
    const parentAllowed = isToolEnabledByMsv(parent, tool);
    const childAllowed = isToolEnabledByMsv(child, tool);
    if (childAllowed && !parentAllowed) {
      violations.push(`Tool "${tool}" widened from disabled -> enabled.`);
    }
  }

  if (violations.length > 0) {
    return { ok: false, code: MSV_ATTENUATION_VIOLATION_CODE, violations };
  }
  return { ok: true };
}

/**
 * Full fail-closed authorization gate for a SOC/MCP tool call:
 * 1. Tool must be enabled by the active `MSV`.
 * 2. Destructive / containment tools ALWAYS require a verified `DecisionReceipt` digest.
 */
export function evaluateSocToolAuthorization(params: {
  vector: ParsedMcpSkillVector | string;
  toolName: string;
  group?: MsvGroup;
  verifiedReceiptDigest?: string;
}):
  | { allowed: true; requiresReceipt: boolean; msvSha256: string }
  | {
      allowed: false;
      code: typeof MSV_TOOL_DISABLED_CODE | typeof SOC_CONTAINMENT_RECEIPT_REQUIRED_CODE;
      reason: string;
      msvSha256: string;
    } {
  const parsed = typeof params.vector === 'string' ? parseMcpSkillVector(params.vector) : params.vector;
  if (!isToolEnabledByMsv(parsed, params.toolName, params.group)) {
    return {
      allowed: false,
      code: MSV_TOOL_DISABLED_CODE,
      reason: `Tool "${params.toolName}" is disabled by active MCP Skill Vector (${parsed.canonical}).`,
      msvSha256: parsed.sha256,
    };
  }
  const requiresReceipt = SOC_RECEIPT_REQUIRED_TOOLS.has(params.toolName);
  if (requiresReceipt && !params.verifiedReceiptDigest?.trim()) {
    return {
      allowed: false,
      code: SOC_CONTAINMENT_RECEIPT_REQUIRED_CODE,
      reason: `High-impact SOC containment/mutation tool "${params.toolName}" requires a verified human DecisionReceipt.`,
      msvSha256: parsed.sha256,
    };
  }
  return { allowed: true, requiresReceipt, msvSha256: parsed.sha256 };
}
