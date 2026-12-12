// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Native Agent Client Protocol (ACP) JSON-RPC 2.0 Server
 * (`@agent-os/relay` â€” Phase 21 Sprint 21.2.0 / AO-21C).
 *
 * Exposes Agent OS Protocol's governed multi-agent runtime directly to ACP-compatible
 * editors (Zed, JetBrains, Neovim, VS Code, Cursor, Antigravity) over line-delimited
 * JSON-RPC 2.0 stdio, routing every mutating tool call through `ExecutionGovernancePipeline`
 * with canonical Open Protocol v1.0 `terms_digest` permission prompts.
 */

import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import * as readline from 'node:readline';
import {
  ExecutionGovernancePipeline,
  ExecutionTraceDebugger,
  type DecisionReceipt,
  type PipelinePolicyRuleSet,
} from '@agent-os-protocol/protocol-core';

export const ACP_PROTOCOL_VERSION = '2025-03-01' as const;
export const ACP_APPROVAL_REQUIRED_ERROR = -32001 as const;

export interface AcpJsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface AcpJsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: Record<string, unknown>;
  };
}

export interface AcpJsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params: Record<string, unknown>;
}

export interface AcpSessionState {
  sessionId: string;
  cwd: string;
  agentId: string;
  budgetUsd: number;
  cancelled: boolean;
  promptCount: number;
  createdAt: string;
}

export interface AcpToolRequest {
  action: string;
  resource: string;
  mutating?: boolean;
  terms?: Record<string, unknown>;
}

export interface AcpServerOptions {
  organizationId?: string;
  lobbyId?: string;
  defaultAgentId?: string;
  policyRuleSet?: PipelinePolicyRuleSet;
  toolHandlers?: Record<string, (req: AcpToolRequest, session: AcpSessionState) => Promise<unknown> | unknown>;
  onNotification?: (note: AcpJsonRpcNotification) => void;
  traceDebugger?: ExecutionTraceDebugger;
}

export class AcpGovernanceServer {
  private readonly organizationId: string;
  private readonly lobbyId: string;
  private readonly defaultAgentId: string;
  private readonly pipeline: ExecutionGovernancePipeline;
  private readonly toolHandlers: Record<
    string,
    (req: AcpToolRequest, session: AcpSessionState) => Promise<unknown> | unknown
  >;
  private readonly onNotification?: (note: AcpJsonRpcNotification) => void;
  private readonly traceDebugger: ExecutionTraceDebugger;
  private readonly sessions = new Map<string, AcpSessionState>();
  private initialized = false;

  constructor(options: AcpServerOptions = {}) {
    this.organizationId = options.organizationId ?? 'org-local-acp';
    this.lobbyId = options.lobbyId ?? 'lobby-local-acp';
    this.defaultAgentId = options.defaultAgentId ?? 'acp-boss-agent';
    this.toolHandlers = options.toolHandlers ?? {
      'workspace.read': (req) => ({ ok: true, read: req.resource }),
      'workspace.write': (req) => ({ ok: true, written: req.resource }),
    };
    this.onNotification = options.onNotification;
    this.traceDebugger = options.traceDebugger ?? new ExecutionTraceDebugger();
    this.pipeline = new ExecutionGovernancePipeline({
      organizationId: this.organizationId,
      lobbyId: this.lobbyId,
      agentId: this.defaultAgentId,
      policyRuleSet: options.policyRuleSet ?? {
        version: 1,
        name: 'acp-default-policy',
        defaultEffect: 'deny',
        rules: [
          {
            id: 'allow-workspace-tools',
            effect: 'allow',
            actions: ['workspace.read', 'workspace.write', 'acp.prompt'],
            resourcePrefixes: ['workspace:', 'file://'],
          },
        ],
      },
    });
  }

  getTraceDebugger(): ExecutionTraceDebugger {
    return this.traceDebugger;
  }

  private emit(method: string, params: Record<string, unknown>): void {
    this.onNotification?.({ jsonrpc: '2.0', method, params });
  }

  async handleRequest(req: AcpJsonRpcRequest): Promise<AcpJsonRpcResponse> {
    const id = req.id ?? null;
    const params = req.params ?? {};

    switch (req.method) {
      case 'initialize': {
        this.initialized = true;
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: ACP_PROTOCOL_VERSION,
            agentInfo: {
              name: 'agent-os-protocol',
              version: ((createRequire(import.meta.url)('../package.json') as { version?: string }).version) || '3.6.0',
            },
            capabilities: {
              promptCapabilities: { streaming: true, cancellation: true },
              governance: {
                openProtocolVersion: '1.0.0',
                decisionReceipts: true,
                failClosedMutations: true,
              },
            },
          },
        };
      }

