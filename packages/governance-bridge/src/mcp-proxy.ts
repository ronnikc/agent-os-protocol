// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Universal Zero-Code MCP Governance Proxy (`@agent-os-protocol/governance-bridge` — Phase 18 / AO-18A).
 *
 * Wraps ANY upstream stdio or Streamable-HTTP MCP server (`2024-11-05` JSON-RPC 2.0) without
 * modifying the MCP client (Claude Desktop, Cursor, Windsurf, LangGraph, CrewAI) or the upstream
 * MCP server:
 *  - Default-deny mutating tool classification (explicit read-only allowlist)
 *  - Declarative `McpProxyPolicyRuleSet` + `McpProxyMandateScope` preflight enforcement
 *  - Fail-closed cryptographic `DecisionReceipt` gate (`-32001 APPROVAL_REQUIRED` + canonical `termsDigest`)
 *  - `InboundPromptFirewall` sanitization & secret redaction on all upstream tool outputs
 *  - Tamper-evident `.agent-os-audit.json` & EU AI Act / ISO 27001 / SOC 2 Compliance Pack recording
 */

import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createInterface, type Interface as ReadlineInterface } from 'node:readline';
import {
  computeRequestTermsDigest,
  verifyDecisionReceipt,
  scanAndSanitizeUntrustedInput,
  type CapabilityRefusalRecord,
  type DecisionReceipt,
  type ExecutionGovernancePipeline,
  type InjectionRiskLevel,
  type WorkloadIdentityContext,
} from '@agent-os-protocol/protocol-core';
import type { AgentOsGovernanceBridge } from './index.js';
import type { WagTokenEndpointService } from './wag-token-endpoint.js';

export const MCP_PROXY_PROTOCOL_VERSION = '2024-11-05' as const;
export const MCP_STREAMABLE_HTTP_PROTOCOL_VERSION = '2025-03-26' as const;
export const MCP_SESSION_HEADER = 'mcp-session-id' as const;

export const MCP_PROXY_ERROR_CODES = {
  APPROVAL_REQUIRED: -32001,
  POLICY_DENIED: -32002,
  MANDATE_DENIED: -32003,
  SPEND_CAP_EXCEEDED: -32004,
  OUTPUT_BLOCKED: -32005,
  UPSTREAM_ERROR: -32010,
} as const;

export interface McpJsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface McpJsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface McpJsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: McpJsonRpcError;
}

export type McpToolClassification = 'readOnly' | 'mutating' | 'payment';

export interface McpProxyPolicyRule {
  id: string;
  description?: string;
  effect: 'allow' | 'deny';
  actions?: string[];
  resourcePrefixes?: string[];
  maxAmountUsd?: number;
  blockVoiceOrigin?: boolean;
}

export interface McpProxyPolicyRuleSet {
  version: 1;
  name: string;
  defaultEffect: 'allow' | 'deny';
  rules: McpProxyPolicyRule[];
}

export interface McpProxyMandateScope {
  grantId?: string;
  allowedTools?: string[];
  deniedTools?: string[];
  maxSpendUsd?: number;
  expiresAt?: string;
  revoked?: boolean;
}

export interface McpUpstreamTransport {
  send(request: McpJsonRpcRequest): Promise<McpJsonRpcResponse | null>;
  close?(): Promise<void> | void;
}

export interface McpGovernanceMetadata {
  proxyVersion: string;
  classification: McpToolClassification;
  sanitized: boolean;
  firewallRisk: InjectionRiskLevel;
  findingsCount: number;
  secretsRedacted: boolean;
  termsDigest?: string;
  receiptDigest?: string;
  workloadIdentity?: WorkloadIdentityContext;
}

export interface McpGovernanceProxyConfig {
  bridge: AgentOsGovernanceBridge;
  upstream: McpUpstreamTransport;
  /** Explicit allowlist of read-only MCP tool names. Any tool NOT listed defaults to mutating (fail-closed). */
  readOnlyTools?: string[];
  /** Tool names classified as payment actions (also auto-classified when `amountUsd` is present in args). */
  paymentTools?: string[];
  /** Optional declarative policy ruleset evaluated before approval gating. */
  policyRuleSet?: McpProxyPolicyRuleSet;
  /** Optional mandate scope bounding allowed/denied tools, spend ceiling, and expiry. */
  mandate?: McpProxyMandateScope;
  /** How to handle prompt-injection findings in upstream tool outputs (`sanitize` default, or `block`). */
  firewallMode?: 'sanitize' | 'block';
  /** Risk threshold when `firewallMode === 'block'` (`high` default). */
  firewallBlockThreshold?: 'medium' | 'high';
  /** Optional file path to auto-write tamper-evident `.agent-os-audit.json` after tool calls. */
  auditOutputPath?: string;
  /** Optional shared `ExecutionGovernancePipeline` (defaults to `bridge.getPipeline()`). */
  pipeline?: ExecutionGovernancePipeline;
  /** Optional IETF WAG OAuth Token Endpoint service mounted on HTTP proxy server. */
  wagTokenEndpoint?: WagTokenEndpointService;
  /** When true (and `wagTokenEndpoint` is configured), `POST /mcp` requires a valid WAG Bearer token. */
  requireWagAuth?: boolean;
  /** Canonical MCP resource URI expected in WAG Bearer access token `aud` claim. */
  wagResourceUri?: string;
}

