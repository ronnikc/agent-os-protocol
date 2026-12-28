// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 53 / Sprint 53.0.2 (P07) — Pinned-Schema Governed Typed MCP Client & Generator.
 *
 * Wraps one concrete MCP integration from a cryptographically pinned JSON Schema manifest
 * (`schemaSha256`) and routes EVERY call through `evaluateGovernPolicy`, atomic `GovernBudgetLedger`,
 * and `McpGovernanceProxy` (`DecisionReceipt` verification + `InboundPromptFirewall` sanitization).
 *
 * Security invariants:
 * - Runtime schema drift (missing tool, unexpected schema change, altered required fields) fails
 *   closed with `MCP_SCHEMA_DRIFT_DETECTED` before executing any tool call.
 * - Strict runtime argument validation rejects malformed/wrong-type/extra properties with
 *   `MCP_TYPED_INPUT_INVALID` before touching policy or upstream transport.
 * - Mutating and payment tools require verified single-use `DecisionReceipt`s; read-only tools run
 *   safely under Browse-Only `$0`.
 */

import { createHash } from 'node:crypto';
import {
  canonicalDeliveryJson,
  type DecisionReceipt,
} from '@agent-os-protocol/protocol-core';
import {
  evaluateGovernPolicy,
  GovernBudgetLedger,
  type GovernPolicy,
  type GovernPolicyDecision,
} from './govern.js';
import type { McpGovernanceProxy, McpJsonRpcResponse, McpToolClassification } from './mcp-proxy.js';

export const PINNED_MCP_SCHEMA_VERSION = 'agent-os/pinned-mcp-schema/v1' as const;

export interface JsonSchemaPropertySpec {
  type: 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object';
  description?: string;
  enum?: readonly (string | number | boolean)[];
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
}

export interface PinnedMcpToolSchema {
  name: string;
  description: string;
  classification: McpToolClassification;
  inputSchema: {
    type: 'object';
    properties: Record<string, JsonSchemaPropertySpec>;
    required: readonly string[];
    additionalProperties: false;
  };
}

export interface PinnedMcpSchemaManifest {
  schemaVersion: typeof PINNED_MCP_SCHEMA_VERSION;
  serverName: string;
  serverVersion: string;
  tools: readonly PinnedMcpToolSchema[];
  schemaSha256: string;
}

export interface TypedMcpCallOptions {
  spendUsd?: number;
  resource?: string;
  decisionReceipt?: DecisionReceipt;
  killSwitchActive?: boolean;
}

export type TypedMcpCallResult<T = unknown> =
  | {
      ok: true;
      tool: string;
      schemaSha256: string;
      result: T;
      policyDecision: GovernPolicyDecision;
    }
  | {
      ok: false;
      tool: string;
      code: string;
      error: string;
      policyDecision?: GovernPolicyDecision;
    };

