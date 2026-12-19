// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Live Agent Feast topology (Sprint 37.4.0 / AO-37D) — no seed data.
 *
 * - This machine: live hardware probe (`detectHardwareProfileLive`, `@agent-os/providers`).
 * - Local runtimes: live loopback probes with a timeout (Ollama, LM Studio and Unsloth via
 *   `discoverLocalModels`, plus a llama.cpp server probe). Only reachable runtimes yield agents.
 * - Registered machines: Workstation Bridge nodes from the connected Swarm lobby
 *   (`WorkstationBridgeClient.listWorkstations`) when `AGENT_OS_LOBBY_URL`, `AGENT_OS_LOBBY_ID`
 *   and `AGENT_OS_LOBBY_SESSION_TOKEN` are set; Local Mode lists this machine only.
 * - Frontier providers: listed ONLY when their BYOK key env var is set (the key itself is never
 *   returned); `online` comes from a real authenticated `GET /models` probe (cached), and a
 *   non-loopback base URL must be https before a key is sent.
 */

import { WorkstationBridgeClient } from '@agent-os-protocol/lobby-client';
import { FEAST_FRONTIER_PROVIDER_IDS, type FeastFrontierProviderId, type FeastMachineNode } from '@agent-os/lobby-server';
import {
  detectHardwareProfileLive,
  discoverLocalModels,
  isSafeLocalBaseUrl,
  loadProviderConfigsFromEnv,
  type LocalModelDiscoveryResult,
} from '@agent-os/providers';

export const FEAST_DEFAULT_LOCAL_ROLES = ['backend', 'frontend', 'test', 'implementation', 'documentation'] as const;
export const FEAST_DEFAULT_FRONTIER_ROLES = ['planning', 'security', 'code-review', 'architecture', 'research'] as const;

export interface FeastTopologyMachine {
  machineId: string;
  label: string;
  kind: 'this-machine' | 'workstation-bridge';
  platform: string;
  online: boolean;
  hardware?: { hardwareClass: string; gpuVendor: string; gpuModel: string; totalRamMb: number; budgetSource: string };
  localModels: string[];
  lastSeenAt: string;
}

export interface FeastLocalRuntimeStatus {
  runtime: 'ollama' | 'lmstudio' | 'unsloth' | 'llamacpp';
  providerId: string;
  reachable: boolean;
  baseUrl: string;
  models: string[];
}

export interface FeastFrontierProviderStatus {
  providerId: FeastFrontierProviderId;
  keyConfigured: true;
  online: boolean;
  status: 'online' | 'auth_failed' | 'unreachable' | 'insecure_base_url' | 'error';
  model: string;
}

export interface FeastTopologySnapshot {
  machines: FeastTopologyMachine[];
  localAgents: FeastMachineNode[];
  frontierAgents: FeastMachineNode[];
  localRuntimes: FeastLocalRuntimeStatus[];
  frontierProviders: FeastFrontierProviderStatus[];
  lobby: { mode: 'local-only' | 'swarm'; connected: boolean; nodeCount: number; error?: string };
  probedAt: string;
}

export interface FeastTopologyProbeDeps {
  env?: NodeJS.ProcessEnv;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  probeHardware?: typeof detectHardwareProfileLive;
  discoverLocal?: (opts: { timeoutMs: number; fetchFn?: typeof fetch }) => Promise<LocalModelDiscoveryResult>;
  localRoles?: readonly string[];
  frontierRoles?: readonly string[];
  /** Owner-selected frontier models (routing policy) shown as the agent model. */
  frontierModels?: Record<string, string>;
}

const PROVIDER_LABELS: Record<FeastFrontierProviderId, string> = {
  'anthropic-compatible': 'Anthropic Claude',
  'openai-compatible': 'OpenAI',
  'gemini-compatible': 'Google Gemini',
  'xai-compatible': 'xAI Grok',
};

const DEFAULT_BASE: Record<FeastFrontierProviderId, string> = {
  'anthropic-compatible': 'https://api.anthropic.com/v1',
  'openai-compatible': 'https://api.openai.com/v1',
  'gemini-compatible': 'https://generativelanguage.googleapis.com/v1beta',
  'xai-compatible': 'https://api.x.ai/v1',
};

/** Non-loopback base URLs must be https before any key is sent; metadata hosts are refused. */
export function isKeySafeBaseUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (isSafeLocalBaseUrl(raw).ok) return true; // loopback (http or https)
  const host = u.hostname.toLowerCase();
  if (host.startsWith('169.254.') || host === 'metadata.google.internal' || host.startsWith('100.100.')) return false;
  return u.protocol === 'https:';
}

