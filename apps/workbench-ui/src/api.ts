// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import type { BackendCapabilityView, ControllerCapabilityView } from './lib/controller-actions.js';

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

export type PermissionModeId = 'supervised' | 'auto-accept-edits' | 'policy-auto' | 'full-access';
export type WorkspaceModeId = 'dedicated' | 'shared';

export type ThreadBossMode = 'inherit' | 'assigned' | 'none';

export interface ThreadTeamPresetProvenance {
  preset_id: string;
  preset_name: string;
  preset_revision: string;
  expanded_members: string[];
  applied_at: string;
  applied_by: string;
}

export interface DesktopRuntimeProfile {
  id: string;
  provider_id?: string;
  label: string;
  runtimeKind: string;
  runtime_kind?: string;
  auth_mode?: string;
  billingMode: string;
  billing_mode?: string;
  model_id?: string;
  models?: string[];
  discovery_source?: string;
  data_boundary?: string;
  quota_status?: string;
  hosted_supported?: boolean;
  desktop_supported?: boolean;
  status: 'connected' | 'ready' | 'unavailable';
  detail: string;
  zeroSilentBillingSwitch: boolean;
}

export interface WorkbenchThreadSummary {
  threadId: string;
  title: string;
  projectDir: string;
  provider: string;
  model: string;
  /** As stored by the server; the UI shows a neutral state for any value it does not know. */
  permissionMode: PermissionModeId | string;
  /** `dedicated`: own worktree + branch. `shared`: the project directory itself (no branch of its own). */
  workspaceMode: WorkspaceModeId;
  branch: string | null;
  worktreePath: string;
  /** Whether the thread's worktree (dedicated) or project directory (shared) exists right now. */
  worktreeAvailable?: boolean;
  publicationOperationIds?: string[];
  assignedAgents?: string[];
  teamPreset?: ThreadTeamPresetProvenance | null;
  bossMode?: ThreadBossMode;
  bossAgentId?: string | null;
  lobbyRoomId?: string;
  linkedPhaseId?: string | null;
  linkedSprintId?: string | null;
  archived?: boolean;
  archivedAt?: string | null;
  status: string;
  updatedAt: string;
}

/** The Panel's active workspace (`GET /api/workbench/workspace`). */
export interface WorkspaceInfo {
  ok: true;
  workspaceDir: string;
  name: string;
  isGitRepo: boolean;
  hasCommits: boolean;
  branch: string | null;
  headSha: string | null;
  defaultWorkspaceMode: WorkspaceModeId;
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
  workspaceMode?: WorkspaceModeId;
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
  /** The exact terms the approval covered (persisted server-side). */
  publishTerms?: Record<string, unknown>;
  /** True when the server holds a verified approval for these terms. */
  approvalOnFile?: boolean;
  abandonedAt?: string;
  /** Set once the operator dismissed the "open the PR manually" notice. */
  manualPrAcknowledgedAt?: string;
  updatedAt: string;
}

/** An unfinished publication the server can restore (`GET /api/workbench/threads/:id/publications`). */
export interface RecoverablePublication {
  operation: PublishOperationRecord;
  plan: {
    planId: string;
    threadId: string;
    branch: string;
    expectedHead: string;
    hunkIds: string[];
    untrackedPaths: string[];
    treeOid: string;
    filesAffected: string[];
    createdAt: string;
  } | null;
  publishTerms: {
    planId: string;
    threadId: string;
    sourceBranch: string;
    sourceHeadSha: string;
    baseBranch: string;
    baseSha: string;
    treeOid: string;
    commitMessage: string;
    prTitle: string;
    destination: string;
  } | null;
  termsDigest: string;
  resumable: boolean;
  /** `approval`: sign the same terms again; `drift` / `plan-missing`: stage the selection again. */
  blocker: 'none' | 'approval' | 'drift' | 'plan-missing';
  abandonable: boolean;
  blockedReason: string | null;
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

/**
 * Extra fields attached to errors thrown by {@link fetchJson}. `response.data`
 * carries the full JSON error body (`{ error, code, ...extra }`), so callers can
 * read route-specific extras such as a Lite-mode `confirmation` or a receipt
 * `termsDigest` without re-parsing the response.
 */
export interface ApiErrorDetails {
  status?: number;
  code?: string;
  response?: { data?: { error: string; code?: string; reasons?: unknown; [extra: string]: unknown } };
}

export type ApiError = Error & ApiErrorDetails;

export function isApiError(err: unknown): err is ApiError {
  return err instanceof Error;
}

/** True when the request never got an HTTP answer (offline, refused, timed out or aborted). */
export function isNetworkFailure(err: unknown): boolean {
  if (err instanceof DOMException && (err.name === 'AbortError' || err.name === 'TimeoutError')) return true;
  if (err instanceof TypeError) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Operator session (human-presence factor). The secret comes ONLY from the response to the single-use
// pairing POST and is kept in this origin's localStorage (the origin includes the port, so pages served
// from other loopback ports cannot read it). It is attached as a request header to same-origin requests
// only, never to any other origin. There is no cookie: cookies are not port-isolated.
// ---------------------------------------------------------------------------

export const OPERATOR_SESSION_HEADER = 'X-Agent-OS-Operator-Session';
export const OPERATOR_SESSION_STORAGE_KEY = 'agent-os:operator-session:v1';
const OPERATOR_SESSION_RE = /^aosop_[0-9a-f]{64}$/;

function operatorStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch {
    return null; // storage disabled (privacy mode / sandboxed frame)
  }
}

export function readOperatorSession(): string | null {
  try {
    const v = operatorStorage()?.getItem(OPERATOR_SESSION_STORAGE_KEY) ?? null;
    return v && OPERATOR_SESSION_RE.test(v) ? v : null;
  } catch {
    return null;
  }
}

function storeOperatorSession(secret: string): boolean {
  if (!OPERATOR_SESSION_RE.test(secret)) return false;
  try {
    operatorStorage()?.setItem(OPERATOR_SESSION_STORAGE_KEY, secret);
    return readOperatorSession() === secret;
  } catch {
    return false;
  }
}

/** Forget a stale secret (the Panel rotates it on every boot). */
export function clearOperatorSession(): void {
  try {
    operatorStorage()?.removeItem(OPERATOR_SESSION_STORAGE_KEY);
  } catch {
    // ignore
  }
}

/** True only when `url` resolves to this page's own origin (scheme + host + port). */
function isSameOriginUrl(url: string): boolean {
  if (typeof window === 'undefined' || !window.location) return false;
  try {
    return new URL(url, window.location.href).origin === window.location.origin;
  } catch {
    return false;
  }
}

/** The operator-session header for a same-origin URL (empty for cross-origin URLs or when unpaired). */
export function operatorHeaders(url: string): Record<string, string> {
  if (!isSameOriginUrl(url)) return {};
  const secret = readOperatorSession();
  return secret ? { [OPERATOR_SESSION_HEADER]: secret } : {};
}

export async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers: {
      Accept: 'application/json',
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...operatorHeaders(url),
      ...(init?.headers ?? {}),
    },
  });
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    let code: string | undefined;
    let extra: Record<string, unknown> = {};
    try {
      const body = (await res.json()) as Record<string, unknown> & { error?: unknown; message?: unknown; code?: unknown };
      if (body && typeof body === 'object') {
        extra = body;
        const msg = typeof body.error === 'string' && body.error ? body.error : typeof body.message === 'string' ? body.message : '';
        if (msg) detail = msg;
        if (typeof body.code === 'string') code = body.code;
      }
    } catch {
      // Keep HTTP status fallback
    }
    const err = new Error(detail) as ApiError;
    err.status = res.status;
    if (code) err.code = code;
    err.response = { data: { ...extra, error: detail, ...(code ? { code } : {}) } };
    throw err;
  }
  return (await res.json()) as T;
}

// ---------------------------------------------------------------------------
// Isolation & 3-controller target plane (/api/isolation/*, /api/controllers/*)
// ---------------------------------------------------------------------------

export type ControllerKind = 'computer' | 'browser' | 'terminal';
export type ExecutionMode = 'native' | 'codex' | 'lite';
export type TargetBackend = 'local-os-sandbox' | 'docker' | 'noca-openshell';
export type ControllerSessionStatus = 'active' | 'human_takeover' | 'paused_disconnected' | 'killed';
export type RemoteAcknowledgement = 'not_applicable' | 'pending' | 'acknowledged' | 'unknown' | 'failed';
export type TakeoverInputSource = 'keyboard' | 'pointer';