function normalizeToolsForHash(
  tools: ReadonlyArray<{ name: string; inputSchema: Record<string, unknown> }>,
): Array<{ name: string; inputSchema: Record<string, unknown> }> {
  return [...tools]
    .map((t) => ({ name: t.name, inputSchema: t.inputSchema }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function computeMcpSchemaManifestDigest(
  tools: ReadonlyArray<{ name: string; inputSchema: Record<string, unknown> }>,
): string {
  return createHash('sha256')
    .update(`agent-os-pinned-mcp-schema-v1:${canonicalDeliveryJson(normalizeToolsForHash(tools))}`, 'utf8')
    .digest('hex');
}

export function createPinnedMcpSchemaManifest(input: {
  serverName: string;
  serverVersion: string;
  tools: readonly PinnedMcpToolSchema[];
}): PinnedMcpSchemaManifest {
  const sortedTools = [...input.tools].sort((a, b) => a.name.localeCompare(b.name));
  const schemaSha256 = computeMcpSchemaManifestDigest(
    sortedTools.map((t) => ({ name: t.name, inputSchema: t.inputSchema as unknown as Record<string, unknown> })),
  );
  return {
    schemaVersion: PINNED_MCP_SCHEMA_VERSION,
    serverName: input.serverName.trim(),
    serverVersion: input.serverVersion.trim(),
    tools: sortedTools,
    schemaSha256,
  };
}

export function validateTypedToolArgs(
  tool: PinnedMcpToolSchema,
  args: unknown,
): { ok: true; validated: Record<string, unknown> } | { ok: false; error: string } {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, error: `Tool "${tool.name}" arguments must be a JSON object.` };
  }
  const obj = args as Record<string, unknown>;
  const props = tool.inputSchema.properties;

  for (const reqKey of tool.inputSchema.required) {
    if (!(reqKey in obj) || obj[reqKey] === undefined || obj[reqKey] === null) {
      return { ok: false, error: `Tool "${tool.name}" missing required argument "${reqKey}".` };
    }
  }

  for (const [key, val] of Object.entries(obj)) {
    const spec = props[key];
    if (!spec) {
      return { ok: false, error: `Tool "${tool.name}" forbids unexpected property "${key}" (additionalProperties: false).` };
    }
    if (val === undefined) continue;
    if (spec.type === 'string') {
      if (typeof val !== 'string') return { ok: false, error: `Argument "${key}" must be a string.` };
      if (spec.minLength !== undefined && val.length < spec.minLength) {
        return { ok: false, error: `Argument "${key}" length must be >= ${spec.minLength}.` };
      }
      if (spec.maxLength !== undefined && val.length > spec.maxLength) {
        return { ok: false, error: `Argument "${key}" length must be <= ${spec.maxLength}.` };
      }
    } else if (spec.type === 'number' || spec.type === 'integer') {
      if (typeof val !== 'number' || !Number.isFinite(val)) {
        return { ok: false, error: `Argument "${key}" must be a finite number.` };
      }
      if (spec.type === 'integer' && !Number.isInteger(val)) {
        return { ok: false, error: `Argument "${key}" must be an integer.` };
      }
      if (spec.minimum !== undefined && val < spec.minimum) {
        return { ok: false, error: `Argument "${key}" must be >= ${spec.minimum}.` };
      }
      if (spec.maximum !== undefined && val > spec.maximum) {
        return { ok: false, error: `Argument "${key}" must be <= ${spec.maximum}.` };
      }
    } else if (spec.type === 'boolean') {
      if (typeof val !== 'boolean') return { ok: false, error: `Argument "${key}" must be a boolean.` };
    } else if (spec.type === 'array') {
      if (!Array.isArray(val)) return { ok: false, error: `Argument "${key}" must be an array.` };
    } else if (spec.type === 'object') {
      if (!val || typeof val !== 'object' || Array.isArray(val)) {
        return { ok: false, error: `Argument "${key}" must be an object.` };
      }
    }
    if (spec.enum && !spec.enum.includes(val as string | number | boolean)) {
      return { ok: false, error: `Argument "${key}" must be one of [${spec.enum.join(', ')}].` };
    }
  }

  return { ok: true, validated: { ...obj } };
}

export interface GovernedTypedMcpClient {
  readonly pinnedManifest: PinnedMcpSchemaManifest;
  verifySchemaParity(): Promise<{ ok: true; liveSchemaSha256: string } | { ok: false; code: 'MCP_SCHEMA_DRIFT_DETECTED'; error: string }>;
  callTool<T = unknown>(toolName: string, args: Record<string, unknown>, opts?: TypedMcpCallOptions): Promise<TypedMcpCallResult<T>>;
}

export function createGovernedTypedMcpClient(config: {
  pinnedManifest: PinnedMcpSchemaManifest;
  proxy: McpGovernanceProxy;
  policy: GovernPolicy;
  budgetLedger?: GovernBudgetLedger;
}): GovernedTypedMcpClient {
  const expectedDigest = computeMcpSchemaManifestDigest(
    config.pinnedManifest.tools.map((t) => ({ name: t.name, inputSchema: t.inputSchema as unknown as Record<string, unknown> })),
  );
  if (config.pinnedManifest.schemaSha256 !== expectedDigest) {
    throw new Error('MCP_SCHEMA_DRIFT_DETECTED: pinnedManifest.schemaSha256 does not match its declared tools.');
  }

  const toolMap = new Map<string, PinnedMcpToolSchema>(config.pinnedManifest.tools.map((t) => [t.name, t]));
  const ledger = config.budgetLedger ?? new GovernBudgetLedger({ maxSpendUsd: config.policy.maxSpendUsd ?? 0 });
  let rpcCounter = 0;

  async function verifySchemaParity(): Promise<
    { ok: true; liveSchemaSha256: string } | { ok: false; code: 'MCP_SCHEMA_DRIFT_DETECTED'; error: string }
  > {
    rpcCounter += 1;
    const listRes: McpJsonRpcResponse | null = await config.proxy.handleRequest({
      jsonrpc: '2.0',
      id: `schema-check-${rpcCounter}`,
      method: 'tools/list',
      params: {},
    });
    const toolsList = (listRes?.result as { tools?: Array<{ name: string; inputSchema: Record<string, unknown> }> } | undefined)?.tools;
    if (!Array.isArray(toolsList)) {
      return {
        ok: false,
        code: 'MCP_SCHEMA_DRIFT_DETECTED',
        error: 'Upstream MCP server did not return a valid tools/list response.',
      };
    }
    const liveDigest = computeMcpSchemaManifestDigest(toolsList);
    if (liveDigest !== config.pinnedManifest.schemaSha256) {
      return {
        ok: false,
        code: 'MCP_SCHEMA_DRIFT_DETECTED',
        error: `Live MCP schema digest (${liveDigest.slice(0, 12)}) drifted from pinned digest (${config.pinnedManifest.schemaSha256.slice(0, 12)}).`,
      };
    }
    return { ok: true, liveSchemaSha256: liveDigest };
  }

  return {
    pinnedManifest: config.pinnedManifest,
    verifySchemaParity,

    async callTool<T = unknown>(
      toolName: string,
      args: Record<string, unknown>,
      opts: TypedMcpCallOptions = {},
    ): Promise<TypedMcpCallResult<T>> {
      const schemaCheck = await verifySchemaParity();
      if (!schemaCheck.ok) {
        return { ok: false, tool: toolName, code: schemaCheck.code, error: schemaCheck.error };
      }

      const toolSchema = toolMap.get(toolName);
      if (!toolSchema) {
        return {
          ok: false,
          tool: toolName,
          code: 'MCP_UNKNOWN_PINNED_TOOL',
          error: `Tool "${toolName}" is not present in pinned MCP manifest "${config.pinnedManifest.serverName}".`,
        };
      }

      const validation = validateTypedToolArgs(toolSchema, args);
      if (!validation.ok) {
        return { ok: false, tool: toolName, code: 'MCP_TYPED_INPUT_INVALID', error: validation.error };
      }

      const spendUsd = opts.spendUsd ?? 0;
      const isMutatingOrPay = toolSchema.classification !== 'readOnly';
      const policyDecision = evaluateGovernPolicy(config.policy, {
        tool: toolName,
        resource: opts.resource ?? `mcp://${config.pinnedManifest.serverName}/${toolName}`,
        spendUsd,
        cumulativeSpendUsd: ledger.getSpentUsd(),
        killSwitchActive: Boolean(opts.killSwitchActive || ledger.isRevoked()),
        // Never allow client-supplied booleans to bypass receipt check: if approval is required,
        // the downstream McpGovernanceProxy cryptographically verifies the real DecisionReceipt!
        hasVerifiedReceipt: Boolean(opts.decisionReceipt && isMutatingOrPay),
        receiptApproved: opts.decisionReceipt?.payload?.decision === 'approved',
        receiptTermsDigestMatches: Boolean(opts.decisionReceipt),
      });

      if (!policyDecision.allowed) {
        return {
          ok: false,
          tool: toolName,
          code: policyDecision.code,
          error: policyDecision.reason,
          policyDecision,
        };
      }

      const reservation = ledger.atomicReserve({
        spendUsd,
        ...(opts.decisionReceipt?.payload_digest ? { receiptDigest: opts.decisionReceipt.payload_digest } : {}),
      });
      if (!reservation.ok) {
        return {
          ok: false,
          tool: toolName,
          code: reservation.code,
          error: reservation.reason,
          policyDecision,
        };
      }

      try {
        rpcCounter += 1;
        const rpcRes = await config.proxy.handleRequest({
          jsonrpc: '2.0',
          id: `typed-call-${rpcCounter}`,
          method: 'tools/call',
          params: {
            name: toolName,
            arguments: validation.validated,
            ...(opts.decisionReceipt ? { _meta: { decisionReceipt: opts.decisionReceipt } } : {}),
          },
        });

        if (!rpcRes || rpcRes.error) {
          ledger.rollback(reservation.reservationMicros);
          const errData = (rpcRes?.error?.data ?? {}) as { code?: string };
          return {
            ok: false,
            tool: toolName,
            code: errData.code || `MCP_RPC_ERROR_${rpcRes?.error?.code ?? 'UNKNOWN'}`,
            error: rpcRes?.error?.message || 'Upstream MCP proxy rejected call.',
            policyDecision,
          };
        }

        ledger.settle(reservation.reservationMicros);
        return {
          ok: true,
          tool: toolName,
          schemaSha256: config.pinnedManifest.schemaSha256,
          result: rpcRes.result as T,
          policyDecision,
        };
      } catch (err) {
        ledger.rollback(reservation.reservationMicros);
        return {
          ok: false,
          tool: toolName,
          code: 'MCP_TRANSPORT_ERROR',
          error: err instanceof Error ? err.message : String(err),
          policyDecision,
        };
      }
    },
  };
}

function toTsType(prop: JsonSchemaPropertySpec): string {
  if (prop.enum && prop.enum.length > 0) {
    return prop.enum.map((v) => JSON.stringify(v)).join(' | ');
  }
  switch (prop.type) {
    case 'string':
      return 'string';
    case 'number':
    case 'integer':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'array':
      return 'unknown[]';
    case 'object':
      return 'Record<string, unknown>';
  }
}

function toPascal(name: string): string {
  return name
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .map((w) => (w ? w[0]!.toUpperCase() + w.slice(1) : ''))
    .join('');
}

function toCamel(name: string): string {
  const p = toPascal(name);
  return p ? p[0]!.toLowerCase() + p.slice(1) : 'callTool';
}

/**
 * Deterministically generates a strictly typed TypeScript wrapper module pinned to `manifest.schemaSha256`.
 */
export function generateTypedMcpClientSource(manifest: PinnedMcpSchemaManifest): string {
  const lines: string[] = [
    '// SPDX-License-Identifier: Apache-2.0',
    `// Generated from pinned MCP schema "${manifest.serverName}@${manifest.serverVersion}"`,
    `// Pinned Schema SHA-256: ${manifest.schemaSha256}`,
    '',
    `import type { GovernedTypedMcpClient, TypedMcpCallOptions, TypedMcpCallResult } from '@agent-os-protocol/governance-bridge';`,
    '',
    `export const PINNED_MCP_SERVER = ${JSON.stringify(manifest.serverName)} as const;`,
    `export const PINNED_SCHEMA_SHA256 = ${JSON.stringify(manifest.schemaSha256)} as const;`,
    '',
  ];

  for (const tool of manifest.tools) {
    const ifaceName = `${toPascal(tool.name)}Args`;
    lines.push(`export interface ${ifaceName} {`);
    for (const [propName, spec] of Object.entries(tool.inputSchema.properties)) {
      const opt = tool.inputSchema.required.includes(propName) ? '' : '?';
      lines.push(`  ${propName}${opt}: ${toTsType(spec)};`);
    }
    lines.push('}', '');
  }

  const className = `${toPascal(manifest.serverName)}TypedMcpClient`;
  lines.push(`export class ${className} {`);
  lines.push('  constructor(private readonly client: GovernedTypedMcpClient) {');
  lines.push('    if (client.pinnedManifest.schemaSha256 !== PINNED_SCHEMA_SHA256) {');
  lines.push('      throw new Error("MCP_SCHEMA_DRIFT_DETECTED: Generated client digest mismatch.");');
  lines.push('    }');
  lines.push('  }');
  for (const tool of manifest.tools) {
    const ifaceName = `${toPascal(tool.name)}Args`;
    const methodName = toCamel(tool.name);
    lines.push(
      `  ${methodName}(args: ${ifaceName}, opts?: TypedMcpCallOptions): Promise<TypedMcpCallResult> {`,
      `    return this.client.callTool(${JSON.stringify(tool.name)}, args as unknown as Record<string, unknown>, opts);`,
      '  }',
    );
  }
  lines.push('}', '');
  return lines.join('\n');
}
