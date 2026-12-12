// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Bidirectional AG-UI Protocol & Governed Generative UI Adapter
 * (`@agent-os-protocol/governance-bridge` — Phase 31 / AO-31B).
 *
 * Implements the standard AG-UI SSE event stream (`RUN_STARTED`, `TEXT_MESSAGE_*`,
 * `TOOL_CALL_*`, `STATE_SNAPSHOT`, `CUSTOM`, `RUN_FINISHED`, `RUN_ERROR`) so any
 * CopilotKit / LangGraph / Mastra / PydanticAI / CrewAI / ADK / Strands / LlamaIndex
 * agent plugs directly into Agent OS Protocol's fail-closed cryptographic governance:
 *  - Mutating AG-UI tool calls without a verified `DecisionReceipt` fail closed with
 *    `AGUI_RECEIPT_REQUIRED` and emit an interactive `ag_ui_approval_card` containing
 *    the exact canonical `termsDigest` for 1-click non-custodial signing.
 *  - All Generative UI payloads (`ag_ui_approval_card`, `ag_ui_diff_table`,
 *    `ag_ui_metric_strip`, `ag_ui_form`) are strictly validated against XSS/script
 *    injection (`GENUI_UNSAFE_PAYLOAD_REJECTED`).
 */

import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import type { DecisionReceipt } from '@agent-os-protocol/protocol-core';
import type { AgentOsGovernanceBridge } from './index.js';

export const AGUI_PROTOCOL_VERSION = '0.1' as const;
export const AGUI_RECEIPT_REQUIRED_CODE = 'AGUI_RECEIPT_REQUIRED' as const;
export const GENUI_UNSAFE_PAYLOAD_REJECTED_CODE = 'GENUI_UNSAFE_PAYLOAD_REJECTED' as const;
export const AGUI_ENDPOINT_URL_UNSAFE_CODE = 'AGUI_ENDPOINT_URL_UNSAFE' as const;

export type AgUiEventType =
  | 'RUN_STARTED'
  | 'TEXT_MESSAGE_START'
  | 'TEXT_MESSAGE_CONTENT'
  | 'TEXT_MESSAGE_END'
  | 'TOOL_CALL_START'
  | 'TOOL_CALL_ARGS'
  | 'TOOL_CALL_END'
  | 'STATE_SNAPSHOT'
  | 'STATE_DELTA'
  | 'CUSTOM'
  | 'RUN_FINISHED'
  | 'RUN_ERROR';

export interface AgUiEvent {
  type: AgUiEventType;
  timestamp: number;
  threadId?: string;
  runId?: string;
  messageId?: string;
  role?: 'assistant' | 'user' | 'system';
  delta?: string;
  toolCallId?: string;
  toolCallName?: string;
  snapshot?: Record<string, unknown>;
  name?: string;
  value?: unknown;
  code?: string;
  message?: string;
}

export type GovernedGenUiComponentKind =
  | 'ag_ui_approval_card'
  | 'ag_ui_diff_table'
  | 'ag_ui_metric_strip'
  | 'ag_ui_form';

export interface GovernedGenUiPayload {
  component: GovernedGenUiComponentKind;
  title: string;
  props: Record<string, unknown>;
}

const UNSAFE_GENUI_RE = /(?:<script\b|<iframe\b|javascript:|on(?:click|load|error|mouseover)\s*=)/i;

export function validateGovernedGenUiPayload(
  payload: GovernedGenUiPayload,
): { ok: true } | { ok: false; code: typeof GENUI_UNSAFE_PAYLOAD_REJECTED_CODE; reason: string } {
  const allowed: GovernedGenUiComponentKind[] = [
    'ag_ui_approval_card',
    'ag_ui_diff_table',
    'ag_ui_metric_strip',
    'ag_ui_form',
  ];
  if (!allowed.includes(payload.component)) {
    return {
      ok: false,
      code: GENUI_UNSAFE_PAYLOAD_REJECTED_CODE,
      reason: `Unknown Generative UI component "${String(payload.component)}".`,
    };
  }
  const serialized = JSON.stringify(payload);
  if (UNSAFE_GENUI_RE.test(serialized)) {
    return {
      ok: false,
      code: GENUI_UNSAFE_PAYLOAD_REJECTED_CODE,
      reason: 'Generative UI payload rejected: inline script, iframe, or event-handler markup is forbidden.',
    };
  }
  return { ok: true };
}

export function formatAgUiSseEvent(event: AgUiEvent): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

