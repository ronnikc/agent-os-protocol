// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * MSV-Gated Offline SOC Triage & Detection-as-Code MCP Server (JSON-RPC 2.0).
 *
 * Exposes vendor-neutral Blue-Team SOC tools controlled by a CVSS-style
 * MCP Skill Vector (`MSV:1/...`):
 *  - `tools/list` returns ONLY tools enabled by the active MSV.
 *  - `tools/call` enforces `evaluateSocToolAuthorization` fail-closed on every call:
 *      - Disabled group/tool -> `MSV_TOOL_DISABLED`
 *      - High-impact containment/mutation (`isolate_endpoint`, `close_alert`, `apply_detection_rule`)
 *        -> ALWAYS requires a verified `DecisionReceipt` (`SOC_CONTAINMENT_RECEIPT_REQUIRED`).
 */

import { createInterface } from 'node:readline';
import {
  DEFAULT_SOC_READONLY_MSV,
  buildDetectionExceptionDiff,
  buildSocTriageCase,
  detectCoverageAndRunbookGaps,
  evaluateSocToolAuthorization,
  extractAndDefangIocs,
  isToolEnabledByMsv,
  parseMcpSkillVector,
  validateDetectionRule,
  type DetectionExceptionEntry,
  type ParsedMcpSkillVector,
  type SocAlertInput,
} from '@agent-os-protocol/protocol-core';

export interface SocMcpJsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface SocMcpJsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: Record<string, unknown> };
}

export const SOC_MCP_TOOLS = [
  {
    name: 'soc_extract_iocs',
    description:
      'Extract and defang IOCs (IPv4 with RFC1918/public scope, domains, URLs, SHA-256/SHA-1/MD5 hashes, CVEs, emails) from raw alert logs with secret redaction.',
    inputSchema: {
      type: 'object',
      required: ['raw_text'],
      properties: {
        raw_text: { type: 'string', description: 'Raw alert payload or log snippet' },
      },
    },
  },
  {
    name: 'soc_triage_alert',
    description:
      'Build a structured SOC1/SOC2 triage case with risk score, extracted IOCs, optional "Is this you?" user confirmation card, and receipt-gated containment proposals.',
    inputSchema: {
      type: 'object',
      required: ['alert_id', 'title', 'severity', 'raw_log'],
      properties: {
        alert_id: { type: 'string' },
        title: { type: 'string' },
        rule_name: { type: 'string' },
        severity: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] },
        user: { type: 'string' },
        host: { type: 'string' },
        source_ip: { type: 'string' },
        mitre_techniques: { type: 'array' },
        suspicious_login: { type: 'boolean' },
        raw_log: { type: 'string' },
      },
    },
  },
  {
    name: 'soc_validate_detection_rule',
    description:
      'Offline Detection-as-Code validator for Elastic Security JSON or Sigma YAML rules (checks metadata, MITRE ATT&CK tags, and rejects wildcard-only queries).',
    inputSchema: {
      type: 'object',
      required: ['content', 'format'],
      properties: {
        content: { type: 'string', description: 'Rule JSON or Sigma YAML content' },
        format: { type: 'string', enum: ['elastic-json', 'sigma-yaml'] },
      },
    },
  },
  {
    name: 'soc_diff_rule_exception',
    description:
      'Generate an exact non-mutating Detection-as-Code exception diff preview for human review (never writes to disk or syncs to SIEM without a signed DecisionReceipt).',
    inputSchema: {
      type: 'object',
      required: ['rule_json', 'exception'],
      properties: {
        rule_json: { type: 'string' },
        exception: { type: 'object' },
      },
    },
  },
  {
    name: 'soc_detect_coverage_gaps',
    description:
      'Detect MITRE ATT&CK visibility gaps and missing SOC runbook skills, emitting a Test-Before-Admit Skill Studio proposal when uncovered.',
    inputSchema: {
      type: 'object',
      required: ['alert_type', 'mitre_techniques', 'existing_rule_mitre_techniques', 'existing_skill_slugs'],
      properties: {
        alert_type: { type: 'string' },
        mitre_techniques: { type: 'array' },
        existing_rule_mitre_techniques: { type: 'array' },
        existing_skill_slugs: { type: 'array' },
      },
    },
  },
  {
    name: 'isolate_endpoint',
    description:
      'High-impact EDR endpoint isolation (fail-closed: requires EDR:Y in MSV AND a verified human DecisionReceipt digest).',
    inputSchema: {
      type: 'object',
      required: ['host'],
      properties: {
        host: { type: 'string' },
        reason: { type: 'string' },
        verified_receipt_digest: { type: 'string' },
      },
    },
  },
] as const;

export class SocMcpServer {
  readonly msv: ParsedMcpSkillVector;

