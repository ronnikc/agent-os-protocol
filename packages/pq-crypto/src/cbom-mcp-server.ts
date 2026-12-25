// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Offline, Read-Only MCP Server (JSON-RPC 2.0) for Cryptographic Asset Discovery & CycloneDX 1.6 CBOM.
 *
 * Exposes read-only tools confined to a pinned `workspaceRoot` (fail-closed path-traversal guard):
 *   - `cbom_scan_workspace`: Generates CycloneDX 1.6 CBOM, findings with file/line, and skipped-file coverage.
 *   - `cbom_summarize_quantum_risk`: Returns concise HNDL risk breakdown, quantum readiness score & SARIF summary.
 */

import { realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { renderCbomSarif, scanWorkspaceForCbom } from './cbom-scanner.js';

export interface CbomMcpJsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface CbomMcpJsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

export const CBOM_MCP_TOOLS = [
  {
    name: 'cbom_scan_workspace',
    description:
      'Run an offline, read-only Cryptographic Asset Discovery scan (CycloneDX 1.6 CBOM) inside the workspace root. Never returns raw private keys or secrets.',
    inputSchema: {
      type: 'object',
      properties: {
        subpath: {
          type: 'string',
          description: 'Optional relative directory inside workspace root to scan (defaults to workspace root).',
        },
        include_sarif: {
          type: 'boolean',
          description: 'If true, include SARIF 2.1.0 results for quantum-vulnerable findings.',
        },
      },
    },
  },
  {
    name: 'cbom_summarize_quantum_risk',
    description:
      'Return quantum readiness score, HNDL risk counts, top vulnerable algorithms, and coverage accounting for the workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        subpath: {
          type: 'string',
          description: 'Optional relative directory inside workspace root to scan.',
        },
      },
    },
  },
] as const;

export class CbomMcpServer {
  private readonly canonicalRoot: string;

  constructor(workspaceRoot: string) {
    this.canonicalRoot = realpathSync(resolve(workspaceRoot));
  }

  private resolveSafeTarget(subpath?: unknown): string {
    if (subpath === undefined || subpath === null || subpath === '') {
      return this.canonicalRoot;
    }
    if (typeof subpath !== 'string') {
      throw new Error('CBOM_INVALID_SUBPATH: subpath must be a string');
    }
    const candidate = resolve(this.canonicalRoot, subpath);
    const canonicalTarget = realpathSync(candidate);
    if (canonicalTarget !== this.canonicalRoot && !canonicalTarget.startsWith(`${this.canonicalRoot}${sep}`)) {
      throw new Error('CBOM_PATH_TRAVERSAL_BLOCKED: subpath escapes workspace root');
    }
    return canonicalTarget;
  }

  handleRequest(req: CbomMcpJsonRpcRequest): CbomMcpJsonRpcResponse {
    const id = req.id ?? null;
    if (req.method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'agent-os-cbom-mcp', version: '6.7.0' },
        },
      };
    }

    if (req.method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: { tools: CBOM_MCP_TOOLS },
      };
    }

    if (req.method === 'tools/call') {
      const params = req.params ?? {};
      const toolName = String(params.name ?? '');
      const args = (params.arguments && typeof params.arguments === 'object'
        ? params.arguments
        : {}) as Record<string, unknown>;

      try {
        const targetDir = this.resolveSafeTarget(args.subpath);
        const allowlistPath = args.allowlist_path ? this.resolveSafeTarget(args.allowlist_path) : undefined;
        const scan = scanWorkspaceForCbom({
          rootDir: targetDir,
          ...(allowlistPath ? { allowlistPath } : {}),
          ...(args.include_public_key_pems === true ? { includePublicKeyPems: true } : {}),
        });

        if (toolName === 'cbom_scan_workspace') {
          const payload = {
            cbomSha256: scan.cbomSha256,
            summary: scan.summary,
            cbom: scan.cbom,
            suppressedFindings: scan.suppressedFindings,
            skippedFiles: scan.skippedFiles,
            ...(args.include_sarif ? { sarif: renderCbomSarif(scan) } : {}),
          };
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
            },
          };
        }

        if (toolName === 'cbom_summarize_quantum_risk') {
          const payload = {
            cbomSha256: scan.cbomSha256,
            summary: scan.summary,
            vulnerableFindings: scan.findings.filter((f) => f.quantumRisk !== 'quantum-safe'),
            pqcFindings: scan.findings.filter((f) => f.quantumRisk === 'quantum-safe'),
          };
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
            },
          };
        }

        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Unknown CBOM MCP tool: ${toolName}` },
        };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32000, message: (err as Error).message },
        };
      }
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Unsupported method: ${req.method}` },
    };
  }

  serveStdio(): void {
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const parsed = JSON.parse(trimmed) as CbomMcpJsonRpcRequest;
        if (parsed.method === 'notifications/initialized') return;
        const res = this.handleRequest(parsed);
        process.stdout.write(`${JSON.stringify(res)}\n`);
      } catch (err) {
        process.stdout.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: `Parse error: ${(err as Error).message}` },
          })}\n`,
        );
      }
    });
  }
}
