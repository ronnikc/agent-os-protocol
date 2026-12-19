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
  worktreeReviewAllowed?: boolean;
  exactTreePublishAllowed?: boolean;
  ptyAllowed: boolean;
  cliConfigWriteAllowed: boolean;
  localTrainingAllowed?: boolean;
  localSigningAllowed?: boolean;
  strictScriptCsp?: boolean;
  /** False until AGENT_OS_WORKBENCH_TRUSTED_SIGNERS (or AGENT_OS_APPROVER_PUBKEY_PEM) is set. */
  trustedSignerConfigured?: boolean;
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

export interface WorkbenchThreadSummary {
  threadId: string;
  title: string;
  projectDir: string;
  provider: string;
  model: string;
  permissionMode: 'supervised' | 'auto-accept-edits' | 'policy-auto' | 'full-access';
  branch: string;
  worktreePath: string;
  status: string;
  updatedAt: string;
}

export interface WorktreeHunkReview {
  hunkId: string;
  filePath: string;
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  additions: number;
  deletions: number;
  displayPatch: string;
  truncated: boolean;
  redacted: boolean;
}

export interface WorktreeFileReview {
  path: string;
  status: string;
  staged: boolean;
  hunks: WorktreeHunkReview[];
}

export interface WorktreeUntrackedReview {
  path: string;
  bytes: number;
  displayPreview: string;
  truncated: boolean;
  redacted: boolean;
}

export interface WorktreeReviewSnapshot {
  ok: true;
  threadId: string;
  worktreePath: string;
  branch: string;
  headSha: string;
  baseRef: string;
  baseSha: string;
  remoteUrl: string | null;
  /** Configured git remote names; the only accepted publish destinations. */
  remotes?: string[];
  files: WorktreeFileReview[];
  untrackedFiles: WorktreeUntrackedReview[];
  stagedPaths: string[];
  inspectedAt: string;
}

export interface SelectionPlanResponse {
  ok: true;
  action: 'stage-for-pr';
  planId: string;
  threadId: string;
  branch: string;
  expectedHead: string;
  hunkIds: string[];
  untrackedPaths: string[];
  treeOid: string;
  filesAffected: string[];
  createdAt: string;
}

export interface PrPreviewResponse {
  ok: true;
  planId: string;
  treeOid: string;
  publishTerms: Record<string, unknown>;
  termsDigest: string;
  trustedSignerConfigured?: boolean;
}

export interface PublishOperationRecord {
  operationId: string;
  threadId: string;
  planId: string;
  treeOid: string;
  termsDigest: string;
  publishBranch: string;
  destination: string;
  baseBranch: string;
  commitMessage: string;
  prTitle: string;
  stage: 'pending' | 'committed' | 'pushed' | 'completed';
  commitSha: string | null;
  prUrl: string | null;
  prNumber: number | null;
  receiptDigest: string;
  reconciliationStatus: string;
  /** `manual_required` means the branch is pushed but no PR provider could open the PR. */
  prStatus?: 'not_started' | 'manual_required' | 'created' | 'reconciled';
  compareUrl?: string | null;
  updatedAt: string;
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

/** Extra fields attached to errors thrown by {@link fetchJson}. */
export interface ApiErrorDetails {
  status?: number;
  code?: string;
  response?: { data?: { error: string; code?: string; reasons?: unknown } };
}

export async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers: {
      Accept: 'application/json',
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  });
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    let code: string | undefined;
    let reasons: unknown;
    try {
      const body = (await res.json()) as { error?: string; message?: string; code?: unknown; reasons?: unknown };
      if (body.error || body.message) detail = body.error || body.message || detail;
      if (typeof body.code === 'string') code = body.code;
      reasons = body.reasons;
    } catch {
      // Keep HTTP status fallback
    }
    const err = new Error(detail) as Error & ApiErrorDetails;
    err.status = res.status;
    if (code) err.code = code;
    err.response = { data: { error: detail, ...(code ? { code } : {}), ...(reasons !== undefined ? { reasons } : {}) } };
    throw err;
  }
  return (await res.json()) as T;
}

export async function loadWorkbenchSnapshot(signal?: AbortSignal): Promise<{
  capabilities: WorkbenchCapabilities;
  agents: AgentSummary[];
  tasks: TaskSummary[];
  lobby: LobbyStatusSummary | null;
  threads: WorkbenchThreadSummary[];
}> {
  const capabilities = await fetchJson<WorkbenchCapabilities>('/api/workbench/capabilities', { signal });

  const [agentsRes, tasksRes, lobbyRes, threadsRes] = await Promise.allSettled([
    fetchJson<unknown>('/api/agents?summary=1', { signal }),
    fetchJson<unknown>('/api/tasks', { signal }),
    fetchJson<LobbyStatusSummary>('/api/lobby/status', { signal }),
    fetchJson<unknown>('/api/workbench/threads', { signal }),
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
  const threads = threadsRes.status === 'fulfilled' ? unwrapArray<WorkbenchThreadSummary>(threadsRes.value) : [];

  return { capabilities, agents, tasks, lobby, threads };
}

export async function createWorkbenchThread(input: {
  title: string;
  provider: string;
  model: string;
  permissionMode: 'supervised' | 'auto-accept-edits' | 'policy-auto' | 'full-access';
  createWorktree?: boolean;
}): Promise<WorkbenchThreadSummary> {
  const res = await fetchJson<{ ok: true; thread: WorkbenchThreadSummary }>('/api/workbench/threads', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return res.thread;
}

export async function getWorktreeReview(threadId: string): Promise<WorktreeReviewSnapshot> {
  return fetchJson<WorktreeReviewSnapshot>(`/api/workbench/threads/${encodeURIComponent(threadId)}/review`);
}

export async function createSelectionPlan(
  threadId: string,
  input: {
    expectedHead: string;
    hunkIds: string[];
    untrackedPaths: string[];
    action: 'stage-for-pr' | 'discard';
    confirmDestructiveDiscard?: boolean;
  },
): Promise<SelectionPlanResponse> {
  return fetchJson<SelectionPlanResponse>(`/api/workbench/threads/${encodeURIComponent(threadId)}/selection`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function previewPrPublication(
  threadId: string,
  input: {
    planId: string;
    destination: string;
    baseBranch: string;
    commitMessage: string;
    prTitle?: string;
  },
): Promise<PrPreviewResponse> {
  return fetchJson<PrPreviewResponse>(`/api/workbench/threads/${encodeURIComponent(threadId)}/pr-preview`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function publishPrWithReceipt(
  threadId: string,
  input: {
    operationId: string;
    planId: string;
    treeOid: string;
    baseBranch: string;
    commitMessage: string;
    prTitle?: string;
    destination: string;
    decisionReceipt: unknown;
  },
): Promise<PublishOperationRecord> {
  const res = await fetchJson<{ ok: true; operation: PublishOperationRecord }>(
    `/api/workbench/threads/${encodeURIComponent(threadId)}/pr`,
    { method: 'POST', body: JSON.stringify(input) },
  );
  return res.operation;
}

export async function getPublishOperation(threadId: string, operationId: string): Promise<PublishOperationRecord> {
  const res = await fetchJson<{ ok: true; operation: PublishOperationRecord }>(
    `/api/workbench/threads/${encodeURIComponent(threadId)}/operations/${encodeURIComponent(operationId)}`,
  );
  return res.operation;
}