export function parseAgUiSseStream(rawSse: string): AgUiEvent[] {
  const events: AgUiEvent[] = [];
  for (const chunk of rawSse.split(/\r?\n\r?\n/)) {
    const line = chunk
      .split(/\r?\n/)
      .find((l) => l.startsWith('data:'));
    if (!line) continue;
    const jsonStr = line.slice(5).trim();
    if (!jsonStr) continue;
    events.push(JSON.parse(jsonStr) as AgUiEvent);
  }
  return events;
}

export interface AgUiToolSpec {
  name: string;
  description: string;
  mutating?: boolean;
  execute: (args: Record<string, unknown>, meta: { receiptDigest?: string }) => Promise<unknown> | unknown;
}

export interface AgUiRunRequest {
  threadId?: string;
  runId?: string;
  prompt: string;
  toolCall?: {
    name: string;
    args: Record<string, unknown>;
  };
  decisionReceipt?: DecisionReceipt;
  genUiCard?: GovernedGenUiPayload;
}

export interface GovernedAgUiServerConfig {
  bridge: AgentOsGovernanceBridge;
  agentName: string;
  tools: AgUiToolSpec[];
  onMessage?: (prompt: string) => Promise<string> | string;
}

export function validateAgUiRemoteUrl(
  rawUrl: string,
  options: { allowLoopbackHttp?: boolean } = {},
): { ok: true; normalizedUrl: string } | { ok: false; code: string; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, code: AGUI_ENDPOINT_URL_UNSAFE_CODE, reason: `Invalid AG-UI URL: "${rawUrl}"` };
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  if (parsed.protocol === 'http:') {
    if (options.allowLoopbackHttp && isLoopback) {
      return { ok: true, normalizedUrl: parsed.toString().replace(/\/+$/, '') };
    }
    return { ok: false, code: AGUI_ENDPOINT_URL_UNSAFE_CODE, reason: 'AG-UI endpoint requires https://.' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, code: AGUI_ENDPOINT_URL_UNSAFE_CODE, reason: `Unsupported AG-UI protocol: ${parsed.protocol}` };
  }
  if (host === '169.254.169.254' || host === 'metadata.google.internal') {
    return { ok: false, code: AGUI_ENDPOINT_URL_UNSAFE_CODE, reason: 'Metadata endpoint blocked.' };
  }
  if (isIP(host) === 4) {
    const p = host.split('.').map(Number);
    if (p[0] === 10 || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && p[1] === 168) || p[0] === 169) {
      return { ok: false, code: AGUI_ENDPOINT_URL_UNSAFE_CODE, reason: 'Private IPv4 AG-UI host blocked.' };
    }
  }
  return { ok: true, normalizedUrl: parsed.toString().replace(/\/+$/, '') };
}

export class GovernedAgUiServer {
  private server: Server | null = null;

  constructor(private readonly config: GovernedAgUiServerConfig) {}

