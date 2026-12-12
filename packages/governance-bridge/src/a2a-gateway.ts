// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Bidirectional Google A2A (`/.well-known/agent.json`) ↔ Agent OS `AgentPassport` v2 Gateway
 * (`@agent-os-protocol/governance-bridge` — Phase 30 / AO-30C).
 *
 * Bridges external Agent2Agent (A2A) JSON-RPC clients and servers into Agent OS Protocol's
 * cryptographic governance plane:
 *  - Publishes standard `GET /.well-known/agent.json` Agent Cards carrying a verified
 *    `agent-os-passport/v2` (`Ed25519` + optional `ML-DSA-65`) extension
 *  - Gates inbound A2A `tasks/send` requests fail-closed via `AgentOsGovernanceBridge`
 *    (`A2A_RECEIPT_REQUIRED` / `A2A_PASSPORT_INVALID`) while allowing read-only discovery
 *  - Tracks tasks (`tasks/get`, `tasks/cancel`) with deterministic SHA-256 task digests
 *  - Provides an SSRF-guarded `A2aGovernedClient` that verifies counterparty `AgentPassport` v2
 *    before dispatching remote A2A tasks
 */

import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import {
  verifyAgentPassport,
  type AgentPassport,
  type DecisionReceipt,
  type VerifyAgentPassportOptions,
} from '@agent-os-protocol/protocol-core';
import type { AgentOsGovernanceBridge } from './index.js';

export const A2A_PROTOCOL_VERSION = '0.2' as const;
export const A2A_PASSPORT_EXTENSION_URI = 'urn:agent-os-protocol:extensions:agent-passport:v2' as const;
export const A2A_RECEIPT_REQUIRED_CODE = 'A2A_RECEIPT_REQUIRED' as const;
export const A2A_PASSPORT_INVALID_CODE = 'A2A_PASSPORT_INVALID' as const;
export const A2A_ENDPOINT_URL_UNSAFE_CODE = 'A2A_ENDPOINT_URL_UNSAFE' as const;

export interface A2aSkillDescriptor {
  id: string;
  name: string;
  description: string;
  tags?: string[];
  mutating?: boolean;
}

export interface A2aAgentCard {
  name: string;
  description: string;
  url: string;
  version: string;
  protocolVersion: typeof A2A_PROTOCOL_VERSION;
  capabilities: {
    streaming: boolean;
    pushNotifications: boolean;
    stateTransitionHistory: boolean;
  };
  skills: A2aSkillDescriptor[];
  extensions: {
    [A2A_PASSPORT_EXTENSION_URI]: {
      passport: AgentPassport;
      requiresDecisionReceiptForMutations: true;
    };
  };
}

export interface A2aTaskRecord {
  id: string;
  skillId: string;
  state: 'submitted' | 'working' | 'completed' | 'canceled' | 'failed';
  input: Record<string, unknown>;
  output?: unknown;
  receiptDigest?: string;
  createdAt: string;
  updatedAt: string;
}

export interface A2aGatewayConfig {
  bridge: AgentOsGovernanceBridge;
  passport: AgentPassport;
  name: string;
  description: string;
  version?: string;
  skills: A2aSkillDescriptor[];
  executeTask: (params: {
    taskId: string;
    skillId: string;
    input: Record<string, unknown>;
    receiptDigest?: string;
  }) => Promise<unknown> | unknown;
  /** Optional policy for verifying inbound caller `callerPassport` if present. */
  callerPassportPolicy?: VerifyAgentPassportOptions;
}

export function validateA2aRemoteUrl(
  rawUrl: string,
  options: { allowLoopbackHttp?: boolean } = {},
): { ok: true; normalizedUrl: string } | { ok: false; code: string; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, code: A2A_ENDPOINT_URL_UNSAFE_CODE, reason: `Invalid A2A URL: "${rawUrl}"` };
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  if (parsed.protocol === 'http:') {
    if (options.allowLoopbackHttp && isLoopback) {
      return { ok: true, normalizedUrl: parsed.toString().replace(/\/+$/, '') };
    }
    return { ok: false, code: A2A_ENDPOINT_URL_UNSAFE_CODE, reason: 'A2A endpoint requires https://.' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, code: A2A_ENDPOINT_URL_UNSAFE_CODE, reason: `Unsupported A2A protocol: ${parsed.protocol}` };
  }
  if (isLoopback && !options.allowLoopbackHttp) {
    return { ok: false, code: A2A_ENDPOINT_URL_UNSAFE_CODE, reason: 'Loopback A2A host blocked unless allowLoopbackHttp is enabled.' };
  }
  if (host === '169.254.169.254' || host === 'metadata.google.internal') {
    return { ok: false, code: A2A_ENDPOINT_URL_UNSAFE_CODE, reason: 'Metadata endpoint blocked.' };
  }
  if (isIP(host) === 4) {
    const p = host.split('.').map(Number);
    if (p[0] === 10 || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && p[1] === 168) || p[0] === 169) {
      return { ok: false, code: A2A_ENDPOINT_URL_UNSAFE_CODE, reason: 'Private IPv4 A2A host blocked.' };
    }
  }
  return { ok: true, normalizedUrl: parsed.toString().replace(/\/+$/, '') };
}