/**
 * In-memory MCP upstream transport for embedding or deterministic verification.
 */
export class InMemoryMcpUpstream implements McpUpstreamTransport {
  constructor(
    private readonly handler: (req: McpJsonRpcRequest) => Promise<McpJsonRpcResponse | null> | McpJsonRpcResponse | null,
  ) {}

  async send(request: McpJsonRpcRequest): Promise<McpJsonRpcResponse | null> {
    return await this.handler(request);
  }
}

/**
 * Upstream stdio MCP server transport (spawns any MCP server binary without `shell: true`).
 */
export class StdioMcpUpstream implements McpUpstreamTransport {
  private child: ChildProcessWithoutNullStreams | null = null;
  private rl: ReadlineInterface | null = null;
  private readonly pending = new Map<
    string,
    {
      resolve: (res: McpJsonRpcResponse) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();
  private nextSyntheticId = 1;
  private closed = false;

  constructor(
    private readonly command: string,
    private readonly args: string[] = [],
    private readonly options: {
      cwd?: string;
      env?: NodeJS.ProcessEnv;
      timeoutMs?: number;
    } = {},
  ) {}

  private ensureStarted(): void {
    if (this.child || this.closed) return;
    const child = spawn(this.command, this.args, {
      cwd: this.options.cwd,
      env: this.options.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;
    const rl = createInterface({ input: child.stdout });
    this.rl = rl;

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed: McpJsonRpcResponse;
      try {
        parsed = JSON.parse(trimmed) as McpJsonRpcResponse;
      } catch {
        return;
      }
      if (parsed.id === undefined || parsed.id === null) return;
      const key = String(parsed.id);
      const entry = this.pending.get(key);
      if (entry) {
        clearTimeout(entry.timer);
        this.pending.delete(key);
        entry.resolve(parsed);
      }
    });

    child.on('exit', (code, signal) => {
      const err = new Error(`Upstream MCP stdio process exited (code=${code ?? 'null'}, signal=${signal ?? 'none'}).`);
      for (const [key, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        this.pending.delete(key);
        entry.reject(err);
      }
      this.child = null;
    });
  }

  async send(request: McpJsonRpcRequest): Promise<McpJsonRpcResponse | null> {
    if (this.closed) {
      throw new Error('StdioMcpUpstream is closed.');
    }
    this.ensureStarted();
    const child = this.child;
    if (!child || !child.stdin.writable) {
      throw new Error('Upstream MCP stdio process stdin is not writable.');
    }

    const isNotification = request.id === undefined;
    if (isNotification) {
      child.stdin.write(`${JSON.stringify(request)}\n`);
      return null;
    }

    const outboundId = request.id ?? `proxy_${this.nextSyntheticId++}`;
    const key = String(outboundId);
    const timeoutMs = this.options.timeoutMs ?? 15_000;

    return await new Promise<McpJsonRpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(key);
        reject(new Error(`Upstream MCP stdio timeout after ${timeoutMs}ms for method "${request.method}".`));
      }, timeoutMs);
      this.pending.set(key, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ ...request, id: outboundId })}\n`);
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const [key, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(key);
      entry.reject(new Error('StdioMcpUpstream closed.'));
    }
    if (this.rl) {
      this.rl.removeAllListeners();
      this.rl.close();
      this.rl = null;
    }
    if (this.child) {
      const proc = this.child;
      this.child = null;
      if (proc.exitCode === null && !proc.killed) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            try {
              proc.kill('SIGKILL');
            } catch {
              // ignore
            }
            resolve();
          }, 500);
          proc.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
          try {
            proc.stdin.end();
          } catch {
            // ignore
          }
          try {
            proc.kill();
          } catch {
            // ignore
          }
        });
      }
    }
  }
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1';
}

export function validateMcpUpstreamUrl(rawUrl: string): { ok: true; url: URL } | { ok: false; error: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: `Invalid upstream MCP URL: "${rawUrl}"` };
  }
  if (parsed.protocol === 'https:') {
    const h = parsed.hostname.toLowerCase();
    if (h === '169.254.169.254' || h === 'metadata.google.internal') {
      return { ok: false, error: `Upstream MCP URL host "${h}" is blocked by SSRF guard.` };
    }
    return { ok: true, url: parsed };
  }
  if (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname)) {
    return { ok: true, url: parsed };
  }
  return {
    ok: false,
    error: `Upstream MCP URL must use https: (http: is restricted to loopback hosts), got "${parsed.protocol}//${parsed.hostname}".`,
  };
}

/**
 * Streamable-HTTP upstream MCP server transport with strict HTTPS / loopback SSRF guard.
 */
export class HttpMcpUpstream implements McpUpstreamTransport {
  private readonly targetUrl: string;
  private readonly headers: Record<string, string>;
  private readonly timeoutMs: number;

  constructor(
    url: string,
    options: {
      headers?: Record<string, string>;
      timeoutMs?: number;
    } = {},
  ) {
    const check = validateMcpUpstreamUrl(url);
    if (!check.ok) {
      throw new Error(check.error);
    }
    this.targetUrl = check.url.toString();
    this.headers = { ...(options.headers ?? {}) };
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  async send(request: McpJsonRpcRequest): Promise<McpJsonRpcResponse | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(this.targetUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          ...this.headers,
        },
        body: JSON.stringify(request),
        signal: controller.signal,
      });
      if (request.id === undefined && (res.status === 202 || res.status === 204)) {
        return null;
      }
      if (!res.ok) {
        return {
          jsonrpc: '2.0',
          id: request.id ?? null,
          error: {
            code: MCP_PROXY_ERROR_CODES.UPSTREAM_ERROR,
            message: `Upstream MCP HTTP server returned HTTP ${res.status}`,
          },
        };
      }
      return (await res.json()) as McpJsonRpcResponse;
    } finally {
      clearTimeout(timer);
    }
  }
}

function matchesPolicyRule(
  rule: McpProxyPolicyRule,
  input: { action: string; resource: string; amountUsd?: number; inputSource?: string },
): boolean {
  if (rule.actions && rule.actions.length > 0 && !rule.actions.includes('*') && !rule.actions.includes(input.action)) {
    return false;
  }
  if (
    rule.resourcePrefixes &&
    rule.resourcePrefixes.length > 0 &&
    !rule.resourcePrefixes.some((p) => input.resource.startsWith(p))
  ) {
    return false;
  }
  if (rule.blockVoiceOrigin && input.inputSource !== 'voice') {
    return false;
  }
  if (typeof rule.maxAmountUsd === 'number' && Number.isFinite(rule.maxAmountUsd)) {
    if (typeof input.amountUsd !== 'number') return false;
    if (rule.effect === 'deny') return input.amountUsd > rule.maxAmountUsd;
    return input.amountUsd <= rule.maxAmountUsd;
  }
  return true;
}

function evaluateProxyPolicyRuleSet(
  ruleSet: McpProxyPolicyRuleSet,
  input: { action: string; resource: string; amountUsd?: number; inputSource?: string },
): { allowed: boolean; matchedRuleId?: string; reason: string; isSpendCap?: boolean } {
  for (const rule of ruleSet.rules) {
    if (rule.effect === 'deny' && matchesPolicyRule(rule, input)) {
      const isSpendCap =
        typeof rule.maxAmountUsd === 'number' &&
        typeof input.amountUsd === 'number' &&
        input.amountUsd > rule.maxAmountUsd;
      return {
        allowed: false,
        matchedRuleId: rule.id,
        reason: rule.description || `Denied by policy rule "${rule.id}"`,
        isSpendCap,
      };
    }
  }
  for (const rule of ruleSet.rules) {
    if (rule.effect === 'allow' && matchesPolicyRule(rule, input)) {
      return {
        allowed: true,
        matchedRuleId: rule.id,
        reason: rule.description || `Allowed by policy rule "${rule.id}"`,
      };
    }
  }
  if (ruleSet.defaultEffect === 'allow') {
    return { allowed: true, reason: `Allowed by defaultEffect of "${ruleSet.name}"` };
  }
  return { allowed: false, reason: `Denied by defaultEffect of "${ruleSet.name}"` };
}

function extractAmountUsd(args: Record<string, unknown>): number | undefined {
  for (const key of ['amountUsd', 'amount_usd', 'maxSpendUsd', 'costUsd']) {
    const val = args[key];
    if (typeof val === 'number' && Number.isFinite(val)) return val;
  }
  return undefined;
}

function extractDecisionReceipt(
  params: Record<string, unknown>,
  rawArgs: Record<string, unknown>,
): { receipt?: DecisionReceipt; cleanArgs: Record<string, unknown> } {
  const cleanArgs: Record<string, unknown> = {};
  let argReceipt: DecisionReceipt | undefined;
  for (const [k, v] of Object.entries(rawArgs)) {
    if (k === '_decisionReceipt' && v && typeof v === 'object') {
      argReceipt = v as DecisionReceipt;
    } else {
      cleanArgs[k] = v;
    }
  }
  const meta = params._meta as Record<string, unknown> | undefined;
  const metaReceipt =
    meta && meta.decisionReceipt && typeof meta.decisionReceipt === 'object'
      ? (meta.decisionReceipt as DecisionReceipt)
      : undefined;
  return {
    receipt: metaReceipt ?? argReceipt,
    cleanArgs,
  };
}

function riskRank(risk: InjectionRiskLevel): number {
  switch (risk) {
    case 'none':
      return 0;
    case 'low':
      return 1;
    case 'medium':
      return 2;
    case 'high':
      return 3;
  }
}

function sanitizeJsonValue(
  value: unknown,
  source: string,
  mode: 'sanitize' | 'block',
  blockThreshold: 'medium' | 'high',
  stats: {
    sanitized: boolean;
    maxRisk: InjectionRiskLevel;
    findingsCount: number;
    secretsRedacted: boolean;
    blocked: boolean;
  },
): unknown {
  if (typeof value === 'string') {
    const scan = scanAndSanitizeUntrustedInput(value, { source, mode, blockThreshold });
    if (scan.findings.length > 0 || scan.secretsRedacted) {
      stats.sanitized = true;
    }
    if (riskRank(scan.risk) > riskRank(stats.maxRisk)) {
      stats.maxRisk = scan.risk;
    }
    stats.findingsCount += scan.findings.length;
    if (scan.secretsRedacted) stats.secretsRedacted = true;
    if (scan.blocked) stats.blocked = true;
    return scan.sanitizedText;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonValue(item, source, mode, blockThreshold, stats));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = sanitizeJsonValue(v, source, mode, blockThreshold, stats);
    }
    return out;
  }
  return value;
}

export class McpGovernanceProxy {
  private readonly bridge: AgentOsGovernanceBridge;

  // Non-consuming preflight. The execution pipeline still authorizes the actual dispatch.
  async verifyTypedApproval(tool: string, args: Record<string, unknown>, receipt: DecisionReceipt): Promise<boolean> {
    const payload = receipt?.payload;
    const at = Date.parse(payload?.decided_at ?? '');
    const age = Date.now() - at;
    if (payload?.decision !== 'approved' || payload.lobby_id !== this.bridge.lobbyId ||
        payload.agent_id !== this.bridge.agentId || !Number.isFinite(age) || age < -30_000 || age > 300_000 ||
        !this.bridge.trustedPublicKeys.length || !/^[a-f0-9]{64}$/i.test(receipt.payload_digest)) return false;
    const digest = computeRequestTermsDigest({
      title: `MCP tool ${tool}`,
      category: this.classifyTool(tool, args) === 'payment' ? 'payment' : 'mcp_tool_call',
      terms: { tool, arguments: args },
    });
    if (payload.terms_digest !== digest) return false;
    const check = await verifyDecisionReceipt(receipt, {
      trustedPublicKeys: this.bridge.trustedPublicKeys, requireTrustedSigner: true,
    });
    return check.valid;
  }

  private readonly pipeline: ExecutionGovernancePipeline;
  private readonly upstream: McpUpstreamTransport;
  private readonly readOnlyTools: Set<string>;
  private readonly paymentTools: Set<string>;
  private readonly policyRuleSet?: McpProxyPolicyRuleSet;
  private readonly mandate?: McpProxyMandateScope;
  private readonly firewallMode: 'sanitize' | 'block';
  private readonly firewallBlockThreshold: 'medium' | 'high';
  private readonly auditOutputPath?: string;
  private readonly wagTokenEndpoint?: WagTokenEndpointService;
  private readonly requireWagAuth: boolean;
  private readonly wagResourceUri?: string;
  private httpServer: Server | null = null;
  private totalCalls = 0;
  private totalRefusals = 0;

  constructor(config: McpGovernanceProxyConfig) {
    this.bridge = config.bridge;
    this.pipeline = config.pipeline ?? config.bridge.getPipeline();
    this.upstream = config.upstream;
    this.readOnlyTools = new Set((config.readOnlyTools ?? []).map((t) => t.trim()).filter(Boolean));
    this.paymentTools = new Set((config.paymentTools ?? []).map((t) => t.trim()).filter(Boolean));
    this.policyRuleSet = config.policyRuleSet;
    this.mandate = config.mandate;
    this.firewallMode = config.firewallMode ?? 'sanitize';
    this.firewallBlockThreshold = config.firewallBlockThreshold ?? 'high';
    this.auditOutputPath = config.auditOutputPath;
    this.wagTokenEndpoint = config.wagTokenEndpoint;
    this.requireWagAuth = Boolean(config.requireWagAuth);
    this.wagResourceUri = config.wagResourceUri;
  }

  getPipeline(): ExecutionGovernancePipeline {
    return this.pipeline;
  }

  /**
   * Default-deny tool classifier: only tools explicitly listed in `readOnlyTools` bypass the
   * cryptographic `DecisionReceipt` mutation gate.
   */
  classifyTool(toolName: string, args: Record<string, unknown> = {}): McpToolClassification {
    if (this.paymentTools.has(toolName) || extractAmountUsd(args) !== undefined) {
      return 'payment';
    }
    if (this.readOnlyTools.has(toolName)) {
      return 'readOnly';
    }
    return 'mutating';
  }

  private flushAuditFile(): void {
    if (!this.auditOutputPath) return;
    const { auditBundle } = this.bridge.exportAuditAndCompliance();
    writeFileSync(this.auditOutputPath, `${JSON.stringify(auditBundle, null, 2)}\n`, 'utf8');
  }

  private checkMandate(
    toolName: string,
    amountUsd: number | undefined,
  ): { ok: true } | { ok: false; code: number; refusal: CapabilityRefusalRecord } {
    const m = this.mandate;
    if (!m) return { ok: true };

    if (m.revoked) {
      const refusal = this.bridge.recordExternalRefusal({
        action: `mcp:${toolName}`,
        resource: toolName,
        reasonCode: 'MANDATE_REVOKED',
        reason: `Mandate "${m.grantId ?? 'default'}" has been revoked.`,
      });
      return { ok: false, code: MCP_PROXY_ERROR_CODES.MANDATE_DENIED, refusal };
    }

    if (m.expiresAt && Date.parse(m.expiresAt) <= Date.now()) {
      const refusal = this.bridge.recordExternalRefusal({
        action: `mcp:${toolName}`,
        resource: toolName,
        reasonCode: 'MANDATE_EXPIRED',
        reason: `Mandate "${m.grantId ?? 'default'}" expired at ${m.expiresAt}.`,
      });
      return { ok: false, code: MCP_PROXY_ERROR_CODES.MANDATE_DENIED, refusal };
    }

    if (m.deniedTools && m.deniedTools.includes(toolName)) {
      const refusal = this.bridge.recordExternalRefusal({
        action: `mcp:${toolName}`,
        resource: toolName,
        reasonCode: 'ACTION_NOT_ALLOWED',
        reason: `MCP tool "${toolName}" is explicitly denied by mandate "${m.grantId ?? 'default'}".`,
      });
      return { ok: false, code: MCP_PROXY_ERROR_CODES.MANDATE_DENIED, refusal };
    }

    if (m.allowedTools && m.allowedTools.length > 0 && !m.allowedTools.includes('*') && !m.allowedTools.includes(toolName)) {
      const refusal = this.bridge.recordExternalRefusal({
        action: `mcp:${toolName}`,
        resource: toolName,
        reasonCode: 'ACTION_NOT_ALLOWED',
        reason: `MCP tool "${toolName}" is outside mandate allowedTools.`,
      });
      return { ok: false, code: MCP_PROXY_ERROR_CODES.MANDATE_DENIED, refusal };
    }

    if (typeof m.maxSpendUsd === 'number' && typeof amountUsd === 'number' && amountUsd > m.maxSpendUsd) {
      const refusal = this.bridge.recordExternalRefusal({
        action: `mcp:${toolName}`,
        resource: toolName,
        reasonCode: 'SPEND_CAP_EXCEEDED',
        reason: `Requested $${amountUsd} exceeds mandate maxSpendUsd ($${m.maxSpendUsd}).`,
      });
      return { ok: false, code: MCP_PROXY_ERROR_CODES.SPEND_CAP_EXCEEDED, refusal };
    }

    return { ok: true };
  }

  /**
   * Process a single JSON-RPC 2.0 MCP message through Agent OS governance gates.
   */
  async handleRequest(
    request: McpJsonRpcRequest,
    context?: { workloadIdentity?: WorkloadIdentityContext },
  ): Promise<McpJsonRpcResponse | null> {
    const id = request.id ?? null;

    if (request.method !== 'tools/call') {
      return await this.upstream.send(request);
    }

    this.totalCalls += 1;
    const params = (request.params ?? {}) as Record<string, unknown>;
    const toolName = typeof params.name === 'string' ? params.name.trim() : '';
    if (!toolName) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: 'Invalid params: tools/call requires a non-empty string "name".' },
      };
    }

    const rawArgs =
      params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
        ? (params.arguments as Record<string, unknown>)
        : {};
    const { receipt, cleanArgs } = extractDecisionReceipt(params, rawArgs);
    const amountUsd = extractAmountUsd(cleanArgs);
    const classification = this.classifyTool(toolName, cleanArgs);
    const meta = params._meta as Record<string, unknown> | undefined;
    const sources = [meta?.inputSource, meta?.input_source, cleanArgs.inputSource, cleanArgs.input_source];
    const voice = sources.some(v => String(v ?? '').split(',').some(s => s.trim().toLowerCase() === 'voice'));
    const inputSource = voice ? 'voice' : typeof meta?.inputSource === 'string' ? meta.inputSource : undefined;

    // 1. Mandate preflight
    const mandateCheck = this.checkMandate(toolName, amountUsd);
    if (!mandateCheck.ok) {
      this.totalRefusals += 1;
      this.flushAuditFile();
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: mandateCheck.code,
          message: mandateCheck.refusal.reason,
          data: {
            code: mandateCheck.refusal.reasonCode,
            classification,
            refusal: mandateCheck.refusal,
          },
        },
      };
    }

    // 2. PolicyRuleSet preflight
    if (this.policyRuleSet) {
      const policyOutcome = evaluateProxyPolicyRuleSet(this.policyRuleSet, {
        action: toolName,
        resource: `mcp://${toolName}`,
        amountUsd,
        inputSource,
      });
      if (!policyOutcome.allowed) {
        const refusal = this.bridge.recordExternalRefusal({
          action: `mcp:${toolName}`,
          resource: `mcp://${toolName}`,
          reasonCode: policyOutcome.isSpendCap ? 'SPEND_CAP_EXCEEDED' : 'POLICY_DENIED',
          reason: policyOutcome.reason,
        });
        this.totalRefusals += 1;
        this.flushAuditFile();
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: policyOutcome.isSpendCap
              ? MCP_PROXY_ERROR_CODES.SPEND_CAP_EXCEEDED
              : MCP_PROXY_ERROR_CODES.POLICY_DENIED,
            message: policyOutcome.reason,
            data: {
              code: refusal.reasonCode,
              matchedRuleId: policyOutcome.matchedRuleId,
              classification,
              refusal,
            },
          },
        };
      }
    }

    // 3. Payment spend cap + unified ExecutionGovernancePipeline (mandate, policy, OPA, DecisionReceipt, upstream dispatch)
    if (classification === 'payment' && typeof amountUsd === 'number' && amountUsd > this.bridge.maxSpendUsd) {
      const refusal = this.bridge.recordExternalRefusal({
        action: `mcp:${toolName}`,
        resource: `mcp://${toolName}`,
        reasonCode: 'SPEND_CAP_EXCEEDED',
        reason: `Requested $${amountUsd} exceeds bridge maxSpendUsd ($${this.bridge.maxSpendUsd}).`,
      });
      this.totalRefusals += 1;
      this.flushAuditFile();
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: MCP_PROXY_ERROR_CODES.SPEND_CAP_EXCEEDED,
          message: refusal.reason,
          data: { code: 'SPEND_CAP_EXCEEDED', classification, refusal },
        },
      };
    }

    const upstreamReq: McpJsonRpcRequest = {
      jsonrpc: '2.0',
      id: request.id,
      method: 'tools/call',
      params: {
        name: toolName,
        arguments: cleanArgs,
      },
    };

    const pipeOutcome = await this.pipeline.execute<McpJsonRpcResponse | null>({
      callerKind: 'mcp-proxy',
      action: toolName,
      resource: `mcp://${toolName}`,
      title: `MCP tool ${toolName}`,
      category: classification === 'payment' ? 'payment' : 'mcp_tool_call',
      amountUsd,
      inputSource: inputSource ?? (context?.workloadIdentity && !receipt ? 'wag_only' : undefined),
      workloadIdentity: context?.workloadIdentity,
      terms: { tool: toolName, arguments: cleanArgs },
      requireApproval: classification !== 'readOnly',
      decisionReceipt: receipt,
      execute: () => this.upstream.send(upstreamReq),
    });

    if (!pipeOutcome.ok) {
      this.totalRefusals += 1;
      this.flushAuditFile();
      const errCode =
        pipeOutcome.code === 'MANDATE_REVOKED' ||
        pipeOutcome.code === 'MANDATE_EXPIRED' ||
        pipeOutcome.code === 'ACTION_NOT_ALLOWED'
          ? MCP_PROXY_ERROR_CODES.MANDATE_DENIED
          : pipeOutcome.code === 'SPEND_CAP_EXCEEDED'
            ? MCP_PROXY_ERROR_CODES.SPEND_CAP_EXCEEDED
            : pipeOutcome.code === 'POLICY_DENIED' || pipeOutcome.code === 'OPA_DENIED'
              ? MCP_PROXY_ERROR_CODES.POLICY_DENIED
              : pipeOutcome.code === 'EXECUTION_ERROR'
                ? MCP_PROXY_ERROR_CODES.UPSTREAM_ERROR
                : MCP_PROXY_ERROR_CODES.APPROVAL_REQUIRED;
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: errCode,
          message: pipeOutcome.error,
          data: {
            code: pipeOutcome.code,
            requestId: pipeOutcome.requestId,
            termsDigest: pipeOutcome.termsDigest,
            classification,
            refusal: pipeOutcome.refusal,
          },
        },
      };
    }

    const termsDigest = classification !== 'readOnly' ? pipeOutcome.termsDigest : undefined;
    const receiptDigest = pipeOutcome.receipt?.payload_digest;
    const upstreamRes = pipeOutcome.result;
    if (!upstreamRes) return null;
    if (upstreamRes.error) {
      this.flushAuditFile();
      return upstreamRes;
    }

    // 5. InboundPromptFirewall sanitization & secret redaction on upstream tool output
    const stats = {
      sanitized: false,
      maxRisk: 'none' as InjectionRiskLevel,
      findingsCount: 0,
      secretsRedacted: false,
      blocked: false,
    };
    const sanitizedResult = sanitizeJsonValue(
      upstreamRes.result,
      `mcp:${toolName}`,
      this.firewallMode,
      this.firewallBlockThreshold,
      stats,
    );

    if (stats.blocked) {
      const refusal = this.bridge.recordExternalRefusal({
        action: `mcp:${toolName}:output`,
        resource: `mcp://${toolName}`,
        reasonCode: 'POLICY_DENIED',
        reason: `Upstream MCP tool "${toolName}" output blocked by InboundPromptFirewall (risk=${stats.maxRisk}, findings=${stats.findingsCount}).`,
      });
      this.totalRefusals += 1;
      this.flushAuditFile();
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: MCP_PROXY_ERROR_CODES.OUTPUT_BLOCKED,
          message: refusal.reason,
          data: {
            code: 'OUTPUT_BLOCKED',
            firewallRisk: stats.maxRisk,
            findingsCount: stats.findingsCount,
            refusal,
          },
        },
      };
    }

    const governanceMeta: McpGovernanceMetadata = {
      proxyVersion: MCP_PROXY_PROTOCOL_VERSION,
      classification,
      sanitized: stats.sanitized,
      firewallRisk: stats.maxRisk,
      findingsCount: stats.findingsCount,
      secretsRedacted: stats.secretsRedacted,
      ...(termsDigest ? { termsDigest } : {}),
      ...(receiptDigest ? { receiptDigest } : {}),
      ...(context?.workloadIdentity ? { workloadIdentity: context.workloadIdentity } : {}),
    };

    this.flushAuditFile();

    const finalResult =
      sanitizedResult && typeof sanitizedResult === 'object' && !Array.isArray(sanitizedResult)
        ? { ...(sanitizedResult as Record<string, unknown>), _agentOsGovernance: governanceMeta }
        : { value: sanitizedResult, _agentOsGovernance: governanceMeta };

    return {
      jsonrpc: '2.0',
      id: upstreamRes.id ?? id,
      result: finalResult,
    };
  }

  getStats(): { totalCalls: number; totalRefusals: number; readOnlyTools: string[]; paymentTools: string[] } {
    return {
      totalCalls: this.totalCalls,
      totalRefusals: this.totalRefusals,
      readOnlyTools: [...this.readOnlyTools],
      paymentTools: [...this.paymentTools],
    };
  }

  /**
   * Serve newline-delimited JSON-RPC 2.0 over stdin/stdout (drop-in wrapper for Claude Desktop,
   * Cursor, Windsurf, or any stdio MCP host).
   */
  serveStdio(
    input: NodeJS.ReadableStream = process.stdin,
    output: NodeJS.WritableStream = process.stdout,
  ): ReadlineInterface {
    const rl = createInterface({ input });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let req: McpJsonRpcRequest;
      try {
        req = JSON.parse(trimmed) as McpJsonRpcRequest;
      } catch {
        output.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error: invalid JSON-RPC payload.' },
          })}\n`,
        );
        return;
      }
      void this.handleRequest(req)
        .then((res) => {
          if (res) {
            output.write(`${JSON.stringify(res)}\n`);
          }
        })
        .catch((err: unknown) => {
          output.write(
            `${JSON.stringify({
              jsonrpc: '2.0',
              id: req.id ?? null,
              error: {
                code: MCP_PROXY_ERROR_CODES.UPSTREAM_ERROR,
                message: err instanceof Error ? err.message : String(err),
              },
            })}\n`,
          );
        });
    });
    return rl;
  }

  /**
   * Start a loopback-bound Streamable-HTTP JSON-RPC proxy server (`POST /mcp` or `POST /`, `GET /health`).
   */
  async startHttpServer(options: { port?: number; host?: string } = {}): Promise<{
    server: Server;
    url: string;
    port: number;
  }> {
    const host = options.host ?? '127.0.0.1';
    const port = options.port ?? 0;
    const activeSessions = new Map<string, { createdAt: string; lastSeenAt: string }>();

    const isLoopbackBind = host === '127.0.0.1' || host === 'localhost' || host === '::1';
    const isLoopbackHostHeader = (rawHost: string | undefined): boolean =>
      typeof rawHost === 'string' && /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(rawHost.trim());
    const isLoopbackOrigin = (rawOrigin: string): boolean => {
      try {
        const u = new URL(rawOrigin);
        return (u.protocol === 'http:' || u.protocol === 'https:') && /^(?:localhost|127\.0\.0\.1|\[::1\])$/i.test(u.hostname);
      } catch {
        return false;
      }
    };

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      // DNS rebinding & cross-site browser CSRF guard when bound to loopback
      if (isLoopbackBind) {
        if (req.headers.host && !isLoopbackHostHeader(req.headers.host)) {
          res.writeHead(403, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'FORBIDDEN_HOST', message: 'Non-loopback Host header rejected on loopback MCP proxy.' }));
          return;
        }
        if (
          req.headers['sec-fetch-site'] === 'cross-site' ||
          (typeof req.headers.origin === 'string' && !isLoopbackOrigin(req.headers.origin))
        ) {
          res.writeHead(403, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'FORBIDDEN_ORIGIN', message: 'Cross-origin browser requests are blocked on loopback MCP proxy.' }));
          return;
        }
      }

      const urlPath = (req.url || '/').split('?')[0];
      if (this.wagTokenEndpoint && this.wagTokenEndpoint.handleHttpRequest(req, res)) {
        return;
      }

      if (req.method === 'GET' && urlPath === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            service: 'agent-os-mcp-proxy',
            protocolVersion: MCP_PROXY_PROTOCOL_VERSION,
            streamableHttpVersion: MCP_STREAMABLE_HTTP_PROTOCOL_VERSION,
            wagEnabled: Boolean(this.wagTokenEndpoint),
            activeSessions: activeSessions.size,
            ...this.getStats(),
          }),
        );
        return;
      }

      if (req.method === 'DELETE' && (urlPath === '/' || urlPath === '/mcp')) {
        const sid = typeof req.headers[MCP_SESSION_HEADER] === 'string' ? req.headers[MCP_SESSION_HEADER].trim() : '';
        if (!sid || !activeSessions.has(sid)) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'UNKNOWN_MCP_SESSION', message: 'MCP session not found or already closed.' }));
          return;
        }
        activeSessions.delete(sid);
        res.writeHead(204);
        res.end();
        return;
      }

      if (req.method !== 'POST' || (urlPath !== '/' && urlPath !== '/mcp')) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not found. Use POST /mcp, DELETE /mcp, or GET /health.' }));
        return;
      }

      const contentType = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'].toLowerCase() : '';
      if (contentType && !contentType.includes('application/json')) {
        res.writeHead(415, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'UNSUPPORTED_MEDIA_TYPE', message: 'POST /mcp requires Content-Type: application/json.' }));
        return;
      }

      let verifiedWorkload: WorkloadIdentityContext | undefined;
      if (this.wagTokenEndpoint) {
        const authHeader =
          typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;
        const boundAddr = server.address();
        const boundPort = typeof boundAddr === 'object' && boundAddr ? boundAddr.port : port;
        const expectedResource = this.wagResourceUri ?? `http://${host}:${boundPort}/mcp`;
        if (authHeader || this.requireWagAuth) {
          const check = this.wagTokenEndpoint.verifyBearerHeader(authHeader, expectedResource);
          if (!check.ok) {
            res.writeHead(401, {
              'content-type': 'application/json',
              'www-authenticate': `Bearer realm="agent-os-mcp-proxy", error="invalid_token", error_description="${check.error.replace(/"/g, "'")}"`,
            });
            res.end(JSON.stringify({ error: check.code, message: check.error }));
            return;
          }
          verifiedWorkload = check.identity;
        }
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      const MAX_BODY_BYTES = 1024 * 1024;
      let aborted = false;

      req.on('data', (chunk: Buffer) => {
        totalBytes += chunk.length;
        if (totalBytes > MAX_BODY_BYTES) {
          aborted = true;
          res.writeHead(413, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Payload too large (max 1 MiB).' }));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });

      req.on('end', () => {
        if (aborted) return;
        let rpcReq: McpJsonRpcRequest;
        try {
          rpcReq = JSON.parse(Buffer.concat(chunks).toString('utf8')) as McpJsonRpcRequest;
        } catch {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: null,
              error: { code: -32700, message: 'Parse error: invalid JSON.' },
            }),
          );
          return;
        }

        const incomingSid =
          typeof req.headers[MCP_SESSION_HEADER] === 'string' ? req.headers[MCP_SESSION_HEADER].trim() : '';
        if (incomingSid && rpcReq.method !== 'initialize' && !activeSessions.has(incomingSid)) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'UNKNOWN_MCP_SESSION', message: `Unknown or terminated MCP session "${incomingSid}".` }));
          return;
        }
        let assignedSid = incomingSid;
        if (rpcReq.method === 'initialize') {
          assignedSid = incomingSid || `mcp-sess-${randomUUID()}`;
          activeSessions.set(assignedSid, { createdAt: new Date().toISOString(), lastSeenAt: new Date().toISOString() });
        } else if (assignedSid && activeSessions.has(assignedSid)) {
          activeSessions.get(assignedSid)!.lastSeenAt = new Date().toISOString();
        }

        void this.handleRequest(rpcReq, { workloadIdentity: verifiedWorkload })
          .then((rpcRes) => {
            const headers: Record<string, string> = { 'content-type': 'application/json' };
            if (assignedSid) {
              headers[MCP_SESSION_HEADER] = assignedSid;
            }
            if (!rpcRes) {
              res.writeHead(202, assignedSid ? { [MCP_SESSION_HEADER]: assignedSid } : undefined);
              res.end();
              return;
            }
            res.writeHead(200, headers);
            res.end(JSON.stringify(rpcRes));
          })
          .catch((err: unknown) => {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: rpcReq.id ?? null,
                error: {
                  code: MCP_PROXY_ERROR_CODES.UPSTREAM_ERROR,
                  message: err instanceof Error ? err.message : String(err),
                },
              }),
            );
          });
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });

    this.httpServer = server;
    const addr = server.address();
    const boundPort = typeof addr === 'object' && addr ? addr.port : port;
    return {
      server,
      port: boundPort,
      url: `http://${host}:${boundPort}/mcp`,
    };
  }

  async close(): Promise<void> {
    if (this.httpServer) {
      const srv = this.httpServer;
      this.httpServer = null;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    if (this.upstream.close) {
      await this.upstream.close();
    }
  }
}
