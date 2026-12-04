#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital
//
// Phase 4 Sprint 4.2.0 — AesirX CMP MCP Server (JSON-RPC 2.0 / MCP 2024-11-05).
// Exposes preview-first installation, ePD 5(3) disclosure configuration, privacy scanning,
// multi-wallet Verify & Access setup, and IEEE 7012 agent consent negotiation tools.

import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import type { Ieee7012AgreementId } from '@agent-os/consent-negotiation';
import {
  cmpConfigureConsent,
  cmpEnableAgentNegotiation,
  cmpEnableVerifyAndAccess,
  cmpInstall,
  cmpRollback,
} from './installer.js';
import { scanWorkspacePrivacy, type DetectedFramework } from './scanner.js';

export interface McpJsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface McpJsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export const CMP_MCP_TOOLS = [
  {
    name: 'cmp_install',
    description:
      'Detect JS/Next.js or WordPress framework and generate a preview-first, fail-closed AesirX CMP configuration (apply=false by default).',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceDir: { type: 'string' },
        framework: { type: 'string' },
        apply: { type: 'boolean', default: false },
      },
      required: ['workspaceDir'],
    },
  },
  {
    name: 'cmp_configure_consent',
    description:
      'Generate and validate a canonical-hashed ePrivacy Art. 5(3) Disclosure Manifest with GPC/CCPA and IEEE 7012 support.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceDir: { type: 'string' },
        controllerName: { type: 'string' },
        controllerOrigin: { type: 'string' },
        controllerContact: { type: 'string' },
        policyVersion: { type: 'string' },
        policyUrl: { type: 'string' },
        includeFirstPartyAnalytics: { type: 'boolean', default: false },
        includeCoarseInterestPersonalization: { type: 'boolean', default: false },
        apply: { type: 'boolean', default: false },
      },
      required: [
        'workspaceDir',
        'controllerName',
        'controllerOrigin',
        'controllerContact',
        'policyVersion',
        'policyUrl',
      ],
    },
  },
  {
    name: 'cmp_privacy_scan',
    description:
      'Scan workspace files for unblocked third-party tracking scripts, Sec-GPC / GPC handling, and ePD 5(3) Disclosure Manifest validity.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceDir: { type: 'string' },
      },
      required: ['workspaceDir'],
    },
  },
  {
    name: 'cmp_enable_verify_and_access',
    description:
      'Configure opt-in multi-wallet Verify & Access (Concordium ID, EUDI Wallet, Google Wallet, Derived Passkey) without embedding private keys.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceDir: { type: 'string' },
        verifierBaseUrl: { type: 'string' },
        wallets: { type: 'array', items: { type: 'string' } },
        apply: { type: 'boolean', default: false },
      },
      required: ['workspaceDir', 'verifierBaseUrl', 'wallets'],
    },
  },
  {
    name: 'cmp_enable_agent_negotiation',
    description:
      'Enable opt-in IEEE 7012 / ePD 5(3) agentic consent negotiation and x401/x402 flags while preserving parked Concordium Website ID slot.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceDir: { type: 'string' },
        supportedIeee7012Terms: { type: 'array', items: { type: 'string' } },
        x401Enabled: { type: 'boolean', default: true },
        x402Enabled: { type: 'boolean', default: false },
        apply: { type: 'boolean', default: false },
      },
      required: ['workspaceDir'],
    },
  },
  {
    name: 'cmp_rollback',
    description: 'Remove generated Phase 4 AesirX CMP configuration and disclosure manifest files cleanly.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceDir: { type: 'string' },
      },
      required: ['workspaceDir'],
    },
  },
] as const;

export function createAesirxCmpMcpServer() {
  async function handleRequest(req: McpJsonRpcRequest): Promise<McpJsonRpcResponse> {
    const id = req.id ?? null;
    try {
      if (req.method === 'initialize') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: '@agent-os/aesirx-cmp-mcp', version: '4.2.0' },
          },
        };
      }

      if (req.method === 'tools/list') {
        return {
          jsonrpc: '2.0',
          id,
          result: { tools: CMP_MCP_TOOLS },
        };
      }

      if (req.method === 'tools/call') {
        const params = req.params ?? {};
        const name = String(params.name ?? '');
        const args = (params.arguments ?? {}) as Record<string, unknown>;
        let output: unknown;

        if (name === 'cmp_install') {
          output = await cmpInstall({
            workspaceDir: String(args.workspaceDir),
            framework: args.framework ? (String(args.framework) as DetectedFramework) : undefined,
            apply: Boolean(args.apply),
          });
        } else if (name === 'cmp_configure_consent') {
          output = await cmpConfigureConsent({
            workspaceDir: String(args.workspaceDir),
            controllerName: String(args.controllerName),
            controllerOrigin: String(args.controllerOrigin),
            controllerContact: String(args.controllerContact),
            policyVersion: String(args.policyVersion),
            policyUrl: String(args.policyUrl),
            includeFirstPartyAnalytics: Boolean(args.includeFirstPartyAnalytics),
            includeCoarseInterestPersonalization: Boolean(args.includeCoarseInterestPersonalization),
            apply: Boolean(args.apply),
          });
        } else if (name === 'cmp_privacy_scan') {
          output = await scanWorkspacePrivacy(String(args.workspaceDir));
        } else if (name === 'cmp_enable_verify_and_access') {
          output = await cmpEnableVerifyAndAccess({
            workspaceDir: String(args.workspaceDir),
            verifierBaseUrl: String(args.verifierBaseUrl),
            wallets: Array.isArray(args.wallets) ? args.wallets.map(String) : [],
            apply: Boolean(args.apply),
          });
        } else if (name === 'cmp_enable_agent_negotiation') {
          output = await cmpEnableAgentNegotiation({
            workspaceDir: String(args.workspaceDir),
            supportedIeee7012Terms: Array.isArray(args.supportedIeee7012Terms)
              ? (args.supportedIeee7012Terms.map(String) as Ieee7012AgreementId[])
              : undefined,
            x401Enabled: args.x401Enabled === undefined ? true : Boolean(args.x401Enabled),
            x402Enabled: Boolean(args.x402Enabled),
            apply: Boolean(args.apply),
          });
        } else if (name === 'cmp_rollback') {
          output = await cmpRollback({ workspaceDir: String(args.workspaceDir) });
        } else {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Unknown MCP tool: ${name}` },
          };
        }

        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
            structuredContent: output,
          },
        };
      }

      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${req.method}` },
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

  return { handleRequest };
}

function startStdioLoop() {
  const server = createAesirxCmpMcpServer();
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const req = JSON.parse(trimmed) as McpJsonRpcRequest;
      const res = await server.handleRequest(req);
      process.stdout.write(JSON.stringify(res) + '\n');
    } catch (err) {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: err instanceof Error ? err.message : 'Parse error' },
        }) + '\n'
      );
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startStdioLoop();
}