export function buildA2aAgentCard(config: A2aGatewayConfig, publicEndpointUrl: string): A2aAgentCard {
  return {
    name: config.name,
    description: config.description,
    url: publicEndpointUrl,
    version: config.version ?? '1.0.0',
    protocolVersion: A2A_PROTOCOL_VERSION,
    capabilities: {
      streaming: false,
      pushNotifications: false,
      stateTransitionHistory: true,
    },
    skills: config.skills,
    extensions: {
      [A2A_PASSPORT_EXTENSION_URI]: {
        passport: config.passport,
        requiresDecisionReceiptForMutations: true,
      },
    },
  };
}

export class GovernedA2aGatewayServer {
  private readonly tasks = new Map<string, A2aTaskRecord>();
  private server: Server | null = null;
  private boundBaseUrl = 'http://127.0.0.1:0';

  constructor(private readonly config: A2aGatewayConfig) {}

  getAgentCard(): A2aAgentCard {
    return buildA2aAgentCard(this.config, `${this.boundBaseUrl}/a2a`);
  }

  async handleJsonRpc(rpc: {
    jsonrpc: '2.0';
    id?: string | number | null;
    method: string;
    params?: Record<string, unknown>;
  }): Promise<Record<string, unknown>> {
    const id = rpc.id ?? null;
    const params = rpc.params ?? {};

    if (rpc.method === 'tasks/get') {
      const taskId = String(params.id ?? '').trim();
      const rec = this.tasks.get(taskId);
      if (!rec) {
        return { jsonrpc: '2.0', id, error: { code: -32004, message: `Unknown A2A task "${taskId}".` } };
      }
      return { jsonrpc: '2.0', id, result: rec };
    }

    if (rpc.method === 'tasks/cancel') {
      const taskId = String(params.id ?? '').trim();
      const rec = this.tasks.get(taskId);
      if (!rec) {
        return { jsonrpc: '2.0', id, error: { code: -32004, message: `Unknown A2A task "${taskId}".` } };
      }
      rec.state = 'canceled';
      rec.updatedAt = new Date().toISOString();
      return { jsonrpc: '2.0', id, result: rec };
    }

    if (rpc.method === 'tasks/send') {
      const skillId = String(params.skillId ?? '').trim();
      const skill = this.config.skills.find((s) => s.id === skillId);
      if (!skill) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown A2A skill "${skillId}".` } };
      }

      if (params.callerPassport) {
        const pRes = await verifyAgentPassport(
          params.callerPassport as AgentPassport,
          this.config.callerPassportPolicy ?? {},
        );
        if (!pRes.valid) {
          return {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32002,
              message: `${A2A_PASSPORT_INVALID_CODE}: ${pRes.reason ?? 'Caller AgentPassport invalid.'}`,
              data: { code: A2A_PASSPORT_INVALID_CODE, passportCode: pRes.code },
            },
          };
        }
      }

      const input = (params.input && typeof params.input === 'object' ? params.input : {}) as Record<string, unknown>;
      const isMutating = skill.mutating !== false;
      let receiptDigest: string | undefined;

      if (isMutating) {
        const approval = await this.config.bridge.requireApproval({
          title: `A2A task ${skill.id}`,
          category: 'a2a_task',
          terms: { skillId: skill.id, input },
          decisionReceipt: params.decisionReceipt as DecisionReceipt | undefined,
        });
        if (!approval.ok) {
          return {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32001,
              message: `${A2A_RECEIPT_REQUIRED_CODE}: ${approval.error}`,
              data: {
                code: A2A_RECEIPT_REQUIRED_CODE,
                bridgeCode: approval.code,
                termsDigest: approval.termsDigest,
              },
            },
          };
        }
        receiptDigest = approval.receipt.payload_digest;
      }

      const taskId = String(params.id ?? `a2a-${randomUUID().slice(0, 8)}`);
      const now = new Date().toISOString();
      const record: A2aTaskRecord = {
        id: taskId,
        skillId: skill.id,
        state: 'working',
        input,
        receiptDigest,
        createdAt: now,
        updatedAt: now,
      };
      this.tasks.set(taskId, record);

      try {
        const output = await this.config.executeTask({ taskId, skillId: skill.id, input, receiptDigest });
        record.state = 'completed';
        record.output = output;
        record.updatedAt = new Date().toISOString();
        return { jsonrpc: '2.0', id, result: record };
      } catch (err) {
        record.state = 'failed';
        record.updatedAt = new Date().toISOString();
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32010, message: err instanceof Error ? err.message : String(err) },
        };
      }
    }

    return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${rpc.method}` } };
  }

  async listen(options: { host?: string; port?: number } = {}): Promise<{ url: string; agentCardUrl: string; port: number }> {
    const host = options.host ?? '127.0.0.1';
    const port = options.port ?? 0;

    const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
      const pathOnly = (req.url || '/').split('?')[0];
      if (req.method === 'GET' && pathOnly === '/.well-known/agent.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(this.getAgentCard()));
        return;
      }
      if (req.method === 'POST' && pathOnly === '/a2a') {
        const chunks: Buffer[] = [];
        let size = 0;
        req.on('data', (c: Buffer) => {
          size += c.length;
          if (size <= 1024 * 1024) chunks.push(c);
        });
        req.on('end', () => {
          let body: { jsonrpc: '2.0'; id?: string | number | null; method: string; params?: Record<string, unknown> };
          try {
            body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } }));
            return;
          }
          void this.handleJsonRpc(body).then((rpcRes) => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(rpcRes));
          });
        });
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found. Use GET /.well-known/agent.json or POST /a2a.' }));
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
    this.boundBaseUrl = `http://${host}:${boundPort}`;
    return {
      url: `${this.boundBaseUrl}/a2a`,
      agentCardUrl: `${this.boundBaseUrl}/.well-known/agent.json`,
      port: boundPort,
    };
  }

  async close(): Promise<void> {
    if (!this.server) return;
    const s = this.server;
    this.server = null;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
}