export function frontierBaseUrl(providerId: FeastFrontierProviderId, env: NodeJS.ProcessEnv): string {
  const cfg = loadProviderConfigsFromEnv(env)[providerId];
  return (cfg?.baseUrl || DEFAULT_BASE[providerId]).replace(/\/+$/, '');
}

export function frontierKeyEnv(providerId: FeastFrontierProviderId, env: NodeJS.ProcessEnv): string | undefined {
  return loadProviderConfigsFromEnv(env)[providerId]?.apiKeyEnv || undefined;
}

async function fetchWithTimeout(fetchFn: typeof fetch, url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  return fetchFn(url, { ...init, signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
}

async function probeFrontier(
  providerId: FeastFrontierProviderId,
  key: string,
  env: NodeJS.ProcessEnv,
  fetchFn: typeof fetch,
  timeoutMs: number,
): Promise<FeastFrontierProviderStatus['status']> {
  const base = frontierBaseUrl(providerId, env);
  if (!isKeySafeBaseUrl(base)) return 'insecure_base_url';
  const headers = frontierAuthHeaders(providerId, key);
  try {
    const modelsUrl =
      providerId === 'anthropic-compatible' ? `${base.replace(/\/v1$/, '')}/v1/models` : `${base}/models`;
    const res = await fetchWithTimeout(fetchFn, modelsUrl, { method: 'GET', headers }, timeoutMs);
    await res.body?.cancel().catch(() => undefined);
    if (res.ok) return 'online';
    if (res.status === 401 || res.status === 403) return 'auth_failed';
    return 'error';
  } catch {
    return 'unreachable';
  }
}

function frontierAuthHeaders(providerId: FeastFrontierProviderId, key: string): Record<string, string> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (providerId === 'anthropic-compatible') {
    headers['x-api-key'] = key;
    headers['anthropic-version'] = '2023-06-01';
  } else if (providerId === 'gemini-compatible') {
    headers['x-goog-api-key'] = key;
  } else {
    headers.authorization = `Bearer ${key}`;
  }
  return headers;
}

export interface FrontierModelListing {
  providerId: FeastFrontierProviderId;
  status: 'ok' | 'no_key' | 'insecure_base_url' | 'auth_failed' | 'unreachable' | 'error';
  models: string[];
}

/**
 * Authenticated model listing of a KEYED frontier provider (`GET /models`; https or loopback only;
 * `redirect: 'error'`). Never throws; never returns the key.
 */
export async function listFrontierModels(
  providerId: FeastFrontierProviderId,
  deps: { env?: NodeJS.ProcessEnv; fetchFn?: typeof fetch; timeoutMs?: number } = {},
): Promise<FrontierModelListing> {
  const env = deps.env ?? process.env;
  const fetchFn = deps.fetchFn ?? globalThis.fetch;
  const timeoutMs = Math.max(100, Math.min(10_000, deps.timeoutMs ?? 3_000));
  const keyEnv = frontierKeyEnv(providerId, env);
  const key = keyEnv ? env[keyEnv]?.trim() : undefined;
  if (!key) return { providerId, status: 'no_key', models: [] };
  const base = frontierBaseUrl(providerId, env);
  if (!isKeySafeBaseUrl(base)) return { providerId, status: 'insecure_base_url', models: [] };
  const modelsUrl = providerId === 'anthropic-compatible' ? `${base.replace(/\/v1$/, '')}/v1/models` : `${base}/models`;
  try {
    const res = await fetchWithTimeout(fetchFn, modelsUrl, { method: 'GET', headers: frontierAuthHeaders(providerId, key) }, timeoutMs);
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel().catch(() => undefined);
      return { providerId, status: 'auth_failed', models: [] };
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return { providerId, status: 'error', models: [] };
    }
    const json = (await res.json()) as { data?: Array<{ id?: unknown }>; models?: Array<{ name?: unknown; id?: unknown }> };
    const ids = [
      ...(Array.isArray(json?.data) ? json.data.map((m) => m?.id) : []),
      ...(Array.isArray(json?.models) ? json.models.map((m) => (typeof m?.name === 'string' ? m.name.replace(/^models\//, '') : m?.id)) : []),
    ].filter((m): m is string => typeof m === 'string' && m.length > 0 && m.length <= 128);
    return { providerId, status: 'ok', models: [...new Set(ids)].slice(0, 1000) };
  } catch {
    return { providerId, status: 'unreachable', models: [] };
  }
}

async function probeLlamaCpp(env: NodeJS.ProcessEnv, fetchFn: typeof fetch, timeoutMs: number): Promise<FeastLocalRuntimeStatus> {
  const base = (env.LLAMACPP_BASE_URL || 'http://127.0.0.1:8080/v1').replace(/\/+$/, '');
  const status: FeastLocalRuntimeStatus = { runtime: 'llamacpp', providerId: 'llamacpp-local', reachable: false, baseUrl: base, models: [] };
  if (!isSafeLocalBaseUrl(base).ok) return status;
  try {
    const res = await fetchWithTimeout(fetchFn, `${base}/models`, { method: 'GET', headers: { Accept: 'application/json' } }, timeoutMs);
    if (!res.ok) return status;
    const json = (await res.json()) as { data?: Array<{ id?: unknown }> };
    status.reachable = true;
    status.models = Array.isArray(json?.data) ? json.data.map((m) => String(m?.id ?? '')).filter(Boolean).slice(0, 20) : [];
  } catch {
    /* not running */
  }
  return status;
}

function hostPlatform(): string {
  return process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : process.platform;
}

/** Probes the live topology for one workspace. Never throws; never returns keys. */
export async function probeFeastTopology(workspaceDir: string, deps: FeastTopologyProbeDeps = {}): Promise<FeastTopologySnapshot> {
  const env = deps.env ?? process.env;
  const fetchFn = deps.fetchFn ?? globalThis.fetch;
  const timeoutMs = Math.max(100, Math.min(10_000, deps.timeoutMs ?? 1500));
  const localRoles = [...(deps.localRoles ?? FEAST_DEFAULT_LOCAL_ROLES)];
  const frontierRoles = [...(deps.frontierRoles ?? FEAST_DEFAULT_FRONTIER_ROLES)];
  const now = new Date().toISOString();
  const thisMachineId = 'this-machine';

  const [hw, discovery, llamacpp] = await Promise.all([
    (deps.probeHardware ?? detectHardwareProfileLive)().catch(() => null),
    (deps.discoverLocal ?? ((o) => discoverLocalModels(o)))({ timeoutMs, fetchFn }).catch(() => null),
    probeLlamaCpp(env, fetchFn, timeoutMs),
  ]);

  const localRuntimes: FeastLocalRuntimeStatus[] = [];
  if (discovery) {
    localRuntimes.push(
      { runtime: 'ollama', providerId: 'ollama-local', reachable: discovery.ollama.reachable, baseUrl: discovery.ollama.baseUrl, models: discovery.ollama.models.slice(0, 20) },
      { runtime: 'lmstudio', providerId: 'lmstudio-local', reachable: discovery.lmstudio.reachable, baseUrl: discovery.lmstudio.baseUrl, models: discovery.lmstudio.models.slice(0, 20) },
      { runtime: 'unsloth', providerId: 'unsloth-local', reachable: discovery.unsloth.reachable, baseUrl: discovery.unsloth.baseUrl, models: discovery.unsloth.models.slice(0, 20) },
    );
  }
  localRuntimes.push(llamacpp);

  const localAgents: FeastMachineNode[] = [];
  for (const rt of localRuntimes) {
    if (!rt.reachable) continue;
    for (const model of rt.models.slice(0, 10)) {
      localAgents.push({
        machineId: `${thisMachineId}:${rt.runtime}:${model}`,
        label: `${rt.runtime} · ${model}`,
        kind: 'local',
        providerId: rt.providerId,
        model,
        roles: localRoles,
        online: true,
        workspaceIds: [workspaceDir],
        source: 'this-machine',
        hostMachineId: thisMachineId,
      });
    }
  }

  const machines: FeastTopologyMachine[] = [
    {
      machineId: thisMachineId,
      label: 'This machine',
      kind: 'this-machine',
      platform: hostPlatform(),
      online: true,
      ...(hw
        ? {
            hardware: {
              hardwareClass: hw.hardwareClass,
              gpuVendor: hw.gpuVendor,
              gpuModel: hw.gpuModel,
              totalRamMb: hw.totalRamMb,
              budgetSource: hw.budgetSource,
            },
          }
        : {}),
      localModels: localAgents.map((a) => a.model),
      lastSeenAt: now,
    },
  ];

  // Workstation Bridge (Swarm Mode only).
  const lobbyUrl = (env.AGENT_OS_LOBBY_URL ?? '').trim();
  const lobbyId = (env.AGENT_OS_LOBBY_ID ?? '').trim();
  const token = (env.AGENT_OS_LOBBY_SESSION_TOKEN ?? '').trim();
  const lobby: FeastTopologySnapshot['lobby'] = { mode: lobbyUrl ? 'swarm' : 'local-only', connected: false, nodeCount: 0 };
  if (lobbyUrl && lobbyId && token) {
    const httpUrl = lobbyUrl.replace(/^ws(s)?:\/\//i, (_m, s) => (s ? 'https://' : 'http://'));
    if (!isKeySafeBaseUrl(httpUrl)) {
      lobby.error = 'Lobby URL must be https (or loopback) before the session token is sent.';
    } else {
      try {
        const client = new WorkstationBridgeClient({
          baseUrl: httpUrl,
          lobbyId,
          bearerToken: token,
          fetchFn: (input, init) => fetchFn(input, { ...init, signal: AbortSignal.timeout(timeoutMs), redirect: 'error' }),
        });
        const res = await client.listWorkstations();
        const nodes = Array.isArray((res.data as { nodes?: unknown[] })?.nodes) ? ((res.data as { nodes: unknown[] }).nodes as Array<Record<string, unknown>>) : null;
        if (res.status !== 200 || !nodes) {
          lobby.error = `Lobby bridge listing failed (HTTP ${res.status}).`;
        } else {
          lobby.connected = true;
          lobby.nodeCount = nodes.length;
          for (const n of nodes.slice(0, 50)) {
            const nodeId = typeof n.node_id === 'string' ? n.node_id : '';
            if (!nodeId) continue;
            const models = Array.isArray(n.local_models) ? n.local_models.filter((m): m is string => typeof m === 'string').slice(0, 10) : [];
            const lastHb = typeof n.last_heartbeat_at === 'string' ? n.last_heartbeat_at : now;
            const fresh = Date.now() - Date.parse(lastHb) < 5 * 60_000;
            const online = n.online === true && fresh;
            machines.push({
              machineId: `bridge:${nodeId}`,
              label: typeof n.display_name === 'string' ? n.display_name.slice(0, 120) : nodeId,
              kind: 'workstation-bridge',
              platform: typeof n.platform === 'string' ? n.platform : 'unknown',
              online,
              localModels: models,
              lastSeenAt: lastHb,
            });
            for (const model of models) {
              localAgents.push({
                machineId: `bridge:${nodeId}:${model}`,
                label: `${typeof n.display_name === 'string' ? n.display_name.slice(0, 60) : nodeId} · ${model}`,
                kind: 'local',
                providerId: 'workstation-bridge',
                model,
                roles: localRoles,
                online,
                workspaceIds: [workspaceDir],
                source: 'workstation-bridge',
                hostMachineId: `bridge:${nodeId}`,
              });
            }
          }
        }
      } catch (err) {
        lobby.error = `Lobby unreachable: ${err instanceof Error ? err.message.slice(0, 120) : 'error'}`;
      }
    }
  } else if (lobbyUrl) {
    lobby.error = 'Swarm lobby configured but AGENT_OS_LOBBY_ID / AGENT_OS_LOBBY_SESSION_TOKEN are not set; bridge nodes cannot be listed.';
  }

  // Frontier providers: only with a configured key; online from a real probe.
  const cfgs = loadProviderConfigsFromEnv(env);
  const frontierProviders: FeastFrontierProviderStatus[] = [];
  await Promise.all(
    FEAST_FRONTIER_PROVIDER_IDS.map(async (providerId) => {
      const keyEnv = frontierKeyEnv(providerId, env);
      const key = keyEnv ? env[keyEnv] : undefined;
      if (!key || !key.trim()) return;
      const status = await probeFrontier(providerId, key, env, fetchFn, timeoutMs);
      const model = deps.frontierModels?.[providerId] ?? cfgs[providerId]?.model ?? '';
      frontierProviders.push({ providerId, keyConfigured: true, online: status === 'online', status, model });
    }),
  );
  frontierProviders.sort((a, b) => FEAST_FRONTIER_PROVIDER_IDS.indexOf(a.providerId) - FEAST_FRONTIER_PROVIDER_IDS.indexOf(b.providerId));
  const frontierAgents: FeastMachineNode[] = frontierProviders.map((p) => ({
    machineId: `frontier:${p.providerId}`,
    label: `${PROVIDER_LABELS[p.providerId]} (Teacher)`,
    kind: 'frontier',
    providerId: p.providerId,
    model: p.model,
    roles: frontierRoles,
    online: p.online,
    workspaceIds: [workspaceDir],
    source: 'frontier-provider',
  }));

  return { machines, localAgents, frontierAgents, localRuntimes, frontierProviders, lobby, probedAt: now };
}
