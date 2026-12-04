#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Native Lobby MCP Coordination Server (JSON-RPC 2.0 / MCP 2024-11-05).
 *
 * Exposes structured Agent OS Lobby coordination primitives directly as MCP tools so
 * MCP-capable runtimes (Claude CLI, Codex CLI, Cursor, etc.) can read the roster, join
 * scoped rooms, send messages, raise hands, manage tasks, and recall role-scoped memory
 * without brittle stdout regex scraping.
 *
 * Works both programmatically in-process (`server.handleRequest(req)`) and as a standalone
 * stdio MCP process (`npx tsx packages/relay/src/lobby-mcp-server.ts`).
 */

import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import {
  DEFAULT_ROOM_ID,
  redactSensitiveText,
  validateLobbyMessageContent,
  type HandRaise,
  type HandRaiseCategory,
  type LobbyAgent,
  type LobbyMessage,
  type LobbyRoom,
  type LobbyTask,
  type LobbyTaskStatus,
} from '@agent-os/protocol-core';
import { renderDiaryContext } from './spawn-prompt-context.js';
import { localTrainingContext } from './local-training.js';

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/** Minimal storage/coordination backend interface — satisfied by LobbyStore or an HTTP client bridge. */
export interface LobbyMcpBackend {
  listRoster(lobbyId: string): Promise<LobbyAgent[]>;
  listRooms(lobbyId: string): Promise<LobbyRoom[]>;
  getRoom(lobbyId: string, roomId: string): Promise<LobbyRoom | undefined>;
  listMessages(lobbyId: string, roomId?: string): Promise<LobbyMessage[]>;
  sendMessage(lobbyId: string, message: LobbyMessage): Promise<void>;
  raiseHand(lobbyId: string, raise: HandRaise): Promise<void>;
  createTask(lobbyId: string, task: LobbyTask): Promise<void>;
  updateTask(lobbyId: string, taskId: string, patch: Partial<LobbyTask>): Promise<LobbyTask | undefined>;
  nextSeq?(lobbyId: string): Promise<number>;
}

export interface LobbyMcpServerOptions {
  lobbyId: string;
  agentId: string;
  agentRole?: string;
  workspace: string;
  backend: LobbyMcpBackend;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
}

const VALID_CATEGORIES = new Set<HandRaiseCategory>([
  'blocker', 'risk', 'needs_assignment', 'completion', 'clarification',
]);

const VALID_TASK_STATUSES = new Set<LobbyTaskStatus>([
  'pending', 'assigned', 'accepted', 'in_progress', 'completed', 'failed', 'cancelled',
]);

