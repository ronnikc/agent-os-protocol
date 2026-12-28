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
  inputSource?: string;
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

type McpSchemaEntry = Pick<PinnedMcpToolSchema, 'name' | 'classification' | 'inputSchema'>;

export function computeMcpSchemaManifestDigest(tools: ReadonlyArray<McpSchemaEntry>): string {
  const entries = tools.map(({ name, classification, inputSchema }) => ({ name, classification, inputSchema }))
    .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  return createHash('sha256')
    .update(`agent-os-pinned-mcp-schema-v1:${canonicalDeliveryJson(entries)}`, 'utf8')
    .digest('hex');
}

function checkManifest(input: Pick<PinnedMcpSchemaManifest, 'tools' | 'serverName' | 'serverVersion'>): void {
  const invalid = () => { throw new Error('MCP_SCHEMA_DRIFT_DETECTED: unsupported or ambiguous schema'); };
  const names = new Set(['constructor', 'client', 'then', 'prototype']);
  const safeName = /^[a-zA-Z][a-zA-Z0-9_.-]*$/;
  if (!safeName.test(input.serverName) || !/^[a-zA-Z0-9_.+-]+$/.test(input.serverVersion) || !input.tools.length) invalid();
  for (const tool of input.tools) {
    const method = toCamel(tool.name);
    const schema = tool.inputSchema;
    if (!safeName.test(tool.name) || names.has(method) ||
        !['readOnly', 'mutating', 'payment'].includes(tool.classification) ||
        schema.type !== 'object' || schema.additionalProperties !== false || !Array.isArray(schema.required) ||
        Object.keys(schema).some(k => !['type', 'properties', 'required', 'additionalProperties'].includes(k)) ||
        schema.required.some(k => !Object.hasOwn(schema.properties, k))) invalid();
    names.add(method);
    for (const [key, spec] of Object.entries(schema.properties)) {
      if (!safeName.test(key) || Object.hasOwn(Object.prototype, key) || key === 'prototype' ||
          !['string', 'number', 'integer', 'boolean', 'array', 'object'].includes(spec.type) ||
          Object.keys(spec).some(k => !['type', 'description', 'enum', 'minLength', 'maxLength', 'minimum', 'maximum'].includes(k)) ||
          (spec.enum !== undefined && (!Array.isArray(spec.enum) || !spec.enum.length ||
            spec.enum.some(v => !['string', 'number', 'boolean'].includes(typeof v)))) ||
          [spec.minLength, spec.maxLength].some(x => x !== undefined &&
            (spec.type !== 'string' || !Number.isSafeInteger(x) || x < 0)) ||
          [spec.minimum, spec.maximum].some(x => x !== undefined &&
            (!['integer', 'number'].includes(spec.type) || !Number.isFinite(x)))) invalid();
    }
  }
}

function snapshotManifest(input: PinnedMcpSchemaManifest): PinnedMcpSchemaManifest {
  const manifest = structuredClone(input);
  checkManifest(manifest);
  if (manifest.schemaVersion !== PINNED_MCP_SCHEMA_VERSION ||
      manifest.schemaSha256 !== computeMcpSchemaManifestDigest(manifest.tools)) {
    throw new Error('MCP_SCHEMA_DRIFT_DETECTED: invalid schema pin');
  }
  return manifest;
}

function validJson(value: unknown, depth = 0): boolean {
  if (depth > 48) return false;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'object') return false;
  if (Array.isArray(value)) return Object.keys(value).length === value.length && value.every(v => validJson(v, depth + 1));
  return Object.getPrototypeOf(value) === Object.prototype && Object.entries(value).every(([k, v]) =>
    !['__proto__', 'constructor', 'prototype', '_decisionReceipt', '_meta'].includes(k) && validJson(v, depth + 1));
}

