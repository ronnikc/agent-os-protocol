// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

export interface WorkbenchCapabilities {
  ok: boolean;
  surface: 'desktop' | 'local' | 'hosted';
  desktopMode: boolean;
  defaultSurface: 'legacy' | 'workbench';
  workbenchUiAvailable: boolean;
  legacyFallbackPath: string;
  workbenchPath?: string;
  localExecutionAllowed: boolean;
  ptyAllowed: boolean;
  cliConfigWriteAllowed: boolean;
  localTrainingAllowed?: boolean;
  localSigningAllowed?: boolean;
  strictScriptCsp?: boolean;
}

export interface AgentSummary {
  slug: string;
  name: string;
  role?: string;
  description?: string;
  source?: string;
  cohort?: string;
}

export interface TaskSummary {
  id: string;
  title: string;
  status: string;
  assignee?: string;
}

export interface LobbyStatusSummary {
  connected?: boolean;
  mode?: string;
  lobbyUrl?: string | null;
  roomCount?: number;
}

export function extractErrorMessage(err: unknown): string {
  if (err && typeof err === 'object') {
    const asRec = err as {
      response?: { data?: { error?: string; message?: string } };
      message?: string;
    };
    const apiErr = asRec.response?.data?.error ?? asRec.response?.data?.message;
    if (typeof apiErr === 'string' && apiErr.trim()) return apiErr.trim();
    if (typeof asRec.message === 'string' && asRec.message.trim()) return asRec.message.trim();
  }
  return String(err ?? 'Unknown error');
}

function unwrapArray<T>(payload: unknown): T[] {
  if (Array.isArray(payload)) return payload as T[];
  if (payload && typeof payload === 'object') {
    const rec = payload as Record<string, unknown>;
    if (Array.isArray(rec.data)) return rec.data as T[];
    if (Array.isArray(rec.agents)) return rec.agents as T[];
    if (Array.isArray(rec.tasks)) return rec.tasks as T[];
    if (Array.isArray(rec.items)) return rec.items as T[];
  }
  return [];
}

async function fetchJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, {
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
    signal,
  });
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const body = (await res.json()) as { error?: string; message?: string };
      if (body.error || body.message) detail = body.error || body.message || detail;
    } catch {
      // Keep HTTP status fallback
    }
    const err = new Error(detail) as Error & { response?: { data?: { error: string } } };
    err.response = { data: { error: detail } };
    throw err;
  }
  return (await res.json()) as T;
}

export async function loadWorkbenchSnapshot(signal?: AbortSignal): Promise<{
  capabilities: WorkbenchCapabilities;
  agents: AgentSummary[];
  tasks: TaskSummary[];
  lobby: LobbyStatusSummary | null;
}> {
  const capabilities = await fetchJson<WorkbenchCapabilities>('/api/workbench/capabilities', signal);

  const [agentsRes, tasksRes, lobbyRes] = await Promise.allSettled([
    fetchJson<unknown>('/api/agents?summary=1', signal),
    fetchJson<unknown>('/api/tasks', signal),
    fetchJson<LobbyStatusSummary>('/api/lobby/status', signal),
  ]);

  const rawAgents = agentsRes.status === 'fulfilled' ? unwrapArray<Record<string, unknown>>(agentsRes.value) : [];
  const agents: AgentSummary[] = rawAgents.map((a) => ({
    slug: String(a.slug ?? a.id ?? 'agent'),
    name: String(a.name ?? a.title ?? a.slug ?? 'Agent'),
    role: typeof a.role === 'string' ? a.role : undefined,
    description: typeof a.description === 'string' ? a.description : undefined,
    source: typeof a.source === 'string' ? a.source : undefined,
    cohort: typeof a.cohort === 'string' ? a.cohort : undefined,
  }));

  const rawTasks = tasksRes.status === 'fulfilled' ? unwrapArray<Record<string, unknown>>(tasksRes.value) : [];
  const tasks: TaskSummary[] = rawTasks.slice(0, 20).map((t) => ({
    id: String(t.id ?? t.taskId ?? 'task'),
    title: String(t.title ?? t.summary ?? t.id ?? 'Untitled task'),
    status: String(t.status ?? 'pending'),
    assignee: typeof t.assignee === 'string' ? t.assignee : undefined,
  }));

  const lobby = lobbyRes.status === 'fulfilled' ? lobbyRes.value : null;

  return { capabilities, agents, tasks, lobby };
}