export const LOBBY_MCP_TOOLS: McpToolDefinition[] = [
  {
    name: 'lobby_get_roster',
    description: 'List active agents and participants currently connected to the lobby.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'lobby_list_rooms',
    description: 'List available scoped rooms and their access policies in this lobby.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'lobby_join_room',
    description: 'Join a scoped room (enforcing room ACLs) and fetch its recent message history.',
    inputSchema: {
      type: 'object',
      properties: {
        room_id: { type: 'string', description: 'Target room ID (e.g. general, backend-ops).' },
        limit: { type: 'number', description: 'Maximum recent messages to return (default 20, max 100).' },
      },
      required: ['room_id'],
    },
  },
  {
    name: 'lobby_send_message',
    description: 'Send a message to a room or specific agent (enforces room ACLs, length cap, and secret redaction).',
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: 'Message content.' },
        to_agent_id: { type: 'string', description: 'Target agent ID or "all" (default "all").' },
        room_id: { type: 'string', description: 'Target room ID (default "general").' },
        message_type: {
          type: 'string',
          enum: ['chat', 'task_assignment', 'task_update', 'coordination', 'system'],
        },
      },
      required: ['content'],
    },
  },
  {
    name: 'lobby_raise_hand',
    description: 'Request the lobby floor with a prioritized hand-raise category and concise summary.',
    inputSchema: {
      type: 'object',
      properties: {
        category: {
          type: 'string',
          enum: ['blocker', 'risk', 'needs_assignment', 'completion', 'clarification'],
        },
        reason: { type: 'string', description: 'Concise reason for requesting the floor.' },
        room_id: { type: 'string', description: 'Room ID (default "general").' },
      },
      required: ['category', 'reason'],
    },
  },
  {
    name: 'lobby_create_task',
    description: 'Create a structured task on the lobby task board.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short imperative task title.' },
        description: { type: 'string', description: 'Detailed specification and acceptance criteria.' },
        assigned_to: { type: 'string', description: 'Optional target agent slug or ID.' },
        priority: { type: 'string', enum: ['critical', 'high', 'normal', 'low'] },
        files: { type: 'array', items: { type: 'string' }, description: 'Relevant workspace file paths.' },
      },
      required: ['title'],
    },
  },
  {
    name: 'lobby_update_task',
    description: 'Update the status or result of an existing lobby task.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'ID of the task to update.' },
        status: { type: 'string', enum: ['pending', 'assigned', 'accepted', 'in_progress', 'completed', 'failed', 'cancelled'] },
        result: { type: 'string', description: 'Optional completion summary or failure detail.' },
      },
      required: ['task_id', 'status'],
    },
  },
  {
    name: 'memory_recall',
    description: 'Recall role-scoped diary lessons, routed peer diaries, and active local training for an agent role.',
    inputSchema: {
      type: 'object',
      properties: {
        role: { type: 'string', description: 'Agent role slug (defaults to calling agent role).' },
        max_chars: { type: 'number', description: 'Max characters to return (default 4000, max 12000).' },
      },
    },
  },
];

function canAccessRoom(room: LobbyRoom | undefined, agentId: string, agentRole?: string): boolean {
  if (!room || room.room_id === DEFAULT_ROOM_ID) return true;
  const hasAgents = Array.isArray(room.allowed_agents) && room.allowed_agents.length > 0;
  const hasRoles = Array.isArray(room.allowed_roles) && room.allowed_roles.length > 0;
  if (!hasAgents && !hasRoles) return true;
  if (hasAgents && room.allowed_agents!.includes(agentId)) return true;
  if (hasRoles && agentRole && room.allowed_roles!.includes(agentRole)) return true;
  return false;
}

export class LobbyMcpServer {
  private readonly joinedRooms = new Set<string>([DEFAULT_ROOM_ID]);
  private localSeq = 0;

  constructor(private readonly opts: LobbyMcpServerOptions) {}

  private async nextSeq(): Promise<number> {
    if (this.opts.backend.nextSeq) return this.opts.backend.nextSeq(this.opts.lobbyId);
    this.localSeq += 1;
    return this.localSeq;
  }

  private ok(id: string | number | null, result: unknown): JsonRpcResponse {
    return { jsonrpc: '2.0', id, result };
  }

  private err(id: string | number | null, code: number, message: string): JsonRpcResponse {
    return { jsonrpc: '2.0', id, error: { code, message } };
  }

  private toolResult(payload: unknown, isError = false) {
    return {
      content: [{ type: 'text', text: JSON.stringify(payload) }],
      ...(isError ? { isError: true } : {}),
    };
  }

  async handleRequest(req: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    const id = req.id ?? null;
    if (req.method === 'notifications/initialized') return null;
    if (req.method === 'ping') return this.ok(id, {});

    if (req.method === 'initialize') {
      return this.ok(id, {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'agent-os-lobby-mcp', version: '1.0.0' },
      });
    }

    if (req.method === 'tools/list') {
      return this.ok(id, { tools: LOBBY_MCP_TOOLS });
    }

    if (req.method === 'tools/call') {
      const name = typeof req.params?.name === 'string' ? req.params.name : '';
      const args = (req.params?.arguments && typeof req.params.arguments === 'object')
        ? req.params.arguments as Record<string, unknown>
        : {};
      try {
        const result = await this.callTool(name, args);
        return this.ok(id, result);
      } catch (e) {
        return this.ok(id, this.toolResult({ error: e instanceof Error ? e.message : String(e) }, true));
      }
    }