export function createPinnedMcpSchemaManifest(input: {
  serverName: string;
  serverVersion: string;
  tools: readonly PinnedMcpToolSchema[];
}): PinnedMcpSchemaManifest {
  checkManifest(input);
  const sortedTools = [...structuredClone(input.tools)].sort((a, b) => a.name.localeCompare(b.name));
  const schemaSha256 = computeMcpSchemaManifestDigest(sortedTools);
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
  if (!validJson(args) || !args || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, error: `Tool "${tool.name}" arguments must be a JSON object.` };
  }
  const obj = args as Record<string, unknown>;
  const props = tool.inputSchema.properties;

  for (const reqKey of tool.inputSchema.required) {
    if (!Object.hasOwn(obj, reqKey) || obj[reqKey] === undefined || obj[reqKey] === null) {
      return { ok: false, error: `Tool "${tool.name}" missing required argument "${reqKey}".` };
    }
  }

  for (const [key, val] of Object.entries(obj)) {
    const spec = props[key];
    if (!Object.hasOwn(props, key) || !spec) {
      return { ok: false, error: `Tool "${tool.name}" forbids unexpected property "${key}" (additionalProperties: false).` };
    }
    if (val === undefined) return { ok: false, error: 'Undefined arguments are not JSON.' };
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
      if (spec.type === 'integer' && !Number.isSafeInteger(val)) {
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
  config = { ...config, pinnedManifest: snapshotManifest(config.pinnedManifest), policy: structuredClone(config.policy) };
  const toolMap = new Map<string, PinnedMcpToolSchema>(config.pinnedManifest.tools.map((t) => [t.name, t]));
  const ledger = config.budgetLedger ?? new GovernBudgetLedger({ maxSpendUsd: config.policy.maxSpendUsd ?? 0 });
  let rpcCounter = 0;

  async function verifySchemaParity(): Promise<
    { ok: true; liveSchemaSha256: string } | { ok: false; code: 'MCP_SCHEMA_DRIFT_DETECTED'; error: string }
  > {
    rpcCounter += 1;
    const id = `schema-check-${rpcCounter}`;
    let liveDigest: string;
    try {
      const response: McpJsonRpcResponse | null = await config.proxy.handleRequest({
        jsonrpc: '2.0', id, method: 'tools/list', params: {},
      });
      const result = response?.result as { tools?: McpSchemaEntry[]; nextCursor?: string } | undefined;
      if (!response || response.error || response.id !== id || !Array.isArray(result?.tools) || result.nextCursor) {
        throw new Error('Incomplete tools/list');
      }
      liveDigest = computeMcpSchemaManifestDigest(result.tools.map(t => ({
        name: t.name, inputSchema: t.inputSchema, classification: t.classification ?? toolMap.get(t.name)!.classification,
      })));
    } catch {
      return { ok: false, code: 'MCP_SCHEMA_DRIFT_DETECTED', error: 'Cannot verify complete tools/list.' };
    }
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
    get pinnedManifest() { return structuredClone(config.pinnedManifest); },
    verifySchemaParity,

    async callTool<T = unknown>(
      toolName: string,
      args: Record<string, unknown>,
      opts: TypedMcpCallOptions = {},
    ): Promise<TypedMcpCallResult<T>> {
      try {
        args = structuredClone(args);
        opts = structuredClone(opts);
      } catch {
        return { ok: false, tool: toolName, code: 'MCP_TYPED_INPUT_INVALID', error: 'Invalid tool invocation.' };
      }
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

      const resource = `mcp://${config.pinnedManifest.serverName}/${toolName}`;
      const classification = config.proxy.classifyTool(toolName, validation.validated);
      if (classification !== toolSchema.classification || (opts.resource !== undefined && opts.resource !== resource)) {
        return { ok: false, tool: toolName, code: 'MCP_SCHEMA_DRIFT_DETECTED', error: 'Tool authority or resource mismatch.' };
      }
      const amounts = ['amountUsd', 'amount_usd', 'maxSpendUsd', 'costUsd']
        .filter(k => Object.hasOwn(args, k)).map(k => args[k]);
      const amount = amounts[0];
      if ((classification === 'payment' || amounts.length) &&
          (amounts.length !== 1 || typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0 ||
           (opts.spendUsd !== undefined && opts.spendUsd !== amount))) {
        return { ok: false, tool: toolName, code: 'INVALID_SPEND_AMOUNT', error: 'Missing or inconsistent payment amount.' };
      }
      const spendUsd = typeof amount === 'number' ? amount : opts.spendUsd ?? 0;
      if (String(opts.inputSource ?? '').split(',').some(s => s.trim().toLowerCase() === 'voice') &&
          (classification !== 'readOnly' || spendUsd !== 0 || opts.decisionReceipt)) {
        return { ok: false, tool: toolName, code: 'VOICE_CANNOT_SIGN', error: 'Voice cannot authorize this call.' };
      }
      const receipt = opts.decisionReceipt;
      const approved = !!receipt && await config.proxy.verifyTypedApproval(toolName, validation.validated, receipt).catch(() => false);
      if (!approved && (receipt || classification !== 'readOnly')) {
        return { ok: false, tool: toolName, code: 'APPROVAL_REQUIRED', error: 'A current approval for this exact action is required.' };
      }
      const policyDecision = evaluateGovernPolicy(config.policy, {
        tool: toolName,
        resource,
        spendUsd,
        cumulativeSpendUsd: ledger.getCommittedAndReservedUsd(),
        killSwitchActive: Boolean(opts.killSwitchActive || ledger.isRevoked()),
        hasVerifiedReceipt: approved,
        receiptApproved: approved,
        receiptTermsDigestMatches: approved,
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
        const id = `typed-call-${rpcCounter}`;
        const rpcRes = await config.proxy.handleRequest({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: {
            name: toolName,
            arguments: validation.validated,
            _meta: {
              ...(receipt ? { decisionReceipt: receipt } : {}),
              ...(opts.inputSource ? { inputSource: opts.inputSource } : {}),
            },
          },
        });

        // An upstream error or lost response does not prove absence of side effects.
        if (!rpcRes || rpcRes.id !== id || rpcRes.error || !rpcRes.result ||
            (rpcRes.result as { isError?: boolean }).isError) {
          const errData = (rpcRes?.error?.data ?? {}) as { code?: string };
          return {
            ok: false,
            tool: toolName,
            code: errData.code || `MCP_RPC_ERROR_${rpcRes?.error?.code ?? 'UNKNOWN'}`,
            error: 'MCP dispatch did not return a confirmed success. Reconcile any reserved spend.',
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
      } catch {
        // Keep unknown spend reserved until the operator reconciles it.
        return {
          ok: false,
          tool: toolName,
          code: 'MCP_TRANSPORT_ERROR',
          error: 'MCP transport failed. Reconcile any reserved spend.',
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
  manifest = snapshotManifest(manifest);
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
      lines.push(`  ${JSON.stringify(propName)}${opt}: ${toTsType(spec)};`);
    }
    lines.push('}', '');
  }

  const className = `${toPascal(manifest.serverName)}TypedMcpClient`;
  lines.push(`export class ${className} {`);
  lines.push('  constructor(private readonly client: GovernedTypedMcpClient) {');
  lines.push('    if (client.pinnedManifest.serverName !== PINNED_MCP_SERVER || client.pinnedManifest.schemaSha256 !== PINNED_SCHEMA_SHA256) {');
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