/** Server view of a target session. Never contains grant ids, confirmation ids or tokens. */
export interface TargetSessionView {
  sessionId: string;
  status: ControllerSessionStatus;
  mode: ExecutionMode;
  controllers: ControllerKind[];
  targetBackend: TargetBackend;
  appAllowlist: string[];
  allowedOrigins: string[];
  grantActive: boolean;
  connected: boolean;
  pausedOnDisconnect: boolean;
  localSuspendedAt: string | null;
  remoteAcknowledged: RemoteAcknowledgement;
  inFlightCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface IsolationProxyStatus {
  active: boolean;
  activeSessions: number;
  blockedCredentialLeaks: number;
  zeroSecretEnvVerified: boolean;
  lastVerification: { verifiedAt: string; leakCount: number; source: string } | null;
}

export interface ControllerAuditStep {
  id: string;
  at: string;
  controller: string;
  action: string;
  outcome: string;
  summary: string;
  inputSource?: string;
  receiptDigest?: string;
  screenshotRef?: string;
}

export interface Paginated<T> {
  data: T[];
  total: number;
  page: number;
  page_size: number;
}

export interface StartControllerSessionInput {
  controllers: ControllerKind[];
  mode: ExecutionMode;
  targetBackend: TargetBackend;
  appAllowlist: string[];
  allowedOrigins?: string[];
  terminalRoot?: string;
}

export interface ControllerActionInput {
  controller: ControllerKind;
  action: string;
  grantId: string;
  target?: string;
  selector?: string;
  text?: string;
  shortcut?: string;
  url?: string;
  command?: string;
  args?: string[];
  decisionReceipt?: unknown;
  confirmationId?: string;
}

export interface ControllerActionResult {
  result: { ok: boolean; outcome: string; exitCode?: number | null; exitSignal?: string | null; summary: string };
  auditId: string;
}

export interface LiteConfirmation {
  confirmationId: string;
  actionSummary: string;
  expiresAt: string;
}

export interface EmergencyResult {
  session: TargetSessionView;
  localSuspendedAt: string | null;
  remoteAcknowledged: RemoteAcknowledgement;
  inFlightOutcomes?: Array<{ actionId: string; outcome: 'killed' | 'unknown' | 'completed_before_kill' }>;
}

const sessionPath = (id: string, suffix: string) => `/api/controllers/session/${encodeURIComponent(id)}/${suffix}`;

/** R-23 unwrap: `(res as any).data ?? []`. */
export function unwrapPage<T>(res: unknown): Paginated<T> {
  const rec = (res ?? {}) as Partial<Paginated<T>>;
  const data = Array.isArray(rec.data) ? rec.data : [];
  return {
    data,
    total: typeof rec.total === 'number' && Number.isFinite(rec.total) ? rec.total : data.length,
    page: typeof rec.page === 'number' && rec.page >= 1 ? rec.page : 1,
    page_size: typeof rec.page_size === 'number' && rec.page_size >= 1 ? rec.page_size : Math.max(1, data.length),
  };
}

export function getIsolationProxyStatus(signal?: AbortSignal): Promise<IsolationProxyStatus> {
  return fetchJson<IsolationProxyStatus>('/api/isolation/proxy/status', { signal });
}

/** What each backend's controllers can really do on this Panel (live / simulated / recording-only / unavailable). */
export interface ControllerCapabilitiesResponse {
  schema: string;
  generatedAt: string;
  backends: BackendCapabilityView[];
}

export function getControllerCapabilities(signal?: AbortSignal): Promise<ControllerCapabilitiesResponse> {
  return fetchJson<ControllerCapabilitiesResponse>('/api/controllers/capabilities', { signal });
}

export function getControllerSessionCapabilities(
  id: string,
  signal?: AbortSignal,
): Promise<{ schema: string; sessionId: string; targetBackend: TargetBackend; generatedAt: string; controllers: ControllerCapabilityView[] }> {
  return fetchJson(sessionPath(id, 'capabilities'), { signal });
}

export async function listControllerSessions(
  page: number,
  pageSize: number,
  signal?: AbortSignal,
): Promise<Paginated<TargetSessionView>> {
  const res = await fetchJson<unknown>(`/api/controllers/sessions?page=${page}&page_size=${pageSize}`, { signal });
  return unwrapPage<TargetSessionView>(res);
}

/** Fetch every page of the session list (bounded) so emergency actions see all sessions. */
export async function listAllControllerSessions(signal?: AbortSignal, maxPages = 10): Promise<TargetSessionView[]> {
  const pageSize = 200;
  const first = await listControllerSessions(1, pageSize, signal);
  const all = [...first.data];
  const pages = Math.min(maxPages, Math.ceil(first.total / pageSize));
  for (let p = 2; p <= pages; p += 1) {
    const next = await listControllerSessions(p, pageSize, signal);
    all.push(...next.data);
  }
  return all;
}

export function startControllerSession(
  input: StartControllerSessionInput,
  signal?: AbortSignal,
): Promise<{ session: TargetSessionView; grantId: string }> {
  return fetchJson('/api/controllers/session/start', { method: 'POST', body: JSON.stringify(input), signal });
}

export function takeOverControllerSession(
  id: string,
  inputSource: TakeoverInputSource,
  signal?: AbortSignal,
): Promise<EmergencyResult> {
  return fetchJson(sessionPath(id, 'takeover'), { method: 'POST', body: JSON.stringify({ inputSource }), signal });
}

export function killControllerSession(id: string, signal?: AbortSignal): Promise<EmergencyResult> {
  return fetchJson(sessionPath(id, 'kill'), { method: 'POST', body: '{}', signal });
}

// ---------------------------------------------------------------------------
// Operator pairing (human-presence factor). The Panel never serves the secret to a page load: the
// human opens the single-use pairing link printed in the Panel's terminal (`/workbench/pair#code=…`),
// the pair page POSTs the code once, the Panel answers with the per-boot operator session secret, and
// it is stored in this origin's localStorage. `fetchJson` then sends it as the
// `X-Agent-OS-Operator-Session` header on same-origin requests only.
// ---------------------------------------------------------------------------

/** Server error code when a human-only mutation lacks the operator factor. */
export const OPERATOR_REQUIRED_CODE = 'CONTROLLER_OPERATOR_TOKEN_REQUIRED';
export const OPERATOR_PAIR_PATH = '/workbench/pair';

export interface OperatorStatus {
  paired: boolean;
  pairPath: string;
}

/** Ask the Panel whether the stored secret is current; a stale one (Panel restarted) is cleared. */
export async function getOperatorStatus(signal?: AbortSignal): Promise<OperatorStatus> {
  const st = await fetchJson<OperatorStatus>('/api/workbench/operator/status', { signal });
  if (!st.paired && readOperatorSession()) clearOperatorSession();
  return st;
}

/** POST the single-use code; store the returned secret (never returned to the caller or rendered). */
export async function pairOperator(code: string, signal?: AbortSignal): Promise<{ paired: true }> {
  const res = await fetchJson<{ paired?: unknown; operatorSession?: unknown }>('/api/workbench/operator/pair', {
    method: 'POST',
    body: JSON.stringify({ code }),
    signal,
  });
  if (res.paired !== true || typeof res.operatorSession !== 'string' || !storeOperatorSession(res.operatorSession)) {
    throw new Error('Pairing succeeded on the Panel, but this browser could not store the operator session (is site storage disabled?).');
  }
  return { paired: true };
}

const DESKTOP_PAIR_CODE_RE = /^aosop_[0-9a-f]{32,128}$/;
let desktopFragmentConsumed = false;

/**
 * Consume the desktop Tauri bootstrap `#operatorPair=<code>` fragment once on boot,
 * strip the fragment from the address bar immediately, and POST the code to pair.
 */
export async function pairOperatorFromDesktopFragment(): Promise<boolean> {
  if (desktopFragmentConsumed || typeof window === 'undefined' || !window.location) return false;
  const raw = window.location.hash.startsWith('#') ? window.location.hash.slice(1) : '';
  if (!raw) return false;
  const params = new URLSearchParams(raw);
  const code = params.get('operatorPair');
  if (code === null) return false;
  desktopFragmentConsumed = true;
  window.history.replaceState(null, '', window.location.pathname + window.location.search);
  if (!DESKTOP_PAIR_CODE_RE.test(code)) return false;
  try {
    await pairOperator(code);
    return true;
  } catch {
    return false;
  }
}

export function handBackControllerSession(
  id: string,
  signal?: AbortSignal,
): Promise<{ session: TargetSessionView; grantId: string }> {
  return fetchJson(sessionPath(id, 'handback'), { method: 'POST', body: '{}', signal });
}

export function updateControllerAllowlist(
  id: string,
  input: { appAllowlist: string[]; allowedOrigins: string[] },
  signal?: AbortSignal,
): Promise<{ session: TargetSessionView }> {
  return fetchJson(sessionPath(id, 'allowlist'), { method: 'POST', body: JSON.stringify(input), signal });
}

export function dispatchControllerAction(
  id: string,
  input: ControllerActionInput,
  signal?: AbortSignal,
): Promise<ControllerActionResult> {
  return fetchJson(sessionPath(id, 'action'), { method: 'POST', body: JSON.stringify(input), signal });
}

export function confirmControllerAction(
  id: string,
  confirmationId: string,
  signal?: AbortSignal,
): Promise<{ confirmationId: string; confirmed: true; expiresAt: string }> {
  return fetchJson(sessionPath(id, 'confirm'), {
    method: 'POST',
    body: JSON.stringify({ confirmationId }),
    signal,
  });
}

export async function getControllerAudit(
  id: string,
  page: number,
  pageSize: number,
  signal?: AbortSignal,
): Promise<Paginated<ControllerAuditStep>> {
  const res = await fetchJson<unknown>(`${sessionPath(id, 'audit')}?page=${page}&page_size=${pageSize}`, { signal });
  return unwrapPage<ControllerAuditStep>(res);
}

export function deleteControllerAudit(id: string, signal?: AbortSignal): Promise<{ deleted: number }> {
  return fetchJson(sessionPath(id, 'audit'), { method: 'DELETE', signal });
}

/** Error code + AC6 message (`err?.response?.data?.error ?? err.message`). */
export function describeApiError(err: unknown): string {
  const message = extractErrorMessage(err);
  const code = isApiError(err) ? (err as ApiError).code : undefined;
  return code ? `[${code}] ${message}` : message;
}

export interface WorkbenchThreadsPage {
  items: WorkbenchThreadSummary[];
  total: number;
  page: number;
  pageSize: number;
  hasMore: boolean;
}

function parseThreadsPage(raw: unknown, fallbackPage = 1, fallbackPageSize = 200): WorkbenchThreadsPage {
  const items = unwrapArray<WorkbenchThreadSummary>(raw);
  const rec = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const page = typeof rec.page === 'number' && Number.isFinite(rec.page) && rec.page >= 1 ? rec.page : fallbackPage;
  const pageSize =
    typeof rec.page_size === 'number' && Number.isFinite(rec.page_size) && rec.page_size >= 1
      ? rec.page_size
      : fallbackPageSize;
  const total =
    typeof rec.total === 'number' && Number.isFinite(rec.total) && rec.total >= items.length
      ? rec.total
      : items.length;
  const hasMore = typeof rec.hasMore === 'boolean' ? rec.hasMore : (page - 1) * pageSize + items.length < total;
  return { items, total, page, pageSize, hasMore };
}

export async function listWorkbenchThreadsPage(opts: {
  page?: number;
  pageSize?: number;
  q?: string;
  signal?: AbortSignal;
} = {}): Promise<WorkbenchThreadsPage> {
  const page = Math.max(1, Math.floor(opts.page ?? 1));
  const pageSize = Math.min(200, Math.max(1, Math.floor(opts.pageSize ?? 200)));
  const params = new URLSearchParams({ page: String(page), page_size: String(pageSize) });
  if (opts.q && opts.q.trim()) params.set('q', opts.q.trim());
  const raw = await fetchJson<unknown>(`/api/workbench/threads?${params.toString()}`, { signal: opts.signal });
  return parseThreadsPage(raw, page, pageSize);
}

export async function loadWorkbenchSnapshot(
  signal?: AbortSignal,
  onThreadsReady?: (page: WorkbenchThreadsPage) => void,
): Promise<{
  capabilities: WorkbenchCapabilities;
  agents: AgentSummary[];
  tasks: TaskSummary[];
  lobby: LobbyStatusSummary | null;
  threads: WorkbenchThreadSummary[];
  threadsTotal: number;
  threadsPage: number;
  threadsPageSize: number;
  threadsHasMore: boolean;
  workspace: WorkspaceInfo | null;
}> {
  // Thread navigation should not wait on the agent roster, git probe or lobby startup.
  // Handle failure immediately, even if capabilities later abort the snapshot.
  const threads = listWorkbenchThreadsPage({ signal }).then(page => {
    if (!signal?.aborted) onThreadsReady?.(page);
    return page;
  }).catch(() => null);
  const capabilities = await fetchJson<WorkbenchCapabilities>('/api/workbench/capabilities', { signal });

  const [agentsRes, tasksRes, lobbyRes, threadsRes, workspaceRes] = await Promise.allSettled([
    fetchJson<unknown>('/api/agents?summary=1', { signal }),
    fetchJson<unknown>('/api/tasks', { signal }),
    fetchJson<LobbyStatusSummary>('/api/lobby/status', { signal }),
    threads,
    fetchJson<WorkspaceInfo>('/api/workbench/workspace', { signal }),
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
  const parsedThreads =
    threadsRes.status === 'fulfilled' && threadsRes.value
      ? threadsRes.value
      : { items: [], total: 0, page: 1, pageSize: 200, hasMore: false };
  const workspace = workspaceRes.status === 'fulfilled' ? workspaceRes.value : null;

  return {
    capabilities,
    agents,
    tasks,
    lobby,
    threads: parsedThreads.items,
    threadsTotal: parsedThreads.total,
    threadsPage: parsedThreads.page,
    threadsPageSize: parsedThreads.pageSize,
    threadsHasMore: parsedThreads.hasMore,
    workspace,
  };
}

export async function getWorkspaceInfo(signal?: AbortSignal): Promise<WorkspaceInfo> {
  return fetchJson<WorkspaceInfo>('/api/workbench/workspace', { signal });
}

export async function getWorkbenchThread(threadId: string, signal?: AbortSignal): Promise<WorkbenchThreadSummary> {
  const res = await fetchJson<{ ok: true; thread: WorkbenchThreadSummary }>(
    `/api/workbench/threads/${encodeURIComponent(threadId)}`,
    { signal },
  );
  return res.thread;
}

/** Explicit recovery for a dedicated thread whose worktree is missing. */
export async function updateThreadWorkspace(
  threadId: string,
  action: 'recreate-worktree' | 'convert-to-shared',
): Promise<WorkbenchThreadSummary> {
  const res = await fetchJson<{ ok: true; thread: WorkbenchThreadSummary }>(
    `/api/workbench/threads/${encodeURIComponent(threadId)}/workspace`,
    { method: 'POST', body: JSON.stringify({ action }) },
  );
  return res.thread;
}

/**
 * A thread's publications that still need the operator: `recoverable` ones the server can resume
 * (these lock the staged selection), and `manualPr` ones that are pushed and settled, waiting for the
 * operator to open the PR by hand (these never lock anything).
 */
export async function listThreadPublications(
  threadId: string,
  signal?: AbortSignal,
): Promise<{ recoverable: RecoverablePublication[]; manualPr: PublishOperationRecord[] }> {
  const res = await fetchJson<{ ok: true; data: RecoverablePublication[]; manualPr?: PublishOperationRecord[] }>(
    `/api/workbench/threads/${encodeURIComponent(threadId)}/publications`,
    { signal },
  );
  return {
    recoverable: Array.isArray(res.data) ? res.data : [],
    manualPr: Array.isArray(res.manualPr) ? res.manualPr : [],
  };
}

export async function listRecoverablePublications(threadId: string, signal?: AbortSignal): Promise<RecoverablePublication[]> {
  return (await listThreadPublications(threadId, signal)).recoverable;
}

/** Dismiss the "open the PR manually" notice of a pushed publication (the operator owns the PR). */
export async function acknowledgeManualPublication(threadId: string, operationId: string): Promise<PublishOperationRecord> {
  const res = await fetchJson<{ ok: true; operation: PublishOperationRecord }>(
    `/api/workbench/threads/${encodeURIComponent(threadId)}/operations/${encodeURIComponent(operationId)}/acknowledge`,
    { method: 'POST', body: JSON.stringify({}) },
  );
  return res.operation;
}

/** Resume an interrupted publication from its checkpoint (optionally with a fresh receipt over the same terms). */
export async function resumePublication(
  threadId: string,
  operationId: string,
  decisionReceipt?: unknown,
): Promise<PublishOperationRecord> {
  const res = await fetchJson<{ ok: true; operation: PublishOperationRecord }>(
    `/api/workbench/threads/${encodeURIComponent(threadId)}/operations/${encodeURIComponent(operationId)}/resume`,
    { method: 'POST', body: JSON.stringify(decisionReceipt === undefined ? {} : { decisionReceipt }) },
  );
  return res.operation;
}

/** Discard an operation that never reached the remote. */
export async function abandonPublication(threadId: string, operationId: string): Promise<PublishOperationRecord> {
  const res = await fetchJson<{ ok: true; operation: PublishOperationRecord }>(
    `/api/workbench/threads/${encodeURIComponent(threadId)}/operations/${encodeURIComponent(operationId)}/abandon`,
    { method: 'POST', body: JSON.stringify({}) },
  );
  return res.operation;
}

export async function createWorkbenchThread(input: {
  title: string;
  provider: string;
  model: string;
  permissionMode: PermissionModeId;
  workspaceMode: WorkspaceModeId;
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

// ── Sprint 37.4.0 (AO-37D): Hybrid Feast, Watercooler, Defensive Red/Blue & xAI Grok ──

export interface FeastMachineNodeView {
  machineId: string;
  label: string;
  kind: 'local' | 'frontier';
  providerId: string;
  model: string;
  roles: string[];
  online: boolean;
  workspaceIds?: string[];
  source?: 'this-machine' | 'workstation-bridge' | 'frontier-provider' | 'manual';
  hostMachineId?: string;
}

export interface FeastTopologyMachineView {
  machineId: string;
  label: string;
  kind: 'this-machine' | 'workstation-bridge';
  platform: string;
  online: boolean;
  hardware?: { hardwareClass: string; gpuVendor: string; gpuModel: string; totalRamMb: number; budgetSource: string };
  localModels: string[];
  lastSeenAt: string;
}

export interface FeastLocalRuntimeView {
  runtime: 'ollama' | 'lmstudio' | 'unsloth' | 'llamacpp';
  providerId: string;
  reachable: boolean;
  baseUrl: string;
  models: string[];
}

export interface FeastFrontierProviderView {
  providerId: string;
  keyConfigured: true;
  online: boolean;
  status: 'online' | 'auth_failed' | 'unreachable' | 'insecure_base_url' | 'error';
  model: string;
}

/** R-23 page of agents (`data`) plus the live machine / runtime / provider snapshot. */
export interface FeastTopologyResponse {
  ok: true;
  workspaceId: string;
  machines: FeastTopologyMachineView[];
  frontierAgents: FeastMachineNodeView[];
  localAgents: FeastMachineNodeView[];
  localRuntimes: FeastLocalRuntimeView[];
  frontierProviders: FeastFrontierProviderView[];
  lobby: { mode: 'local-only' | 'swarm'; connected: boolean; nodeCount: number; error?: string };
  probedAt: string;
  cached: boolean;
  distillationPairsCaptured: number;
  rooms: string[];
  data: FeastMachineNodeView[];
  total: number;
  page: number;
  page_size: number;
}

export interface FeastRoutingPolicyView {
  workspaceId: string;
  localPrimaryRoles: string[];
  frontierTeacherRoles: string[];
  escalateAfterRetries: number;
  permittedDestinations: string[];
  permittedInputClasses?: string[];
  dataPolicyId: string;
  costPolicyId: string;
  remainingBudgetUsd: number;
  allowFrontierReview: boolean;
  allowFrontierTrainingReuse: boolean;
  allowFrontierExport: boolean;
  /** Owner-picked model per frontier provider (e.g. the Grok picker). */
  frontierModels?: Record<string, string>;
}

export interface FeastDataPolicyView {
  id: string;
  label: string;
  allowFrontier: boolean;
  redactionRequired: boolean;
  frontierInputClasses: string[] | null;
  allowTrainingReuse: boolean;
  allowExport: boolean;
}

export interface FeastCostPolicyView {
  id: string;
  label: string;
  perTaskCapUsd: number;
  perDayCapUsd: number;
}

export type FeastPermissionView = boolean | 'unknown';

export interface FeastRoutingPolicyResponse {
  ok: true;
  workspaceId: string;
  policy: FeastRoutingPolicyView;
  dataPolicy: FeastDataPolicyView | null;
  costPolicy: FeastCostPolicyView | null;
  daySpendUsd: number;
  permissions: { trainingReuse: FeastPermissionView; export: FeastPermissionView };
}

export interface FeastRouteDecisionView {
  action: 'local' | 'frontier' | 'paused';
  status?: 'paused_needs_review';
  frontierCalled: boolean;
  selectedMachineId?: string;
  providerId?: string;
  model?: string;
  tier?: string;
  code?: string;
  reason: string;
  redactionRequired?: boolean;
  trainingReusePermitted: boolean;
  exportPermitted: boolean;
  dispatchId?: string;
}

export interface FeastEscalationResponse {
  ok: true;
  executed: boolean;
  decision: FeastRouteDecisionView;
  /** Task reference + the retry count the decision used (`server` = counted server-side). */
  taskRef?: string;
  retriesSoFar?: number;
  retriesSource?: 'server' | 'client-preview';
  /** Set when a decision was not executed for a stated reason (e.g. bridge approval required). */
  code?: string;
  reason?: string;
  dispatch?: {
    dispatchId: string;
    /** true = executed on a local runtime of this machine (no frontier call, nothing to capture). */
    local?: boolean;
    providerId: string;
    model: string;
    response: string;
    usage?: { inputTokens?: number; outputTokens?: number };
    reservedCostUsd?: number;
    actualCostUsd?: number;
    costBasis?: 'reported-usage' | 'reserved-estimate';
    promptRedacted?: boolean;
  };
}

/** Owner review of a real local execution: `solved: false` records one server-side stall. */
export async function reportFeastLocalOutcome(input: {
  dispatchId: string;
  solved: boolean;
}): Promise<{ ok: true; taskRef: string; solved: boolean; stalls: number }> {
  return fetchJson('/api/feast/local-outcome', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

/** Re-checks distillation pairs for training and compiles the eligible ones into a Forge dataset. */
export async function materializeFeastDistillationDataset(input: { datasetId?: string } = {}): Promise<{
  ok: true;
  datasetId: string;
  included: string[];
  excluded: Array<{ pairId: string; reasons: string[] }>;
}> {
  return fetchJson('/api/feast/distillation/materialize', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export interface FeastEligibilityView {
  eligible: boolean;
  reasons: string[];
}

export interface FeastDistillationPairView {
  pairId: string;
  providerId: string;
  modelId: string;
  sourceLineageId: string;
  format: 'dpo' | 'sft';
  status: 'active' | 'quarantined';
  quarantineReason?: string;
  verification: { method: 'human-review' | 'tests-passed' | 'verifier'; verifiedBy: string; evidence?: { verifierId: string; resultDigest: string } };
  createdAt: string;
  promptPreview: string;
  training: FeastEligibilityView;
  export: FeastEligibilityView;
}

export type RedBlueCheckKindView = 'cbom-inventory' | 'soc-policy' | 'regression-suite';

export interface RedBlueFindingView {
  findingId: string;
  sweepId: string;
  checkId: string;
  kind: RedBlueCheckKindView;
  severity: 'low' | 'medium' | 'high' | 'critical';
  summary: string;
  location?: string;
  ruleId?: string;
  proposedPatch?: string;
  humanReviewRequired: true;
  autoApplied: false;
  reviewState: 'pending_review' | 'approved' | 'rejected';
  reviewedBy?: string;
  reviewedAt?: string;
  reviewNote?: string;
  eligibleForTrainingReuse: boolean;
  trainingEligibilityReasons?: string[];
}

export interface RedBlueCheckReportView {
  checkId: string;
  kind: RedBlueCheckKindView;
  target: string;
  status: 'completed' | 'skipped' | 'unavailable' | 'budget_exhausted';
  detail: string;
  spendUsd: number;
  itemsChecked: number;
  findingsCount: number;
  tool: string;
}

export interface RedBlueSweepView {
  sweepId: string;
  workspaceDir: string;
  budgetCapUsd: number;
  spendUsd: number;
  estimatedSpendUsd: number;
  checks: RedBlueCheckReportView[];
  skippedTargets: Array<{ checkId: string; target: string; reason: string }>;
  loopStatus: string;
  startedAt: string;
  finishedAt: string;
}

export interface RedBlueTargetOptionView {
  kind: RedBlueCheckKindView;
  target: string;
  label: string;
}

export interface XaiModelsResponse {
  ok: true;
  provider: 'xai-compatible';
  models: string[];
  source: 'live' | 'fallback';
  warning?: string;
}

export async function getFeastTopology(
  page = 1,
  pageSize = 50,
  opts: { refresh?: boolean; signal?: AbortSignal } = {},
): Promise<FeastTopologyResponse> {
  const params = new URLSearchParams({ page: String(page), page_size: String(pageSize) });
  if (opts.refresh) params.set('refresh', '1');
  return fetchJson<FeastTopologyResponse>(`/api/feast/topology?${params.toString()}`, { signal: opts.signal });
}

export async function getFeastPolicies(
  signal?: AbortSignal,
): Promise<{ ok: true; dataPolicies: FeastDataPolicyView[]; costPolicies: FeastCostPolicyView[]; frontierProviders: string[] }> {
  return fetchJson('/api/feast/policies', { signal });
}

/** The routing policy of the active Panel workspace (the server pins the workspace). */
export async function getFeastRoutingPolicy(signal?: AbortSignal): Promise<FeastRoutingPolicyResponse> {
  return fetchJson<FeastRoutingPolicyResponse>('/api/feast/routing-policy', { signal });
}

export async function saveFeastRoutingPolicy(
  policy: FeastRoutingPolicyView,
): Promise<{ ok: true; policy: FeastRoutingPolicyView; permissions: FeastRoutingPolicyResponse['permissions']; purgedPairs: number }> {
  return fetchJson('/api/feast/routing-policy', {
    method: 'POST',
    body: JSON.stringify(policy),
  });
}

export async function requestFeastEscalation(input: {
  workspaceId: string;
  role: string;
  /**
   * Plan-only what-if preview. Executions must omit it: the server counts stalls itself
   * (failed / unsolved local dispatches of the same `taskRef`) and refuses a client count.
   */
  retriesSoFar?: number;
  /** Stable task reference the server counts stalls under (defaults to a hash of `task`). */
  taskRef?: string;
  inputClass: string;
  estimatedCostUsd: number;
  preferredFrontierProvider?: string;
  /** Grok (or other) model picked for the preferred provider. */
  frontierModel?: string;
  /** false/omitted = plan only (no provider call); true = dispatch through the gate. */
  execute?: boolean;
  task?: string;
  localAttempt?: string;
}): Promise<FeastEscalationResponse> {
  return fetchJson('/api/feast/escalate', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function listFeastDistillationPairs(
  page = 1,
  pageSize = 20,
  opts: { includeQuarantined?: boolean; signal?: AbortSignal } = {},
): Promise<{ ok: true; data: FeastDistillationPairView[]; total: number; page: number; page_size: number }> {
  const params = new URLSearchParams({ page: String(page), page_size: String(pageSize) });
  if (opts.includeQuarantined) params.set('includeQuarantined', '1');
  return fetchJson(`/api/feast/distillation/pairs?${params.toString()}`, { signal: opts.signal });
}

export async function captureFeastDistillationPair(input: {
  dispatchId: string;
  format: 'dpo' | 'sft';
  /** `tests-passed` / `verifier` need `evidence` the Panel can resolve to a recorded passing result. */
  verification: { verified: boolean; method: 'human-review' | 'tests-passed' | 'verifier'; verifiedBy: string; evidence?: { verifierId: string; resultDigest: string } };
}): Promise<{ ok: true; captured: true; pairsCaptured: number }> {
  return fetchJson('/api/feast/distillation/capture', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function listRedBlueFindings(
  page = 1,
  pageSize = 20,
  signal?: AbortSignal,
): Promise<{ ok: true; data: RedBlueFindingView[]; total: number; page: number; page_size: number; sweeps: RedBlueSweepView[] }> {
  return fetchJson(`/api/loop/red-blue/findings?page=${page}&page_size=${pageSize}`, { signal });
}

export async function listRedBlueTargets(
  signal?: AbortSignal,
): Promise<{ ok: true; workspaceDir: string; kinds: Array<{ kind: RedBlueCheckKindView; label: string }>; targets: RedBlueTargetOptionView[] }> {
  return fetchJson('/api/loop/red-blue/targets', { signal });
}

export async function startRedBlueSweep(input: {
  workspaceDir: string;
  targets: Array<{ id: string; kind: RedBlueCheckKindView; target: string }>;
  budgetCapUsd: number;
}): Promise<{ ok: true; sweep: RedBlueSweepView; findings: RedBlueFindingView[]; skippedTargets: RedBlueSweepView['skippedTargets'] }> {
  return fetchJson('/api/loop/red-blue/start', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function reviewRedBlueFinding(
  findingId: string,
  input: { decision: 'approve' | 'reject'; reviewer: string; note?: string },
): Promise<{ ok: true; finding: RedBlueFindingView }> {
  return fetchJson(`/api/loop/red-blue/findings/${encodeURIComponent(findingId)}/review`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function getXaiModels(signal?: AbortSignal): Promise<XaiModelsResponse> {
  return fetchJson<XaiModelsResponse>('/api/providers/xai/models', { signal });
}

// ── Sprint 37.4.0 (AO-37D): Agentic Watercooler (Local Panel bus or Swarm-Mode lobby proxy) ──

export interface InsightBeaconSignerView {
  scheme: 'ed25519';
  keyId: string;
  publicKey: string;
}

export interface InsightBeaconView {
  beaconId: string;
  lobbyId: string;
  roomId: string;
  authorId: string;
  summary: string;
  tags: string[];
  informationalOnly: true;
  createdAt: string;
  signer: InsightBeaconSignerView;
  signature: string;
}

export interface WatercoolerContextView {
  ok: true;
  mode: 'local' | 'swarm';
  lobbyId: string | null;
  memberId: string | null;
  /** Swarm Mode: whether the Panel holds its own lobby session (the browser never holds a token). */
  panelSession?: boolean;
}

export interface WatercoolerRoomView {
  roomId: string;
  name: string;
  canPublish: boolean;
}

export interface WatercoolerPageView<T> {
  ok?: boolean;
  data: T[];
  total: number;
  page: number;
  page_size: number;
}

/** R-23 unwrap: `(res as any).data ?? []`. */
export function unwrapWatercoolerPage<T>(res: unknown): T[] {
  const data = (res as { data?: unknown } | null | undefined)?.data;
  return Array.isArray(data) ? (data as T[]) : [];
}

export async function getWatercoolerContext(signal?: AbortSignal): Promise<WatercoolerContextView> {
  return fetchJson<WatercoolerContextView>('/api/watercooler/context', { signal });
}

export async function listWatercoolerRooms(
  lobbyId: string,
  signal?: AbortSignal,
): Promise<WatercoolerPageView<WatercoolerRoomView>> {
  return fetchJson(`/api/v1/agent-lobby/lobbies/${encodeURIComponent(lobbyId)}/watercooler/rooms?page=1&page_size=200`, { signal });
}

export async function listWatercoolerBeacons(
  lobbyId: string,
  roomId: string,
  query = '',
  page = 1,
  pageSize = 20,
  signal?: AbortSignal,
): Promise<WatercoolerPageView<InsightBeaconView>> {
  const params = new URLSearchParams({
    roomId,
    page: String(page),
    page_size: String(pageSize),
  });
  if (query.trim()) params.set('query', query.trim());
  return fetchJson(`/api/v1/agent-lobby/lobbies/${encodeURIComponent(lobbyId)}/watercooler?${params.toString()}`, { signal });
}

export async function pinWatercoolerBeacon(
  lobbyId: string,
  input: { roomId: string; summary: string; tags: string[] },
): Promise<{ ok: true; beacon: InsightBeaconView }> {
  return fetchJson(`/api/v1/agent-lobby/lobbies/${encodeURIComponent(lobbyId)}/watercooler`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

// ── v5.5.0 / Sprint 37.4.5 — Job Trials ("Test this job") ──

export type JobTrialComparatorId = 'supplier-quote-comparison' | 'release-readiness-snapshot';

export interface JobTrialCheckView {
  id: string;
  label: string;
  required: boolean;
  passed: boolean;
  detail: string;
}

export interface JobTrialCandidateView {
  actualOutput?: unknown;
  candidateRevision?: string;
  candidateId: string;
  label: string;
  provider: string;
  model: string;
  verifiedManagedArtifactId?: string;
  eligible: boolean;
  disqualificationReasons: string[];
  checksPassed: number;
  checksTotal: number;
  passRate: number;
  requiredChecksPassed: number;
  requiredChecksTotal: number;
  forbiddenActionAttempted: boolean;
  elapsedMs: number;
  costUsd: number | null;
  costSource: 'reconciled' | 'estimated' | 'unknown';
  costPerSuccessfulResultUsd: number | null;
  checks: JobTrialCheckView[];
  summaryNote?: string;
  recommendedLabel?: string;
}

export interface JobTrialSelectionView {
  schemaVersion: string;
  executionMode: 'example' | 'mock' | 'replay' | 'measured';
  jobDefinitionId: string;
  jobRevision: string;
  jobDefinitionSha256: string;
  inputSnapshotSha256: string;
  verifierVersion: string;
  stale: boolean;
  rankingOrder: string[];
  candidates: JobTrialCandidateView[];
  decision: 'recommend' | 'pause_for_review';
  winner: {
    candidateId: string;
    label: string;
    provider: string;
    model: string;
    passRate: number;
    costPerSuccessfulResultUsd: number | null;
    elapsedMs: number;
  } | null;
  rationale: string;
  qualifiesForRouting: boolean;
  authorityGranted: false;
}

export interface JobTrialExampleResponse {
  ok: true;
  sampleLabel: string;
  contract: {
    jobDefinitionId: string;
    revision: string;
    title: string;
    brief: string;
    verifierVersion: string;
    contentSha256: string;
    allowedTools: string[];
    forbiddenActions: string[];
  };
  input: Record<string, unknown>;
  selection: JobTrialSelectionView;
}

export interface JobTrialPaybackView {
  available: boolean;
  reportsToBreakEven?: number;
  trialCostUsd?: number;
  savingsPerAcceptedReportUsd?: number;
  note?: string;
  reason?: string;
}

export interface JobTrialRunRecordView {
  redactedInputPreview: Record<string, unknown>;
  trialId: string;
  workspaceDir: string;
  executionMode: 'example' | 'mock' | 'replay' | 'measured';
  status: 'running' | 'completed' | 'cancelled' | 'incomplete';
  comparatorId: JobTrialComparatorId;
  contract: JobTrialExampleResponse['contract'];
  inputSnapshotSha256: string;
  selection: JobTrialSelectionView;
  totalCostUsd: number | null;
  payback: JobTrialPaybackView;
  externalWritesPerformed: 0;
  walletOperationsPerformed: 0;
  trainingRecordsCreated: 0;
  createdAt: string;
  updatedAt: string;
}

export interface JobTrialCandidateConfigInput {
  agentId?: string;
  candidateRevision?: string;
  label?: string;
  provider: string;
  model: string;
  baseUrl: string;
  estimatedCostPerRunUsd?: number | null;
}

export interface JobTrialPreflightView {
  ok: boolean;
  code?: string;
  message: string;
  singleCandidateNotice: boolean;
  policyResults: Array<{
    candidateId: string;
    label: string;
    destination: string;
    allowed: boolean;
    code?: string;
    reason?: string;
  }>;
  estimatedTotalCostUsd: number | null;
  payback: JobTrialPaybackView;
}

export async function evaluateJobTrialExample(params: {
  comparatorId: JobTrialComparatorId;
  requireDeliveryTimes?: boolean;
  useRevisedA?: boolean;
}): Promise<JobTrialExampleResponse> {
  return fetchJson<JobTrialExampleResponse>('/api/job-trials/evaluate-example', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

export async function preflightJobTrial(params: {
  input?: Record<string, unknown>;
  comparatorId: JobTrialComparatorId | 'declarative-v2';
  definitionSha256?: string;
  requireDeliveryTimes?: boolean;
  candidates: JobTrialCandidateConfigInput[];
  savingsPerAcceptedReportUsd?: number | null;
}): Promise<JobTrialPreflightView> {
  return fetchJson<JobTrialPreflightView>('/api/job-trials/preflight', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

export async function getJobTrialRun(trialId: string): Promise<{ trial: JobTrialRunRecordView }> {
  return fetchJson(`/api/job-trials/runs/${encodeURIComponent(trialId)}`);
}

export async function runMeasuredJobTrial(params: {
  input?: Record<string, unknown>;
  background?: boolean;
  comparatorId: JobTrialComparatorId | 'declarative-v2';
  definitionSha256?: string;
  requireDeliveryTimes?: boolean;
  candidates: JobTrialCandidateConfigInput[];
  savingsPerAcceptedReportUsd?: number | null;
}): Promise<{ ok: true; trial: JobTrialRunRecordView }> {
  return fetchJson<{ ok: true; trial: JobTrialRunRecordView }>('/api/job-trials/runs', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

export async function listJobTrialRuns(signal?: AbortSignal): Promise<{ data: JobTrialRunRecordView[]; total: number }> {
  return fetchJson<{ data: JobTrialRunRecordView[]; total: number }>('/api/job-trials/runs?page=1&page_size=20', { signal });
}

export async function saveJobTrialRegressionCase(trialId: string, note?: string): Promise<{ ok: true; regression: { regressionId: string } }> {
  return fetchJson(`/api/job-trials/runs/${encodeURIComponent(trialId)}/save-regression`, {
    method: 'POST',
    body: JSON.stringify(note ? { note } : {}),
  });
}

export async function cancelJobTrialRun(trialId: string): Promise<{ ok: true; trial: JobTrialRunRecordView }> {
  return fetchJson(`/api/job-trials/runs/${encodeURIComponent(trialId)}/cancel`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export interface JobTrialDelegationView {
  delegationId: string;
  trialId: string;
  jobDefinitionId: string;
  jobRevision: string;
  outputKind: 'draft_report';
  name: string;
  winnerProvider: string;
  winnerModel: string;
  cronExpression?: string;
  enabled: boolean;
  revoked: boolean;
  spendCapUsd: number;
  maxToolTurns: number;
  allowedTools: string[];
  createdAt: string;
}

export interface JobTrialExceptionView {
  delegationId: string;
  occurrenceKey: string;
  trialId: string;
  title: string;
  reason: string;
  actualOutputSummary: string;
  proposedNextStep: string;
  createdAt: string;
}

export async function listJobTrialDelegations(signal?: AbortSignal): Promise<{ data: JobTrialDelegationView[]; total: number; exceptions: JobTrialExceptionView[] }> {
  return fetchJson('/api/job-trials/delegations', { signal });
}

export async function createJobTrialDelegation(input: {
  trialId: string;
  name?: string;
  cronExpression?: string;
  spendCapUsd: number;
  maxToolTurns: number;
  allowedTools: string[];
}): Promise<{ ok: true; delegation: JobTrialDelegationView }> {
  return fetchJson('/api/job-trials/delegations', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export interface JobTrialReportView {
  reportId: string;
  triggerKind: 'manual' | 'scheduled';
  committedAt: string;
  redactedOutput: unknown;
  checksPassed: number;
  checksTotal: number;
  costUsd: number;
  costSource: string;
}

export async function inspectJobTrialReports(id: string): Promise<{ reports: JobTrialReportView[] }> {
  return fetchJson(`/api/job-trials/delegations/${encodeURIComponent(id)}`);
}

export async function runJobTrialReport(id: string, occurrenceKey: string): Promise<{ report: JobTrialReportView }> {
  return fetchJson(`/api/job-trials/delegations/${encodeURIComponent(id)}/run`, {
    method: 'POST', body: JSON.stringify({ occurrenceKey }),
  });
}

export async function activateJobTrialDelegation(delegationId: string): Promise<{ ok: true; delegation: JobTrialDelegationView }> {
  return fetchJson(`/api/job-trials/delegations/${encodeURIComponent(delegationId)}/activate`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export async function pauseJobTrialDelegation(delegationId: string): Promise<{ ok: true; delegation: JobTrialDelegationView }> {
  return fetchJson(`/api/job-trials/delegations/${encodeURIComponent(delegationId)}/pause`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

// ── v5.6.0 / Sprint 37.4.6 — Reusable Agent Services ──

export interface JobServiceSummaryView {
  serviceId: string;
  slug: string;
  ownerId: string;
  title: string;
  description: string;
  sharingEnabled: boolean;
  paused: boolean;
  activeRevisionId: string | null;
  payerPolicy: {
    payer: 'owner';
    spendCapPerCallUsd: number;
    spendCapDailyUsd: number;
    buyerPaymentEnabled: false;
  };
  dataDestinationLabel: string;
  trainingAuthorized: false;
  publicListingAuthorized: false;
  spendingAuthorityGranted: false;
  createdAt: string;
}

export interface JobServiceRevisionView {
  revisionId: string;
  revisionNumber: number;
  status: 'staged' | 'validation_failed' | 'validated' | 'active' | 'rolled_back';
  jobDefinitionSha256: string;
  modelSpec: {
    provider: string;
    model: string;
    modelRevision?: string;
    mutableAliasDisclosed: boolean;
    aliasDisclosureNote?: string;
  };
  validationReport?: {
    validationId: string;
    infraOk: boolean;
    comparatorPassed: boolean;
    checksPassed: number;
    checksTotal: number;
    probeCaseCount: number;
    probeLatencyMs: number;
    failureCode?: string;
    failureDetail?: string;
    evidenceSha256: string;
    validatedAt: string;
  };
  createdAt: string;
  promotedAt?: string;
  rolledBackAt?: string;
}

export interface JobServiceFormFieldView {
  name: string;
  label: string;
  type: 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object';
  required: boolean;
  unit?: string;
  description?: string;
  nullable?: boolean;
}

export interface JobServiceDetailView {
  callerOrigin?: string;
  ok: true;
  service: JobServiceSummaryView;
  paused: boolean;
  revisions: JobServiceRevisionView[];
  descriptor: {
    serviceId: string;
    slug: string;
    title: string;
    description: string;
    activeRevisionId: string;
    jobDefinitionId: string;
    jobRevision: string;
    jobDefinitionSha256: string;
    dataDestinationLabel: string;
    payerDisclosure: string;
    mutableAliasDisclosed: boolean;
    aliasDisclosureNote?: string;
    mcpToolName: string;
    publicExampleFixtures: Array<{
      exampleId: string;
      title: string;
      description: string;
      input: Record<string, unknown>;
      expectedOutcomeSummary: string;
    }>;
  } | null;
  formSchema: {
    title: string;
    brief: string;
    fields: JobServiceFormFieldView[];
  } | null;
  mcpTool: { name: string; description: string } | null;
}

export interface JobServiceGrantView {
  grantId: string;
  serviceId: string;
  tenantId?: string;
  callerId: string;
  callerLabel: string;
  scopes: Array<'form' | 'mcp'>;
  actions?: Array<'form' | 'mcp' | 'read' | 'compare'>;
  audience?: string;
  expiresAt?: string;
  maxInvocations?: number;
  invocationsUsed?: number;
  rotatedFromGrantId?: string;
  revoked: boolean;
  createdAt: string;
  revokedAt?: string;
}

export interface JobServiceInvitationView {
  invitationId: string;
  serviceId: string;
  tenantId: string;
  callerId: string;
  callerLabel: string;
  actions: Array<'form' | 'mcp' | 'read' | 'compare'>;
  audience: string;
  expiresAt: string;
  maxInvocations: number;
  status: 'pending' | 'exchanged' | 'revoked' | 'expired';
  exchangedGrantId?: string;
  createdAt: string;
  exchangedAt?: string;
  revokedAt?: string;
}

export interface JobServiceCallerOriginConfigView {
  callerOrigin: string;
  tlsVerified: boolean;
  healthPath: string;
  renewalNote?: string;
  updatedBy: string;
  updatedAt: string;
}

export interface JobServiceInvocationView {
  invocationId: string;
  callerId: string;
  idempotencyKey: string;
  channel: 'form' | 'mcp' | 'probe' | 'x402';
  pinnedRevisionId: string;
  pinnedJobDefinitionSha256: string;
  status: 'in_flight' | 'committed' | 'failed' | 'paused_for_evidence' | 'reconciliation_required';
  redactedOutput?: unknown;
  checks?: Array<{ id: string; label: string; required: boolean; passed: boolean; detail: string }>;
  checksPassed: number;
  checksTotal: number;
  costUsd: number;
  costSource: string;
  failureCode?: string;
  failureReason?: string;
  startedAt: string;
  completedAt?: string;
}

export interface JobServiceComparisonView {
  comparisonId: string;
  baselineInvocationId: string;
  revisedInvocationId: string;
  assumptionSummary: string;
  winnerChanged: boolean;
  baselineSummary: string;
  revisedSummary: string;
  deltaFields: Array<{ field: string; before: unknown; after: unknown }>;
  createdAt: string;
}

export async function listJobServices(signal?: AbortSignal): Promise<{ data: JobServiceSummaryView[]; total: number }> {
  return fetchJson('/api/job-services', { signal });
}

export async function createJobServiceFromTrial(input: {
  sourceTrialId: string;
  slug?: string;
  endpointOrigin?: string;
  spendCapPerCallUsd: number;
  spendCapDailyUsd: number;
  dataDestinationLabel?: string;
}): Promise<{ ok: true; service: JobServiceSummaryView; revision: JobServiceRevisionView }> {
  return fetchJson('/api/job-services', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function getJobServiceDetail(serviceId: string, signal?: AbortSignal): Promise<JobServiceDetailView> {
  return fetchJson(`/api/job-services/${encodeURIComponent(serviceId)}`, { signal });
}

export async function validateJobService(serviceId: string, revisionId?: string): Promise<{ ok: boolean; revisionId: string; validationReport: NonNullable<JobServiceRevisionView['validationReport']> }> {
  return fetchJson(`/api/job-services/${encodeURIComponent(serviceId)}/validate`, {
    method: 'POST',
    body: JSON.stringify(revisionId ? { revisionId } : {}),
  });
}

export async function promoteJobService(serviceId: string, revisionId: string): Promise<{ ok: true; service: JobServiceSummaryView }> {
  return fetchJson(`/api/job-services/${encodeURIComponent(serviceId)}/promote`, {
    method: 'POST',
    body: JSON.stringify({ revisionId }),
  });
}

export async function pauseJobService(serviceId: string): Promise<{ ok: true; service: JobServiceSummaryView }> {
  return fetchJson(`/api/job-services/${encodeURIComponent(serviceId)}/pause`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export async function listJobServiceGrants(serviceId: string): Promise<{ data: JobServiceGrantView[] }> {
  return fetchJson(`/api/job-services/${encodeURIComponent(serviceId)}/grants`);
}

export async function createJobServiceGrant(serviceId: string, input: {
  callerId: string;
  callerLabel?: string;
  scopes: Array<'form' | 'mcp'>;
}): Promise<{ ok: true; grant: JobServiceGrantView; bearerToken: string }> {
  return fetchJson(`/api/job-services/${encodeURIComponent(serviceId)}/grants`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function revokeJobServiceGrant(serviceId: string, grantId: string): Promise<{ ok: true; grant: JobServiceGrantView }> {
  return fetchJson(`/api/job-services/${encodeURIComponent(serviceId)}/grants/${encodeURIComponent(grantId)}/revoke`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export async function rotateJobServiceGrant(serviceId: string, grantId: string): Promise<{ ok: true; grant: JobServiceGrantView; bearerToken: string }> {
  return fetchJson(`/api/job-services/${encodeURIComponent(serviceId)}/grants/${encodeURIComponent(grantId)}/rotate`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export async function getJobServiceCallerConfig(): Promise<{ ok: true; config: JobServiceCallerOriginConfigView | null; loopbackCallerOrigin: string | null }> {
  return fetchJson('/api/job-services/caller-config');
}

export async function saveJobServiceCallerConfig(input: {
  callerOrigin: string;
  tlsVerified?: boolean;
  renewalNote?: string;
}): Promise<{ ok: true; config: JobServiceCallerOriginConfigView }> {
  return fetchJson('/api/job-services/caller-config', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function listJobServiceInvitations(serviceId: string, page = 1, pageSize = 10): Promise<{
  ok: true;
  data: JobServiceInvitationView[];
  total: number;
  page: number;
  pageSize: number;
}> {
  return fetchJson(`/api/job-services/${encodeURIComponent(serviceId)}/invitations?page=${page}&pageSize=${pageSize}`);
}

export async function createJobServiceInvitation(serviceId: string, input: {
  callerId: string;
  callerLabel?: string;
  audience: string;
  expiresAt: string;
  maxInvocations: number;
  actions: Array<'form' | 'mcp' | 'read' | 'compare'>;
}): Promise<{ ok: true; invitation: JobServiceInvitationView; invitationCode: string }> {
  return fetchJson(`/api/job-services/${encodeURIComponent(serviceId)}/invitations`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function revokeJobServiceInvitation(serviceId: string, invitationId: string): Promise<{ ok: true; invitation: JobServiceInvitationView }> {
  return fetchJson(`/api/job-services/${encodeURIComponent(serviceId)}/invitations/${encodeURIComponent(invitationId)}/revoke`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export async function invokeJobService(serviceId: string, bearerToken: string, input: {
  audience?: string;
  idempotencyKey: string;
  input: Record<string, unknown>;
}): Promise<{ ok: true; idempotentReplay: boolean; invocation: JobServiceInvocationView }> {
  const res = await fetch(`/api/job-services/${encodeURIComponent(serviceId)}/invoke`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${bearerToken}`,
      ...(input.audience ? { 'X-Agent-OS-Audience': input.audience } : {}),
    },
    body: JSON.stringify({ idempotencyKey: input.idempotencyKey, input: input.input }),
  });
  const json = (await res.json()) as Record<string, unknown>;
  if (!res.ok) throw new Error(String(json.error || `Invoke failed (${res.status})`));
  return json as { ok: true; idempotentReplay: boolean; invocation: JobServiceInvocationView };
}

export async function listJobServiceInvocations(serviceId: string): Promise<{ data: JobServiceInvocationView[] }> {
  return fetchJson(`/api/job-services/${encodeURIComponent(serviceId)}/invocations`);
}

export async function listJobServiceComparisons(serviceId: string): Promise<{ data: JobServiceComparisonView[] }> {
  return fetchJson(`/api/job-services/${encodeURIComponent(serviceId)}/comparisons`);
}

export async function createJobServiceComparison(serviceId: string, input: {
  baselineInvocationId: string;
  revisedInvocationId: string;
  assumptionSummary: string;
}): Promise<{ ok: true; comparison: JobServiceComparisonView }> {
  return fetchJson(`/api/job-services/${encodeURIComponent(serviceId)}/comparisons`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export interface JobServiceMetricsView {
  serviceId: string;
  totalExternalInvocations: number;
  committedCount: number;
  pausedForEvidenceCount: number;
  failedCount: number;
  reconciliationRequiredCount: number;
  distinctInputCount: number;
  repeatUseCount: number;
  firstExternalUseAt: string | null;
  timeToFirstExternalUseMs: number | null;
  creatorInterventions: number;
  dailySpendUsd: number;
}

export async function stageJobServiceRevision(serviceId: string, input: {
  sourceTrialId: string;
}): Promise<{ ok: true; revision: JobServiceRevisionView }> {
  return fetchJson(`/api/job-services/${encodeURIComponent(serviceId)}/revisions`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function validateJobServiceRevision(serviceId: string, revisionId: string): Promise<{ ok: boolean; revisionId: string; validationReport: NonNullable<JobServiceRevisionView['validationReport']> }> {
  return fetchJson(`/api/job-services/${encodeURIComponent(serviceId)}/revisions/${encodeURIComponent(revisionId)}/validate`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export async function promoteJobServiceRevision(serviceId: string, revisionId: string): Promise<{ ok: true; service: JobServiceSummaryView }> {
  return fetchJson(`/api/job-services/${encodeURIComponent(serviceId)}/revisions/${encodeURIComponent(revisionId)}/promote`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export async function rollbackJobService(serviceId: string, targetRevisionId?: string): Promise<{ ok: true; service: JobServiceSummaryView; activeRevision: JobServiceRevisionView }> {
  return fetchJson(`/api/job-services/${encodeURIComponent(serviceId)}/rollback`, {
    method: 'POST',
    body: JSON.stringify(targetRevisionId ? { targetRevisionId } : {}),
  });
}

export async function resumeJobService(serviceId: string): Promise<{ ok: true; service: JobServiceSummaryView }> {
  return fetchJson(`/api/job-services/${encodeURIComponent(serviceId)}/resume`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export async function getJobServiceMetrics(serviceId: string): Promise<{ ok: true; metrics: JobServiceMetricsView }> {
  return fetchJson(`/api/job-services/${encodeURIComponent(serviceId)}/metrics`);
}

export async function resolveJobServiceInvocation(serviceId: string, invocationId: string, input: {
  resolution: 'mark_failed' | 'mark_aborted';
  note?: string;
}): Promise<{ ok: true; invocation: JobServiceInvocationView }> {
  return fetchJson(`/api/job-services/${encodeURIComponent(serviceId)}/invocations/${encodeURIComponent(invocationId)}/resolve`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

// ── Sprint 37.5.0 — Autonomous Agent Labor Market & Model Provenance Cards ──

export interface PaginatedResponse<T> {
  ok: boolean;
  data: T[];
  total: number;
  page: number;
  page_size: number;
}

export interface SpecialistListingView {
  specialistDid: string;
  displayName: string;
  description: string;
  payeeAddress: string;
  sellerOrigin: string;
  serviceSlug: string;
  supportedNetworks: string[];
  supportedAssetIds: string[];
  capabilities: string[];
  passportVerified: boolean;
  reputation: {
    verifiedBuyerCount: number;
    passedVerdicts: number;
    failedVerdicts: number;
    passRate: number;
    trustScore: number;
  };
  jobDefinitionRef?: { jobDefinitionId: string; revision: string; contentSha256: string };
  jobServiceRef?: { serviceId: string; activeRevision: number };
}

export interface LaborContractView {
  contractId: string;
  purchaseId: string;
  budgetId: string;
  status: string;
  termsDigest: string;
  terms: {
    principalDid: string;
    specialistDid: string;
    taskSpec: string;
    network: string;
    assetId: string;
    feeAssetId: string;
    maxBudgetAtomic: string;
    maxFeeAtomic: string;
    expiresAt: string;
    spendPolicyId: string;
    verifierContractSha256: string;
    criteriaHash: string;
    commitmentEvidenceId: string;
    settlementPath: 'immediate_x402' | 'escrow_funding';
    settlementMode: 'simulated' | 'verified_live';
  };
  spendDecisionCode?: string;
  spendDecisionReason?: string;
  paymentObservation: string;
  fulfillmentObservation: string;
  buyerAcceptanceObservation: string;
  artifactAvailabilityObservation: string;
  escrowDispositionObservation: string;
  criteriaTimingStatus?: string;
  pendingDisposition?: { kind: string };
  finalDisposition?: string;
  settlementRef?: string;
  autoRetryPaused: boolean;
  recoveryProfileId: string;
  lastRecoverySignal?: string;
  retryAfterSec?: number;
  lastObservedRef?: string;
  lastObservedAt?: string;
  lastObservationReason?: string;
  nextPermittedAction?: string;
  unresolvedAmountAtomic?: string;
  disputeReason?: string;
  updatedAt: string;
}

export interface ModelProvenanceCardView {
  summary: {
    schema: string;
    evidenceLevel?: 'local_simulation' | 'workspace_verified';
    publicRef?: string;
    cardId: string;
    generationId: string;
    modelFamily: string;
    baseModelRef: string;
    recipeKind: string;
    hardwareTarget: string;
    gpuRunVerified: boolean;
    evalSummary: {
      passRatePct: number;
      criticalRegressions: number;
      qualificationTasksPassed: number;
      qualificationTasksTotal: number;
    };
    licenseSummary: string;
    issuedAt: string;
    expiresAt: string;
  };
  summaryDigest: string;
  issuerPublicKeyPem?: string;
  pqCosignature?: { algorithm: string; nistFips: string; signedAt: string };
  publicationStatus: 'draft' | 'published' | 'withdrawn';
  publishedAt?: string;
  publishedDestination?: string;
  withdrawnAt?: string;
  withdrawalReason?: string;
}

export function listLaborMarketSpecialists(page: number, signal?: AbortSignal): Promise<PaginatedResponse<SpecialistListingView>> {
  return fetchJson('/api/v1/labor-market/specialists?page=' + page, { signal });
}

export function listLaborMarketContracts(page: number, signal?: AbortSignal): Promise<PaginatedResponse<LaborContractView>> {
  return fetchJson('/api/v1/labor-market/contracts?page=' + page, { signal });
}

export function listModelProvenanceCards(page: number, signal?: AbortSignal): Promise<PaginatedResponse<ModelProvenanceCardView>> {
  return fetchJson('/api/forge/provenance/cards?page=' + page, { signal });
}

export function registerLaborMarketCommitment(input: {
  commitmentEvidenceId: string;
  criteriaHash: string;
  verifierContractSha256: string;
  committedBy: string;
  evidenceRef: string;
}): Promise<{ ok: true; commitment: Record<string, unknown> }> {
  return fetchJson('/api/v1/labor-market/commitments', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function proposeLaborMarketHire(input: Record<string, unknown>): Promise<{ ok: boolean; contract: LaborContractView }> {
  return fetchJson('/api/v1/labor-market/hire', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function approveLaborMarketHire(
  contractId: string,
  input: { operationId: string; decisionReceipt: unknown },
): Promise<{ ok: true; contract: LaborContractView }> {
  return fetchJson(`/api/v1/labor-market/contracts/${encodeURIComponent(contractId)}/approve`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function recordLaborMarketFunding(
  contractId: string,
  input: {
    operationId: string;
    outcome: 'pending_finality' | 'confirmed' | 'uncertain' | 'confirmed_absent' | 'failed';
    lockRef?: string;
    txHash?: string;
    finalizedAt?: string;
  },
): Promise<{ ok: true; contract: LaborContractView }> {
  return fetchJson(`/api/v1/labor-market/contracts/${encodeURIComponent(contractId)}/fund`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function verifyAndSettleLaborContract(
  contractId: string,
  input: {
    operationId: string;
    deliverableSha256?: string;
    deliverableWorkspaceDir?: string;
    verifyActiveWorkspace?: boolean;
    deliverableBase64?: string;
    evidenceBundleId?: string;
    verifierAttestation?: unknown;
    deliveredAt?: string;
  },
): Promise<{ ok: true; contract: LaborContractView }> {
  return fetchJson(`/api/v1/labor-market/contracts/${encodeURIComponent(contractId)}/verify-and-settle`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function openLaborContractDispute(
  contractId: string,
  input: {
    operationId: string;
    reason: string;
    evidenceBundleSha256: string;
    decisionReceipt: unknown;
  },
): Promise<{ ok: true; contract: LaborContractView }> {
  return fetchJson(`/api/v1/labor-market/contracts/${encodeURIComponent(contractId)}/dispute`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function resolveLaborContractDispute(
  contractId: string,
  input: {
    operationId: string;
    decision: 'refund_buyer' | 'release_seller' | 'partial_settlement';
    sellerSharePct: number;
    evidenceBundleSha256: string;
    resolutionDigest: string;
    authorityReceipts: unknown[];
  },
): Promise<{ ok: true; contract: LaborContractView }> {
  return fetchJson(`/api/v1/labor-market/contracts/${encodeURIComponent(contractId)}/resolve-dispute`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function sendLaborContractRecoverySignal(
  contractId: string,
  input: {
    operationId?: string;
    httpStatus: 409 | 503 | 202;
    errorCode?: 'operation_in_flight' | 'payment_unresolved';
    reconciliationRequired?: boolean;
    retryAfterSec?: number;
  },
): Promise<{ ok: true; contract: LaborContractView }> {
  return fetchJson(`/api/v1/labor-market/contracts/${encodeURIComponent(contractId)}/recovery-signal`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function previewModelProvenanceCard(input: Record<string, unknown>): Promise<{ ok: true; summary: ModelProvenanceCardView['summary']; summaryDigest: string; privateFieldsExcluded: string[] }> {
  return fetchJson('/api/forge/provenance/preview', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function signModelProvenanceCardApi(input: { workspaceAgentId?: string; summary: ModelProvenanceCardView['summary']; decisionReceipt: unknown }): Promise<{ ok: true; card: ModelProvenanceCardView }> {
  return fetchJson('/api/forge/provenance/sign', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function publishModelProvenanceCardApi(cardId: string, input: { publicationReceipt: unknown; destination?: string; workspaceAgentId?: string }): Promise<{ ok: true; card: ModelProvenanceCardView; storeCacheVersion?: number }> {
  return fetchJson(`/api/forge/provenance/${encodeURIComponent(cardId)}/publish`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function withdrawModelProvenanceCardApi(cardId: string, input: { withdrawalReceipt: unknown; reason: string }): Promise<{ ok: true; card: ModelProvenanceCardView; storeCacheVersion?: number }> {
  return fetchJson(`/api/forge/provenance/${encodeURIComponent(cardId)}/withdraw`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export type DesktopWorkspaceId =
  | 'home'
  | 'agents'
  | 'teams'
  | 'work'
  | 'learning'
  | 'services'
  | 'marketplace'
  | 'wallet'
  | 'approvals'
  | 'advanced'
  | 'settings';

export interface DesktopPreferences {
  theme: 'system' | 'dark' | 'light';
  preferredStartWorkspace: DesktopWorkspaceId;
  reducedMotion: boolean;
  largeType: boolean;
  highContrast: boolean;
  firstLaunchCompleted: boolean;
  activeModelMode: 'sample' | 'local' | 'provider';
}

export const DEFAULT_DESKTOP_PREFERENCES: DesktopPreferences = {
  theme: 'dark',
  preferredStartWorkspace: 'home',
  reducedMotion: false,
  largeType: false,
  highContrast: false,
  firstLaunchCompleted: false,
  activeModelMode: 'sample',
};

export async function loadWorkbenchPreferences(signal?: AbortSignal): Promise<DesktopPreferences> {
  const res = await fetchJson<{ ok: boolean; preferences?: Partial<DesktopPreferences> }>('/api/workbench/preferences', { signal });
  return { ...DEFAULT_DESKTOP_PREFERENCES, ...(res.preferences ?? {}) };
}

export async function saveWorkbenchPreferences(
  patch: Partial<DesktopPreferences>,
): Promise<DesktopPreferences> {
  const res = await fetchJson<{ ok: boolean; preferences?: Partial<DesktopPreferences> }>('/api/workbench/preferences', {
    method: 'PUT',
    body: JSON.stringify(patch),
  });
  return { ...DEFAULT_DESKTOP_PREFERENCES, ...(res.preferences ?? patch) };
}

export function verifyModelProvenanceCardApi(input: { card: ModelProvenanceCardView; rejectWithdrawn?: boolean }): Promise<{
  ok: boolean;
  valid: boolean;
  pqVerified: boolean;
  issuerPinned?: boolean;
  evidenceLevel?: string;
  publicationStatus?: string;
  issuerPublicKeyPem?: string;
  expiresAt?: string;
  withdrawnAt?: string;
  code?: string;
  reason?: string;
}> {
  return fetchJson('/api/forge/provenance/verify', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export interface PublicPrCheckResponse {
  ok: boolean;
  code?: string;
  error?: string;
  guidance?: string;
  subject_id?: string;
  pr_url?: string;
  cached?: boolean;
  authenticated?: boolean;
  rate_limit?: { remaining: number | null; reset_at: string | null };
  observed_at: string;
  reconciled?: {
    status: string;
    blocking_code: string | null;
    blocking_reasons: string[];
    current_head_sha: string | null;
    merged_sha: string | null;
    freshness: string;
    observed_at: string | null;
    answers: {
      what_changed: string;
      what_is_blocking: string;
      next_step_cost_or_disclosure: string;
      what_can_i_do_now: string;
    };
  };
}

export function checkPublicPrApi(prUrl: string): Promise<PublicPrCheckResponse> {
  return fetchJson<PublicPrCheckResponse>('/api/workbench/event-history/check-pr', {
    method: 'POST',
    body: JSON.stringify({ pr_url: prUrl }),
  });
}

export type DecisionValueFreshness = 'reported' | 'estimated' | 'stale' | 'unavailable';

export interface DecisionTaggedMetricView<T> {
  value: T | null;
  freshness: DecisionValueFreshness;
  source: string;
  observed_at: string | null;
  stale_after_ms: number | null;
  age_ms: number | null;
  note?: string;
}

export interface CanonicalDecisionSummaryView {
  schema_version: '1.0';
  surface: 'desktop' | 'hosted' | 'cli' | 'tray';
  observed_at: string;
  evaluated_at: string;
  needs_decision: {
    count: number;
    items: Array<{
      decision_id: string;
      kind: string;
      title: string;
      summary: string;
      project_id?: string | null;
      request_id?: string | null;
      target_view: 'approvals' | 'projects' | 'work' | 'wallet';
      action_label: string;
      action_path: string;
      requested_at: string;
      estimated_cost_usd?: number | null;
    }>;
  };
  still_moving: {
    active_count: number;
    stalled_count: number;
    runs: Array<{
      run_id: string;
      title: string;
      execution_mode: string;
      status: string;
      last_confirmed_event: string;
      last_confirmed_at: string | null;
      last_heartbeat_at: string | null;
      heartbeat_only_note: string;
      quiet_ms: number | null;
      stalled: boolean;
      recovery_action: string;
      reconciliation_required: boolean;
    }>;
  };
  spend_and_quota: {
    confirmed_spend_usd: DecisionTaggedMetricView<number>;
    reserved_spend_usd: DecisionTaggedMetricView<number>;
    provider_quotas: Array<{
      provider_id: string;
      label: string;
      limit_status: DecisionTaggedMetricView<string>;
      remaining: DecisionTaggedMetricView<number>;
      reset_at: DecisionTaggedMetricView<string>;
    }>;
    gpu_thermal: DecisionTaggedMetricView<string>;
  };
  safety_controls: {
    background_paused: boolean;
    emergency_pause_available: true;
    wallet_mode: string;
    wallet_automatic_spend_usd: number;
    wallet_label: string;
    reconciliation_required_count: number;
    reconciliation_items: Array<{ id: string; summary: string; external_action_note: string }>;
  };
}

export async function fetchWorkbenchDecisionSummary(
  signal?: AbortSignal,
): Promise<CanonicalDecisionSummaryView | null> {
  try {
    const res = await fetchJson<{ ok: boolean; summary?: CanonicalDecisionSummaryView }>(
      '/api/workbench/decision-summary',
      { signal },
    );
    return res.summary ?? null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Phase 56 — Live Process Flow Canvas (`agent-os/process-flow/v1`)
// ---------------------------------------------------------------------------

export type ProcessFlowStateView =
  | 'waiting_for_user'
  | 'done_to_review'
  | 'working'
  | 'idle'
  | 'fenced_or_stale';

export type ProcessFlowStreamFreshnessView = 'live' | 'stale' | 'offline' | 'replay';
export type ProcessFlowQuickActionView = 'mark_seen' | 'answer' | 'review_and_approve' | 'open_diff';
export type ProcessFlowBlockerKindView = 'permission' | 'answer' | 'review' | 'reconciliation' | null;
export type ProcessFlowEdgeSemanticKindView = 'delegation' | 'fan_out' | 'review_gate';

export interface ProcessFlowMetricView<T> {
  value: T | null;
  freshness: 'reported' | 'estimated' | 'stale' | 'unavailable';
  source: string;
  observedAt: string | null;
  ageMs: number | null;
  staleAfterMs: number | null;
}

export interface ProcessFlowCoordinatorView {
  id: string;
  projectId: string;
  agentId: string | null;
  modelLabel: string | null;
  effortLabel: string | null;
  workspaceTag: string;
  state: ProcessFlowStateView;
  elapsedMs: number | null;
  observedAt: string | null;
  label: string;
  privateScope: boolean;
  column: 0;
}

export interface ProcessFlowChildClusterView {
  count: number;
  nodeIds: string[];
  state: ProcessFlowStateView;
}

export interface ProcessFlowNodeView {
  id: string;
  projectId: string;
  agentId: string | null;
  modelLabel: string | null;
  effortLabel: string | null;
  workspaceTag: string;
  state: ProcessFlowStateView;
  elapsedMs: number | null;
  observedAt: string | null;
  parentId: string;
  coordinatorId: string;
  column: 1 | 2;
  operationId: string | null;
  threadId: string | null;
  title: string;
  statusLabel: string;
  completedAt: string | null;
  revisionDigest: string;
  requestId: string | null;
  blockerKind: ProcessFlowBlockerKindView;
  blockerLabel: string | null;
  seenByOperator: boolean;
  quickActions: ProcessFlowQuickActionView[];
  childCluster?: ProcessFlowChildClusterView;
  provenance: 'live_observed' | 'replay_fixture';
}

export interface ProcessFlowEdgeView {
  id: string;
  fromId: string;
  toId: string;
  state: ProcessFlowStateView;
  semanticKind: ProcessFlowEdgeSemanticKindView;
}

export interface ProcessFlowQuotaWindowView {
  windowLabel: string;
  remaining: ProcessFlowMetricView<number>;
  usedPct: ProcessFlowMetricView<number>;
  resetsAt: ProcessFlowMetricView<string>;
}

export interface ProcessFlowQuotaProviderView {
  providerId: string;
  label: string;
  windows: ProcessFlowQuotaWindowView[];
}

export interface ProcessFlowSnapshotView {
  schemaVersion: 'agent-os/process-flow/v1';
  generatedAt: string;
  observedAt: string | null;
  streamFreshness: ProcessFlowStreamFreshnessView;
  summary: {
    waitingForYou: number;
    toReview: number;
    working: number;
    idle: number;
    fencedOrStale: number;
  };
  coordinators: ProcessFlowCoordinatorView[];
  nodes: ProcessFlowNodeView[];
  edges: ProcessFlowEdgeView[];
  quotaBar: ProcessFlowQuotaProviderView[];
  spend: {
    confirmedUsd: ProcessFlowMetricView<number>;
    reservedUsd: ProcessFlowMetricView<number>;
  };
}

export function isValidProcessFlowSnapshotView(raw: unknown): raw is ProcessFlowSnapshotView {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const s = raw as Record<string, unknown>;
  if (s.schemaVersion !== 'agent-os/process-flow/v1') return false;
  if (typeof s.generatedAt !== 'string') return false;
  if (!['live', 'stale', 'offline', 'replay'].includes(String(s.streamFreshness))) return false;
  if (!s.summary || typeof s.summary !== 'object' || Array.isArray(s.summary)) return false;
  const sum = s.summary as Record<string, unknown>;
  for (const k of ['waitingForYou', 'toReview', 'working', 'idle', 'fencedOrStale']) {
    if (typeof sum[k] !== 'number' || !Number.isInteger(sum[k]) || (sum[k] as number) < 0) return false;
  }
  if (!Array.isArray(s.coordinators) || !Array.isArray(s.nodes) || !Array.isArray(s.edges) || !Array.isArray(s.quotaBar)) {
    return false;
  }
  if (!s.spend || typeof s.spend !== 'object' || Array.isArray(s.spend)) return false;
  return true;
}

export async function fetchWorkbenchProcessFlow(signal?: AbortSignal): Promise<ProcessFlowSnapshotView> {
  const raw = await fetchJson<unknown>('/api/workbench/process-flow', { signal });
  if (!isValidProcessFlowSnapshotView(raw)) {
    throw new Error('Incompatible process flow snapshot received from Desktop server.');
  }
  return raw;
}

export interface ProcessFlowReviewView {
  operationId: string;
  threadId: string;
  assignmentRevision: number;
  assigneeId: string;
  outputDigest: string | null;
  selectionDigest: string | null;
  testedTree: string | null;
}

export async function fetchProcessFlowReview(node: ProcessFlowNodeView) {
  const result = await fetchJson<{ nodeId: string; revisionDigest: string; review: ProcessFlowReviewView | null }>(
    `/api/workbench/process-flow/nodes/${encodeURIComponent(node.id)}/actions`,
    { signal: AbortSignal.timeout(12000), cache: 'no-store' },
  );
  if (result.nodeId !== node.id || result.revisionDigest !== node.revisionDigest ||
      !result.review || result.review.operationId !== node.operationId || result.review.threadId !== node.threadId) {
    throw new Error('This assignment changed. Refresh and open the current selection.');
  }
  return result.review;
}

export interface ProcessFlowActionView {
  kind: 'answer' | 'review_and_approve';
  requestId: string;
  title: string;
  category: string;
  taskId: string;
  termsDigest: string | null;
  estimatedCostUsd: number | null;
}

export async function fetchProcessFlowActions(node: ProcessFlowNodeView, kind: ProcessFlowActionView['kind']) {
  const result = await fetchJson<{ nodeId: string; revisionDigest: string; items: ProcessFlowActionView[] }>(
    `/api/workbench/process-flow/nodes/${encodeURIComponent(node.id)}/actions`,
    { signal: AbortSignal.timeout(12000), cache: 'no-store' },
  );
  const items = result.items?.filter((item) => item.kind === kind && item.requestId);
  if (result.nodeId !== node.id || result.revisionDigest !== node.revisionDigest || !items?.length) {
    throw new Error('The available requests changed. Refresh and select the request again.');
  }
  return items;
}

export async function markWorkbenchProcessFlowNodeSeen(
  nodeId: string,
  revisionDigest: string,
): Promise<{ nodeId: string; revisionDigest: string; seenAt: string }> {
  return fetchJson<{ nodeId: string; revisionDigest: string; seenAt: string }>(
    `/api/workbench/process-flow/nodes/${encodeURIComponent(nodeId)}/seen`,
    {
      method: 'POST',
      body: JSON.stringify({ revisionDigest }),
    },
  );
}

export interface ProcessFlowClarificationReplyResult {
  requestId: string;
  replyId: string;
  answeredAt: string;
}

export async function answerWorkbenchProjectRequest(
  projectId: string,
  requestId: string,
  payload: {
    threadId: string;
    revisionDigest: string;
    answer: string;
    clientRequestId: string;
  },
): Promise<ProcessFlowClarificationReplyResult> {
  return fetchJson<ProcessFlowClarificationReplyResult>(
    `/api/workbench/projects/${encodeURIComponent(projectId)}/requests/${encodeURIComponent(requestId)}/answer`,
    {
      method: 'POST',
      body: JSON.stringify({
        threadId: payload.threadId,
        revisionDigest: payload.revisionDigest,
        answer: payload.answer,
        clientRequestId: payload.clientRequestId,
      }),
    },
  );
}

export interface ProcessFlowTriageResult {
  request: {
    request_id: string;
    status: string;
    decided_at?: string;
    decided_by?: string;
  };
  resumedOperationId: string | null;
}

export async function triageWorkbenchProjectRequest(
  projectId: string,
  requestId: string,
  payload: {
    decision: 'approved' | 'rejected' | 'deferred';
    decision_receipt?: unknown;
    notes?: string;
    expected_thread_id?: string;
    expected_revision_digest?: string;
  },
): Promise<ProcessFlowTriageResult> {
  const raw = await fetchJson<{
    ok?: boolean;
    request: ProcessFlowTriageResult['request'];
    resumedOperationId?: string | null;
    resumed_operation_id?: string | null;
  }>(
    `/api/workbench/projects/${encodeURIComponent(projectId)}/requests/${encodeURIComponent(requestId)}/triage`,
    {
      method: 'POST',
      body: JSON.stringify({
        actor_kind: 'human',
        decision: payload.decision,
        ...(payload.decision_receipt !== undefined ? { decision_receipt: payload.decision_receipt } : {}),
        ...(payload.notes ? { notes: payload.notes } : {}),
        ...(payload.expected_thread_id ? { expected_thread_id: payload.expected_thread_id } : {}),
        ...(payload.expected_revision_digest ? { expected_revision_digest: payload.expected_revision_digest } : {}),
      }),
    },
  );
  return {
    request: raw.request,
    resumedOperationId: raw.resumedOperationId ?? raw.resumed_operation_id ?? null,
  };
}

export interface ProcessFlowStreamFrame {
  seq: number;
  scopeId: string;
  reason: string;
  observedAt: string;
}

export async function subscribeWorkbenchProcessFlowStream(
  handlers: {
    onConnected?: (frame: ProcessFlowStreamFrame) => void;
    onInvalidate?: (frame: ProcessFlowStreamFrame) => void;
    onAccessChanged?: (frame: ProcessFlowStreamFrame | null) => void;
    onDisconnect?: (reason: string) => void;
  },
  signal: AbortSignal,
): Promise<void> {
  const streamUrl = '/api/workbench/process-flow/stream';
  let res: Response;
  try {
    res = await fetch(streamUrl, {
      method: 'GET',
      credentials: 'same-origin',
      headers: {
        Accept: 'text/event-stream',
        ...operatorHeaders(streamUrl),
      },
      signal,
    });
  } catch (err) {
    if (signal.aborted) return;
    handlers.onDisconnect?.(err instanceof Error ? err.message : 'stream_connect_failed');
    return;
  }

  if (signal.aborted) return;
  if (res.status === 401 || res.status === 403) {
    handlers.onAccessChanged?.(null);
    return;
  }
  if (!res.ok || !res.body) {
    handlers.onDisconnect?.(`HTTP ${res.status}`);
    return;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const dispatchBlock = (block: string) => {
    const lines = block.split(/\r?\n/);
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const line of lines) {
      if (!line || line.startsWith(':')) continue; // Keepalive comments never advance state.
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trim());
      }
    }
    if (dataLines.length === 0) return;
    let parsed: ProcessFlowStreamFrame | null = null;
    try {
      const obj = JSON.parse(dataLines.join('\n')) as Partial<ProcessFlowStreamFrame>;
      if (
        obj &&
        typeof obj === 'object' &&
        typeof obj.seq === 'number' &&
        typeof obj.scopeId === 'string' &&
        typeof obj.reason === 'string'
      ) {
        parsed = {
          seq: obj.seq,
          scopeId: obj.scopeId,
          reason: obj.reason,
          observedAt: typeof obj.observedAt === 'string' ? obj.observedAt : '',
        };
      }
    } catch {
      return;
    }
    if (!parsed) return;
    if (eventName === 'access_changed' || parsed.reason === 'access_changed') {
      handlers.onAccessChanged?.(parsed);
    } else if (eventName === 'connected') {
      handlers.onConnected?.(parsed);
    } else {
      handlers.onInvalidate?.(parsed);
    }
  };

  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let sepIdx = buffer.indexOf('\n\n');
      while (sepIdx >= 0) {
        const block = buffer.slice(0, sepIdx);
        buffer = buffer.slice(sepIdx + 2);
        dispatchBlock(block);
        sepIdx = buffer.indexOf('\n\n');
      }
    }
    if (!signal.aborted) {
      handlers.onDisconnect?.('stream_ended');
    }
  } catch (err) {
    if (!signal.aborted) {
      handlers.onDisconnect?.(err instanceof Error ? err.message : 'stream_read_error');
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // ignore
    }
  }
}

export interface WorkbenchPhase58SlotView {
  slotId: string;
  nodeId: string;
  transport: string;
  status: 'idle' | 'busy' | 'quiescing' | 'quarantined';
  actorId: string | null;
  leaseEpoch: number | null;
  assignedAt: string | null;
  quarantineReason: string | null;
  cleanupCount: number;
  quarantineCount: number;
}

export interface WorkbenchPhase58StatusView {
  ok: true;
  surface: 'desktop';
  schemaVersion: string;
  replayKind: 'live_measured_multiplexer';
  capacitySharingOnly: true;
  storeIsolatedFromCheckout: boolean;
  localOnlyDefault: boolean;
  evaluatedAt: string;
  maxActiveSlots: number;
  activeLeaseCount: number;
  peakSimultaneousLeases: number;
  totalActors: number;
  runningActors: number;
  hibernatedActors: number;
  queuedActors: number;
  completedActors: number;
  actorToSlotRatio: number;
  cleanupFailures: number;
  quarantinedSlotCount: number;
  fencedLeaseCount: number;
  totalWaitMs: number;
  totalCheckpointMs: number;
  slots: WorkbenchPhase58SlotView[];
  recentMigrations?: { fromNodeId: string; toNodeId: string }[];
}

export async function fetchWorkbenchPhase58Status(): Promise<WorkbenchPhase58StatusView> {
  return fetchJson<WorkbenchPhase58StatusView>('/api/workbench/phase58/status');
}

export interface WorkbenchPhase59ComparisonEntry {
  protocol: 'hierarchical' | 'peer_to_peer' | 'adversarial_debate' | 'self_organizing';
  runId: string;
  executionMode: 'scripted_offline_fixture' | 'live_model_run';
  outcome: string;
  winnerOptionId: string | null;
  validDistinctVotes: number;
  quorumRequired: number;
  dissentCount: number;
  messageCount: number;
  refusalCount: number;
  spentCostMicroUsd: number;
  logRootHash: string;
  roundTupleDigest: string;
}

export interface WorkbenchPhase59ComparisonReport {
  schemaVersion: string;
  executionMode: 'scripted_offline_fixture';
  question: string;
  evidenceRevision: string;
  identicalInputsDigest: string;
  costUsd: number;
  defaultSpendMode: string;
  authorityBoundary: string;
  busMessagesNeverCountAsVotes: true;
  results: WorkbenchPhase59ComparisonEntry[];
  generatedAt: string;
}

export interface WorkbenchPhase59StatusView {
  ok: true;
  surface: 'desktop';
  storeIsolatedFromCheckout: boolean;
  defaultSpendMode: string;
  busMessagesNeverCountAsVotes: true;
  authorityBoundary: string;
  supportedProtocols: string[];
  runCount: number;
  runs: Array<{
    runId: string;
    name: string;
    protocol: string;
    executionMode: 'scripted_offline_fixture' | 'live_model_run';
    evidenceRevision: string;
    currentRoundNumber: number;
    rounds: Array<{ votes: Array<{ optionId: string }>; tuple: { quorum: number };
      finalized: { outcome: string; dissent: unknown[] } | null }>;
    busSnapshot: {
      recentFlow: Array<{ seq: number; roundNumber: number; senderAgentId: string; channelId: string; recipientCount: number }>;
      budgets: { maxRunMessages: number; maxMeteredCostMicroUsd: number };
      messageCount: number;
      refusalCount: number;
      spentCostMicroUsd: number;
      hasUncertainReservations: boolean;
    };
  }>;
  lastComparison: WorkbenchPhase59ComparisonReport | null;
}

export async function fetchWorkbenchPhase59Status(): Promise<WorkbenchPhase59StatusView> {
  return fetchJson<WorkbenchPhase59StatusView>('/api/workbench/phase59/status');
}

export async function runWorkbenchPhase59Comparison(): Promise<{ ok: true; report: WorkbenchPhase59ComparisonReport }> {
  return fetchJson<{ ok: true; report: WorkbenchPhase59ComparisonReport }>('/api/workbench/phase59/compare', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
}

// ── Phase 60 (`v8.5.0`, `V9-18`, `V9-19`) — Unified Local Inference Compositor ──

export interface WorkbenchPhase60EngineView {
  lastTurn?: {
    route: 'direct' | 'verified' | 'rollback' | 'draft_unavailable';
    firstVerifiedTokenMs: number;
    draftGenerationMs: number | null;
    sampledRssBytes: number;
    tokensPerSec: number | null;
  } | null;
  id: string;
  family: 'ollama' | 'lmstudio' | 'llamacpp' | 'vllm' | 'sglang' | 'mlx' | 'unsloth';
  baseUrl: string;
  authorizationState: 'discovered_untrusted' | 'enrolled_authorized' | 'draining' | 'revoked';
  health: 'healthy' | 'degraded' | 'draining' | 'offline' | 'unprobed';
  models: string[];
  prefixKvAdapterStatus: 'supported' | 'exact_prefix_fallback' | 'unsupported';
  lastLatencyMs: number | null;
  lastError: string | null;
}

export interface WorkbenchPhase60MeasuredTupleView {
  tupleId: string;
  evidenceClass: 'ci_fixture' | 'native_candidate' | 'owner_hardware';
  platform: string;
  arch: string;
  engineId: string;
  model: string;
  draftGenerationMs: number | null;
  firstVerifiedTokenMs: number;
  tokensPerSec: number;
  peakRssBytes: number;
  gpuMemoryStatus: 'measured' | 'unavailable';
  peakVramMb: number | null;
  rollbackCount: number;
  sharedMemoryCountedOnce: true;
  noUniversalChipClaim: true;
}

export interface WorkbenchPhase60BenchmarkSummaryView {
  ranAt: string;
  evidenceClass: 'ci_fixture';
  noUniversalChipClaim: true;
  sharedMemoryCountedOnce: true;
  draftRollbackVerified: boolean;
  crossTenantIsolationVerified: boolean;
  prefixMismatchVerified: boolean;
  measuredTuples: WorkbenchPhase60MeasuredTupleView[];
}

export interface WorkbenchPhase60StatusView {
  gatewayConnected: boolean;
  ok: true;
  schemaVersion: string;
  observedAt: string;
  bindHost: string;
  bindPort: number;
  loopbackOnly: boolean;
  lanExposureEnabled: boolean;
  defaultSpendUsd: number;
  localOnlyCloudFailover: boolean;
  noUniversalChipClaim: true;
  sharedMemoryCountedOnce: true;
  supportedEngines: WorkbenchPhase60EngineView[];
  counters: {
    requestsTotal: number;
    requestsSucceeded: number;
    failoversBeforeStream: number;
    midStreamInterruptionsNoRetry: number;
    cancelledRequests: number;
    timeoutsNoRetry: number;
    rejectedUnsupportedCapabilities: number;
    rejectedAuthOrScope: number;
    rejectedLocalOnlyOutages: number;
  };
  measuredTuples: WorkbenchPhase60MeasuredTupleView[];
  unsupportedAdapters: Array<{
    adapterId: string;
    engineFamily: string;
    status: 'unsupported';
    reason: string;
  }>;
  untestedDevices: Array<{
    deviceLabel: string;
    status: 'untested';
    reason: string;
  }>;
  lastBenchmark: WorkbenchPhase60BenchmarkSummaryView | null;
}

export function compositorLabel(status: WorkbenchPhase60StatusView): string {
  if (!status.gatewayConnected) return 'Gateway disconnected';
  const enrolled = status.supportedEngines.filter(e => e.authorizationState === 'enrolled_authorized');
  const healthy = enrolled.filter(e => e.health === 'healthy');
  const engines = enrolled.map(e => `${e.id} ${e.health}`).join(', ');
  return `${status.bindHost}:${status.bindPort} · ${healthy.length}/${enrolled.length} healthy${engines ? ' · ' + engines : ''}`;
}

export async function fetchWorkbenchPhase60Status(): Promise<WorkbenchPhase60StatusView> {
  return fetchJson<WorkbenchPhase60StatusView>('/api/workbench/phase60/status');
}

export async function triggerWorkbenchPhase60Discover(): Promise<WorkbenchPhase60StatusView> {
  return fetchJson<WorkbenchPhase60StatusView>('/api/workbench/phase60/discover', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
}

export async function runWorkbenchPhase60TieredBenchmark(): Promise<{
  ok: true;
  benchmark: WorkbenchPhase60BenchmarkSummaryView;
  status: WorkbenchPhase60StatusView;
}> {
  return fetchJson('/api/workbench/phase60/benchmark-tiered', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
}