  async executeRun(req: AgUiRunRequest): Promise<AgUiEvent[]> {
    const threadId = req.threadId || `thread-${randomUUID().slice(0, 8)}`;
    const runId = req.runId || `run-${randomUUID().slice(0, 8)}`;
    const events: AgUiEvent[] = [];
    const push = (ev: Omit<AgUiEvent, 'timestamp'>) => events.push({ ...ev, timestamp: Date.now() });

    push({ type: 'RUN_STARTED', threadId, runId });
    push({
      type: 'STATE_SNAPSHOT',
      threadId,
      runId,
      snapshot: {
        agentName: this.config.agentName,
        protocolVersion: AGUI_PROTOCOL_VERSION,
        governanceMode: 'fail-closed-decision-receipt',
      },
    });

    if (req.genUiCard) {
      const check = validateGovernedGenUiPayload(req.genUiCard);
      if (!check.ok) {
        push({ type: 'RUN_ERROR', threadId, runId, code: check.code, message: check.reason });
        return events;
      }
      push({ type: 'CUSTOM', threadId, runId, name: 'governed_gen_ui', value: req.genUiCard });
    }

    if (req.toolCall) {
      const tool = this.config.tools.find((t) => t.name === req.toolCall!.name);
      if (!tool) {
        push({
          type: 'RUN_ERROR',
          threadId,
          runId,
          code: 'AGUI_UNKNOWN_TOOL',
          message: `Unknown AG-UI tool "${req.toolCall.name}".`,
        });
        return events;
      }

      const toolCallId = `tc-${randomUUID().slice(0, 8)}`;
      push({ type: 'TOOL_CALL_START', threadId, runId, toolCallId, toolCallName: tool.name });
      push({ type: 'TOOL_CALL_ARGS', threadId, runId, toolCallId, delta: JSON.stringify(req.toolCall.args) });

      let receiptDigest: string | undefined;
      if (tool.mutating !== false) {
        const approval = await this.config.bridge.requireApproval({
          title: `AG-UI tool ${tool.name}`,
          category: 'ag_ui_tool',
          terms: { tool: tool.name, args: req.toolCall.args },
          decisionReceipt: req.decisionReceipt,
        });
        if (!approval.ok) {
          const approvalCard: GovernedGenUiPayload = {
            component: 'ag_ui_approval_card',
            title: `Approval Required: ${tool.name}`,
            props: {
              code: AGUI_RECEIPT_REQUIRED_CODE,
              bridgeCode: approval.code,
              toolName: tool.name,
              termsDigest: approval.termsDigest,
              args: req.toolCall.args,
            },
          };
          push({ type: 'CUSTOM', threadId, runId, name: 'governed_gen_ui', value: approvalCard });
          push({
            type: 'RUN_ERROR',
            threadId,
            runId,
            code: AGUI_RECEIPT_REQUIRED_CODE,
            message: approval.error,
          });
          return events;
        }
        receiptDigest = approval.receipt.payload_digest;
      }

      const result = await tool.execute(req.toolCall.args, { receiptDigest });
      push({ type: 'TOOL_CALL_END', threadId, runId, toolCallId, value: result });
    }

    const msgId = `msg-${randomUUID().slice(0, 8)}`;
    const replyText = this.config.onMessage
      ? await this.config.onMessage(req.prompt)
      : `[${this.config.agentName}] Completed governed AG-UI run for: ${req.prompt}`;
    push({ type: 'TEXT_MESSAGE_START', threadId, runId, messageId: msgId, role: 'assistant' });
    push({ type: 'TEXT_MESSAGE_CONTENT', threadId, runId, messageId: msgId, delta: replyText });
    push({ type: 'TEXT_MESSAGE_END', threadId, runId, messageId: msgId });
    push({ type: 'RUN_FINISHED', threadId, runId });
    return events;
  }

  async listen(options: { host?: string; port?: number } = {}): Promise<{ url: string; port: number }> {
    const host = options.host ?? '127.0.0.1';
    const port = options.port ?? 0;

    const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
      const pathOnly = (req.url || '/').split('?')[0];
      if (req.method === 'GET' && pathOnly === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, protocol: 'ag-ui', version: AGUI_PROTOCOL_VERSION, agentName: this.config.agentName }));
        return;
      }
      if (req.method === 'POST' && pathOnly === '/ag-ui') {
        const chunks: Buffer[] = [];
        let size = 0;
        req.on('data', (c: Buffer) => {
          size += c.length;
          if (size <= 1024 * 1024) chunks.push(c);
        });
        req.on('end', () => {
          let body: AgUiRunRequest;
          try {
            body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as AgUiRunRequest;
          } catch {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'Invalid AG-UI JSON body' }));
            return;
          }
          void this.executeRun(body).then((events) => {
            res.writeHead(200, {
              'content-type': 'text/event-stream; charset=utf-8',
              'cache-control': 'no-cache',
            });
            for (const ev of events) {
              res.write(formatAgUiSseEvent(ev));
            }
            res.end();
          });
        });
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Use POST /ag-ui or GET /health' }));
    });

    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(port, host, () => {
        srv.off('error', reject);
        resolve();
      });
    });

    this.server = srv;
    const boundPort = (srv.address() as { port: number }).port;
    return { url: `http://${host}:${boundPort}/ag-ui`, port: boundPort };
  }

  async close(): Promise<void> {
    if (!this.server) return;
    const s = this.server;
    this.server = null;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
}

export class AgUiGovernedClient {
  constructor(
    private readonly options: { allowLoopbackHttp?: boolean; fetchFn?: typeof fetch } = {},
  ) {}

  async run(endpointUrl: string, request: AgUiRunRequest): Promise<AgUiEvent[]> {
    const check = validateAgUiRemoteUrl(endpointUrl, { allowLoopbackHttp: this.options.allowLoopbackHttp });
    if (!check.ok) {
      throw Object.assign(new Error(`${check.code}: ${check.reason}`), { code: check.code });
    }
    const fetchFn = this.options.fetchFn ?? fetch;
    const res = await fetchFn(check.normalizedUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify(request),
    });
    if (!res.ok) {
      throw new Error(`AG-UI endpoint returned HTTP ${res.status}`);
    }
    return parseAgUiSseStream(await res.text());
  }
}