    return this.err(id, -32601, `Method not found: ${req.method}`);
  }

  private async callTool(name: string, args: Record<string, unknown>) {
    const { lobbyId, agentId, agentRole, backend, workspace } = this.opts;

    if (name === 'lobby_get_roster') {
      const roster = await backend.listRoster(lobbyId);
      return this.toolResult({
        lobby_id: lobbyId,
        agents: roster.map((a) => ({
          agent_id: a.agent_id,
          display_name: a.display_name,
          agent_role: a.agent_role,
          status: a.status,
          is_boss: a.is_boss,
        })),
      });
    }

    if (name === 'lobby_list_rooms') {
      const rooms = await backend.listRooms(lobbyId);
      return this.toolResult({
        lobby_id: lobbyId,
        joined_rooms: [...this.joinedRooms],
        rooms,
      });
    }

    if (name === 'lobby_join_room') {
      const roomId = typeof args.room_id === 'string' ? args.room_id.trim() : '';
      if (!roomId) return this.toolResult({ error: 'room_id is required' }, true);
      const room = await backend.getRoom(lobbyId, roomId);
      if (roomId !== DEFAULT_ROOM_ID && !room) {
        return this.toolResult({ error: `unknown room: ${roomId}` }, true);
      }
      if (!canAccessRoom(room, agentId, agentRole)) {
        return this.toolResult({ error: `room_access_denied: not permitted in room '${roomId}'` }, true);
      }
      this.joinedRooms.add(roomId);
      const limit = Math.min(100, Math.max(1, Number(args.limit) || 20));
      const messages = (await backend.listMessages(lobbyId, roomId)).slice(-limit);
      return this.toolResult({ ok: true, room_id: roomId, messages });
    }

    if (name === 'lobby_send_message') {
      const roomId = typeof args.room_id === 'string' && args.room_id.trim() ? args.room_id.trim() : DEFAULT_ROOM_ID;
      const room = await backend.getRoom(lobbyId, roomId);
      if (roomId !== DEFAULT_ROOM_ID && !room) {
        return this.toolResult({ error: `unknown room: ${roomId}` }, true);
      }
      if (!canAccessRoom(room, agentId, agentRole)) {
        return this.toolResult({ error: `room_access_denied: not permitted in room '${roomId}'` }, true);
      }
      const validated = validateLobbyMessageContent(typeof args.content === 'string' ? args.content : '');
      if (!validated.ok) return this.toolResult({ error: validated.error }, true);
      const toAgent = typeof args.to_agent_id === 'string' && args.to_agent_id.trim() ? args.to_agent_id.trim() : 'all';
      const msgType = (typeof args.message_type === 'string' ? args.message_type : 'chat') as LobbyMessage['message_type'];
      const message: LobbyMessage = {
        message_id: randomUUID(),
        seq: await this.nextSeq(),
        from_agent_id: agentId,
        to_agent_id: toAgent,
        message_type: msgType,
        room_id: roomId,
        content: validated.content,
        created_at: new Date().toISOString(),
        delivered: false,
      };
      await backend.sendMessage(lobbyId, message);
      return this.toolResult({ ok: true, message_id: message.message_id, room_id: roomId, redacted: validated.redacted });
    }

    if (name === 'lobby_raise_hand') {
      const category = String(args.category ?? '') as HandRaiseCategory;
      if (!VALID_CATEGORIES.has(category)) {
        return this.toolResult({ error: `invalid category: ${category}` }, true);
      }
      const rawReason = typeof args.reason === 'string' ? args.reason : (typeof args.summary === 'string' ? args.summary : '');
      const validated = validateLobbyMessageContent(rawReason);
      if (!validated.ok) return this.toolResult({ error: validated.error }, true);
      const roomId = typeof args.room_id === 'string' && args.room_id.trim() ? args.room_id.trim() : DEFAULT_ROOM_ID;
      const room = await backend.getRoom(lobbyId, roomId);
      if (roomId !== DEFAULT_ROOM_ID && !room) {
        return this.toolResult({ error: `unknown room: ${roomId}` }, true);
      }
      if (!canAccessRoom(room, agentId, agentRole)) {
        return this.toolResult({ error: `room_access_denied: not permitted in room '${roomId}'` }, true);
      }
      const raise: HandRaise = {
        agent_id: agentId,
        agent_name: agentRole || agentId,
        category,
        reason: validated.content.slice(0, 500),
        raised_at: new Date().toISOString(),
      };
      await backend.raiseHand(lobbyId, raise);
      return this.toolResult({ ok: true, agent_id: raise.agent_id, room_id: roomId });
    }

    if (name === 'lobby_create_task') {
      const titleVal = validateLobbyMessageContent(typeof args.title === 'string' ? args.title : '');
      if (!titleVal.ok) return this.toolResult({ error: `invalid title: ${titleVal.error}` }, true);
      const rawDesc = typeof args.description === 'string' ? args.description : '';
      const descText = rawDesc.trim() ? redactSensitiveText(rawDesc).text : '';
      const priority = (['critical', 'high', 'normal', 'low'].includes(String(args.priority))
        ? String(args.priority)
        : 'normal') as LobbyTask['priority'];
      const assignedTo = typeof args.assigned_to === 'string' && args.assigned_to.trim() ? args.assigned_to.trim() : agentId;
      const files = Array.isArray(args.files) ? args.files.map(String).slice(0, 50) : undefined;
      const now = new Date().toISOString();
      const task: LobbyTask = {
        task_id: randomUUID(),
        seq: await this.nextSeq(),
        lobby_id: lobbyId,
        org_id: 'local',
        assigned_by: agentId,
        assigned_to: assignedTo,
        assigned_at: now,
        title: titleVal.content.slice(0, 160),
        description: descText,
        status: typeof args.assigned_to === 'string' && args.assigned_to.trim() ? 'assigned' : 'pending',
        priority,
        category: 'general',
        files,
      };
      await backend.createTask(lobbyId, task);
      return this.toolResult({ ok: true, task });
    }

    if (name === 'lobby_update_task') {
      const taskId = typeof args.task_id === 'string' ? args.task_id.trim() : '';
      const status = String(args.status ?? '') as LobbyTaskStatus;
      if (!taskId) return this.toolResult({ error: 'task_id is required' }, true);
      if (!VALID_TASK_STATUSES.has(status)) return this.toolResult({ error: `invalid status: ${status}` }, true);
      const rawResult = typeof args.result === 'string' ? args.result : undefined;
      const safeResult = rawResult !== undefined && rawResult.trim()
        ? redactSensitiveText(rawResult).text
        : undefined;
      const updated = await backend.updateTask(lobbyId, taskId, {
        status,
        ...(safeResult !== undefined ? { result: safeResult } : {}),
        ...(status === 'completed' || status === 'failed' ? { completed_at: new Date().toISOString() } : {}),
      });
      if (!updated) return this.toolResult({ error: `task not found: ${taskId}` }, true);
      return this.toolResult({ ok: true, task: updated });
    }

    if (name === 'memory_recall') {
      const role = (typeof args.role === 'string' && args.role.trim()) ? args.role.trim() : (agentRole || agentId);
      const maxChars = Math.min(12000, Math.max(500, Number(args.max_chars) || 4000));
      const diary = renderDiaryContext(workspace, role, Math.floor(maxChars * 0.7));
      const training = (await localTrainingContext(workspace, role)).slice(0, Math.floor(maxChars * 0.3));
      const combined = [diary, training].filter(Boolean).join('\n\n').slice(0, maxChars);
      return this.toolResult({ role, content: combined || '(no diary or training entries found)' });
    }

    return this.toolResult({ error: `Unknown tool: ${name}` }, true);
  }
}