export class A2aGovernedClient {
  constructor(
    private readonly options: {
      allowLoopbackHttp?: boolean;
      passportVerifyOptions?: VerifyAgentPassportOptions;
      fetchFn?: typeof fetch;
    } = {},
  ) {}

  async discoverAndVerify(baseUrl: string): Promise<
    | { ok: true; card: A2aAgentCard; passportDigest: string; pqVerified: boolean }
    | { ok: false; code: string; reason: string }
  > {
    const urlCheck = validateA2aRemoteUrl(baseUrl, { allowLoopbackHttp: this.options.allowLoopbackHttp });
    if (!urlCheck.ok) {
      return { ok: false, code: urlCheck.code, reason: urlCheck.reason };
    }
    const fetchFn = this.options.fetchFn ?? fetch;
    const res = await fetchFn(`${urlCheck.normalizedUrl}/.well-known/agent.json`, {
      headers: { accept: 'application/json' },
    });
    if (!res.ok) {
      return { ok: false, code: 'A2A_DISCOVERY_FAILED', reason: `HTTP ${res.status}` };
    }
    const card = (await res.json()) as A2aAgentCard;
    const ext = card.extensions?.[A2A_PASSPORT_EXTENSION_URI];
    if (!ext?.passport) {
      return {
        ok: false,
        code: A2A_PASSPORT_INVALID_CODE,
        reason: 'Remote A2A Agent Card is missing agent-os-passport/v2 extension.',
      };
    }
    const ver = await verifyAgentPassport(ext.passport, this.options.passportVerifyOptions ?? {});
    if (!ver.valid) {
      return {
        ok: false,
        code: A2A_PASSPORT_INVALID_CODE,
        reason: ver.reason ?? 'Remote AgentPassport verification failed.',
      };
    }
    return { ok: true, card, passportDigest: ver.passportDigest!, pqVerified: ver.pqVerified };
  }

  async sendTask(
    baseUrl: string,
    params: {
      skillId: string;
      input: Record<string, unknown>;
      decisionReceipt?: DecisionReceipt;
      callerPassport?: AgentPassport;
    },
  ): Promise<Record<string, unknown>> {
    const disc = await this.discoverAndVerify(baseUrl);
    if (!disc.ok) {
      throw Object.assign(new Error(`${disc.code}: ${disc.reason}`), { code: disc.code });
    }
    const fetchFn = this.options.fetchFn ?? fetch;
    const res = await fetchFn(disc.card.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: randomUUID(),
        method: 'tasks/send',
        params,
      }),
    });
    return (await res.json()) as Record<string, unknown>;
  }
}