  constructor(options?: { msv?: string | ParsedMcpSkillVector }) {
    const raw = options?.msv ?? DEFAULT_SOC_READONLY_MSV;
    this.msv = typeof raw === 'string' ? parseMcpSkillVector(raw) : raw;
  }

  handleRequest(req: SocMcpJsonRpcRequest): SocMcpJsonRpcResponse {
    const id = req.id ?? null;

    if (req.method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: {
            name: 'agent-os-soc-mcp',
            version: '5.6.0',
            msv: this.msv.canonical,
            msvSha256: this.msv.sha256,
          },
        },
      };
    }

    if (req.method === 'tools/list') {
      const enabledTools = SOC_MCP_TOOLS.filter((tool) => isToolEnabledByMsv(this.msv, tool.name));
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: enabledTools,
          msv: this.msv.canonical,
        },
      };
    }

    if (req.method === 'tools/call') {
      const params = req.params ?? {};
      const toolName = String(params.name ?? '');
      const args = (params.arguments && typeof params.arguments === 'object'
        ? params.arguments
        : {}) as Record<string, unknown>;

      const verifiedReceiptDigest =
        typeof args.verified_receipt_digest === 'string' ? args.verified_receipt_digest : undefined;
      const auth = evaluateSocToolAuthorization({
        vector: this.msv,
        toolName,
        verifiedReceiptDigest,
      });
      if (!auth.allowed) {
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32001,
            message: `${auth.code}: ${auth.reason}`,
            data: { code: auth.code, msvSha256: auth.msvSha256 },
          },
        };
      }

      try {
        let payload: unknown;
        switch (toolName) {
          case 'soc_extract_iocs':
            payload = extractAndDefangIocs(String(args.raw_text ?? ''));
            break;
          case 'soc_triage_alert': {
            const alert: SocAlertInput = {
              alertId: String(args.alert_id ?? 'alert-unknown'),
              title: String(args.title ?? 'Untitled Alert'),
              ...(typeof args.rule_name === 'string' ? { ruleName: args.rule_name } : {}),
              severity: (['low', 'medium', 'high', 'critical'].includes(String(args.severity))
                ? String(args.severity)
                : 'medium') as SocAlertInput['severity'],
              ...(typeof args.user === 'string' ? { user: args.user } : {}),
              ...(typeof args.host === 'string' ? { host: args.host } : {}),
              ...(typeof args.source_ip === 'string' ? { sourceIp: args.source_ip } : {}),
              ...(Array.isArray(args.mitre_techniques)
                ? { mitreTechniques: args.mitre_techniques.map(String) }
                : {}),
              ...(typeof args.suspicious_login === 'boolean' ? { suspiciousLogin: args.suspicious_login } : {}),
              rawLog: String(args.raw_log ?? ''),
            };
            payload = buildSocTriageCase(alert);
            break;
          }
          case 'soc_validate_detection_rule':
            payload = validateDetectionRule(
              String(args.content ?? ''),
              args.format === 'sigma-yaml' ? 'sigma-yaml' : 'elastic-json',
            );
            break;
          case 'soc_diff_rule_exception':
            payload = buildDetectionExceptionDiff(
              String(args.rule_json ?? '{}'),
              args.exception as DetectionExceptionEntry,
            );
            break;
          case 'soc_detect_coverage_gaps':
            payload = detectCoverageAndRunbookGaps({
              alertType: String(args.alert_type ?? ''),
              mitreTechniques: Array.isArray(args.mitre_techniques) ? args.mitre_techniques.map(String) : [],
              existingRuleMitreTechniques: Array.isArray(args.existing_rule_mitre_techniques)
                ? args.existing_rule_mitre_techniques.map(String)
                : [],
              existingSkillSlugs: Array.isArray(args.existing_skill_slugs) ? args.existing_skill_slugs.map(String) : [],
            });
            break;
          case 'isolate_endpoint':
            payload = {
              status: 'queued_for_edr_adapter',
              host: String(args.host ?? ''),
              reason: String(args.reason ?? 'Containment approved via verified DecisionReceipt'),
              verifiedReceiptDigest,
              msvSha256: auth.msvSha256,
            };
            break;
          default:
            return {
              jsonrpc: '2.0',
              id,
              error: { code: -32601, message: `Unknown SOC MCP tool: ${toolName}` },
            };
        }

        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
          },
        };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32000,
            message: err instanceof Error ? err.message : String(err),
          },
        };
      }
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${req.method}` },
    };
  }

  serveStdio(): void {
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const req = JSON.parse(trimmed) as SocMcpJsonRpcRequest;
        const resp = this.handleRequest(req);
        if (req.id !== undefined) {
          process.stdout.write(`${JSON.stringify(resp)}\n`);
        }
      } catch (err) {
        process.stdout.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: err instanceof Error ? err.message : 'Parse error' },
          })}\n`,
        );
      }
    });
  }
}