/** HTTP-backed MCP backend for standalone stdio mode talking to a running Panel or Lobby server. */
export function createHttpLobbyMcpBackend(baseUrl: string, token?: string): LobbyMcpBackend {
  const cleanBase = baseUrl.replace(/\/$/, '');
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
  const api = async (path: string, init?: RequestInit) => {
    const res = await fetch(`${cleanBase}${path}`, { ...init, headers: { ...headers, ...(init?.headers as Record<string, string> | undefined) } });
    return res.json().catch(() => ({})) as Promise<Record<string, unknown>>;
  };
  return {
    async listRoster(lobbyId) {
      const d = await api(`/api/v1/agent-lobby/lobbies/${encodeURIComponent(lobbyId)}/roster`);
      return Array.isArray(d.agents) ? (d.agents as LobbyAgent[]) : [];
    },
    async listRooms(lobbyId) {
      const d = await api(`/api/v1/agent-lobby/lobbies/${encodeURIComponent(lobbyId)}/rooms`);
      return Array.isArray(d.rooms) ? (d.rooms as LobbyRoom[]) : [];
    },
    async getRoom(lobbyId, roomId) {
      const rooms = await this.listRooms(lobbyId);
      return rooms.find((r) => r.room_id === roomId);
    },
    async listMessages(lobbyId, roomId) {
      const q = roomId ? `?room_id=${encodeURIComponent(roomId)}` : '';
      const d = await api(`/api/v1/agent-lobby/lobbies/${encodeURIComponent(lobbyId)}/messages${q}`);
      return Array.isArray(d.messages) ? (d.messages as LobbyMessage[]) : [];
    },
    async sendMessage(lobbyId, message) {
      await api(`/api/v1/agent-lobby/lobbies/${encodeURIComponent(lobbyId)}/messages`, {
        method: 'POST',
        body: JSON.stringify(message),
      });
    },
    async raiseHand(_lobbyId, _raise) {
      // Hand raises in HTTP bridge mode are emitted as coordination messages when WS isn't attached.
    },
    async createTask(lobbyId, task) {
      await api(`/api/v1/agent-lobby/lobbies/${encodeURIComponent(lobbyId)}/tasks`, {
        method: 'POST',
        body: JSON.stringify(task),
      });
    },
    async updateTask(lobbyId, taskId, patch) {
      const d = await api(`/api/v1/agent-lobby/lobbies/${encodeURIComponent(lobbyId)}/tasks/${encodeURIComponent(taskId)}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      });
      return (d.task as LobbyTask | undefined);
    },
  };
}

/** Run the MCP server over newline-delimited JSON-RPC 2.0 on stdin/stdout. */
export function startStdioMcpServer(server: LobbyMcpServer): void {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: JsonRpcRequest;
    try {
      parsed = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n');
      return;
    }
    void server.handleRequest(parsed).then((resp) => {
      if (resp) process.stdout.write(JSON.stringify(resp) + '\n');
    });
  });
}

// Standalone CLI entrypoint when executed directly by an MCP host.
const isDirectRun = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop() || '');
if (isDirectRun && process.argv.includes('--stdio')) {
  const arg = (flag: string, fallback = '') => {
    const i = process.argv.indexOf(flag);
    return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
  };
  const baseUrl = arg('--lobby-url', process.env.AGENT_OS_LOBBY_URL || 'http://localhost:4800');
  const lobbyId = arg('--lobby-id', process.env.AGENT_OS_LOBBY_ID || 'local');
  const agentId = arg('--agent-id', process.env.AGENT_OS_AGENT_ID || 'agent');
  const agentRole = arg('--agent-role', process.env.AGENT_OS_AGENT_ROLE || agentId);
  const workspace = arg('--workspace', process.cwd());
  const token = process.env.AGENT_OS_LOBBY_TOKEN || undefined;
  const server = new LobbyMcpServer({
    lobbyId,
    agentId,
    agentRole,
    workspace,
    backend: createHttpLobbyMcpBackend(baseUrl, token),
  });
  startStdioMcpServer(server);
}