      case 'session/new': {
        if (!this.initialized) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32002, message: 'ACP_NOT_INITIALIZED: call initialize before session/new.' },
          };
        }
        const sessionId = `acp_${randomUUID().slice(0, 12)}`;
        const session: AcpSessionState = {
          sessionId,
          cwd: typeof params.cwd === 'string' && params.cwd.trim() ? params.cwd.trim() : process.cwd(),
          agentId: typeof params.agentId === 'string' && params.agentId.trim() ? params.agentId.trim() : this.defaultAgentId,
          budgetUsd: typeof params.budgetUsd === 'number' && params.budgetUsd > 0 ? params.budgetUsd : 5.0,
          cancelled: false,
          promptCount: 0,
          createdAt: new Date().toISOString(),
        };
        this.sessions.set(sessionId, session);
        return { jsonrpc: '2.0', id, result: { sessionId, agentId: session.agentId, cwd: session.cwd } };
      }

      case 'session/cancel': {
        const sessionId = String(params.sessionId ?? '');
        const session = this.sessions.get(sessionId);
        if (!session) {
          return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown ACP session: ${sessionId}` } };
        }
        session.cancelled = true;
        this.emit('session/update', { sessionId, updateType: 'session_cancelled' });
        return { jsonrpc: '2.0', id, result: { sessionId, cancelled: true } };
      }

      case 'session/status': {
        const sessionId = String(params.sessionId ?? '');
        const session = this.sessions.get(sessionId);
        if (!session) {
          return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown ACP session: ${sessionId}` } };
        }
        const trace = this.traceDebugger.getSession(sessionId);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            ...session,
            traceFrames: trace?.frames.length ?? 0,
          },
        };
      }

      case 'session/prompt': {
        const sessionId = String(params.sessionId ?? '');
        const session = this.sessions.get(sessionId);
        if (!session) {
          return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown ACP session: ${sessionId}` } };
        }
        if (session.cancelled) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32003, message: 'ACP_SESSION_CANCELLED' },
          };
        }

        const promptText = String(params.prompt ?? '').trim();
        const toolReq = params.toolCall as AcpToolRequest | undefined;
        const decisionReceipt = params.decisionReceipt as DecisionReceipt | undefined;
        session.promptCount += 1;

        this.emit('session/update', {
          sessionId,
          updateType: 'agent_thought',
          summary: `Evaluating ACP prompt #${session.promptCount}`,
        });

        const action = toolReq?.action ?? 'acp.prompt';
        const resource = toolReq?.resource ?? `workspace:${session.cwd}`;
        const mutating = Boolean(toolReq?.mutating);
        const handler = toolReq
          ? this.toolHandlers[toolReq.action]
          : async () => ({ reply: `Governed ACP response for: ${promptText || '(empty prompt)'}` });

        if (!handler) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Unknown ACP tool action: ${action}` },
          };
        }

        const execRes = await this.pipeline.execute({
          callerKind: 'custom',
          action,
          resource,
          terms: {
            sessionId,
            action,
            resource,
            mutating,
            ...(toolReq?.terms ?? {}),
          },
          requireApproval: mutating,
          decisionReceipt,
          execute: () => handler(toolReq ?? { action, resource }, session),
        });

        if (!execRes.ok) {
          this.traceDebugger.recordFrame({
            sessionId,
            organizationId: this.organizationId,
            lobbyId: this.lobbyId,
            agentId: session.agentId,
            stage: execRes.stage,
            callerKind: 'custom',
            executionTier: 'llm-decision',
            action,
            resource,
            status: 'denied',
            outputSummary: `${execRes.code}: ${execRes.error}`,
          });

          if (execRes.code === 'APPROVAL_REQUIRED') {
            this.emit('session/request_permission', {
              sessionId,
              action,
              resource,
              termsDigest: execRes.termsDigest,
              deepLink: `agent-os://open-approval?terms_digest=${execRes.termsDigest}`,
            });
          }

          return {
            jsonrpc: '2.0',
            id,
            error: {
              code: ACP_APPROVAL_REQUIRED_ERROR,
              message: execRes.error,
              data: {
                code: execRes.code,
                termsDigest: execRes.termsDigest,
                deepLink: `agent-os://open-approval?terms_digest=${execRes.termsDigest}`,
              },
            },
          };
        }

        this.traceDebugger.recordFrame({
          sessionId,
          organizationId: this.organizationId,
          lobbyId: this.lobbyId,
          agentId: session.agentId,
          stage: 'confined_execution',
          callerKind: 'custom',
          executionTier: 'llm-decision',
          action,
          resource,
          status: 'allowed',
          receiptDigest: decisionReceipt?.payload_digest,
          outputSummary: JSON.stringify(execRes.result).slice(0, 300),
        });

        this.emit('session/update', {
          sessionId,
          updateType: 'tool_result',
          action,
          resource,
          ok: true,
        });

        return {
          jsonrpc: '2.0',
          id,
          result: {
            stopReason: 'end_turn',
            sessionId,
            termsDigest: execRes.termsDigest,
            output: execRes.result,
          },
        };
      }

      default:
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${req.method}` },
        };
    }
  }

  /** Attaches this server to line-delimited JSON-RPC 2.0 stdin/stdout. */
  serveStdio(input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): void {
    const rl = readline.createInterface({ input, crlfDelay: Infinity });
    rl.on('line', async (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const parsed = JSON.parse(trimmed) as AcpJsonRpcRequest;
        const resp = await this.handleRequest(parsed);
        output.write(`${JSON.stringify(resp)}\n`);
      } catch (err) {
        const errResp: AcpJsonRpcResponse = {
          jsonrpc: '2.0',
          id: null,
          error: {
            code: -32700,
            message: err instanceof Error ? err.message : 'Parse error',
          },
        };
        output.write(`${JSON.stringify(errResp)}\n`);
      }
    });
  }
}
