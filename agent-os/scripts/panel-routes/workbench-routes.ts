// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Local Panel HTTP routes for Sprint 37.1.0 (PRs 2 & 3 of 3):
 * - Worktree Threads, Read-Only Review, Exact Hunk Selection, Receipt-Bound PRs
 *   (threads persist; each is either a `dedicated` Git worktree or the `shared` project
 *   directory, chosen explicitly; a dedicated thread whose worktree is gone answers
 *   `409 WORKBENCH_WORKTREE_MISSING` instead of falling back to the project directory)
 * - Durable publication recovery: `GET /api/workbench/threads/:id/publications` lists unfinished
 *   operations with their plan and approved terms; `POST .../operations/:opId/resume` continues one
 *   from its checkpoint (fresh approval only over the same termsDigest); `.../acknowledge` hands a
 *   pushed one to the operator for a manual PR; `.../abandon` discards one
 *   that never reached the remote.
 * - Thread and publication routes: loopback Host/Origin guard, `403 WORKBENCH_HOSTED_DENIED` on
 *   hosted surfaces, `400 WORKBENCH_INVALID_JSON` / `413 WORKBENCH_BODY_TOO_LARGE`, unknown fields
 *   `400 WORKBENCH_INVALID_REQUEST`; errors are JSON `{ ok: false, error, code }`.
 * - Shared Execution Policy Grants (`/api/workbench/execution-grants`)
 * - Unified Local MCP & CLI Gateway (`/api/mcp-gateway/*`)
 * - Scoped Loopback PTY Sessions (`/api/pty/sessions`)
 * - Revocable Per-Thread Companion Grants (`/api/workbench/threads/:id/companion-*`)
 */

import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  CompanionThreadGrantStore,
  DELIVERY_TRACKS,
  DeliveryWorkflowError,
  DeliveryWorkflowStore,
  checkedThreadMarkup, DesktopProjectStore,
  EventHistoryStore,
  ExecutionPolicyError,
  ExecutionPolicyStore,
  ProcessFlowSeenStore,
  ProjectContextSearchIndex,
  ThreadWorkbenchManager,
  buildBrownfieldInception,
  buildCanonicalDecisionSummary,
  computeWorkflowPlanApprovalTermsDigest,
  formatTrayDecisionPayload,
  isThreadBossMode,
  isValidDeliveryTrack,
  type ActiveRunInput,
  type CompanionThreadScope,
  type DecisionReceipt,
  type DeliveryTrackId,
  type DeliveryWorkUnit,
  type DeliveryWorkflowRecord,
  type ExecutionAction,
  type ExecutionSurface,
  type PendingDecisionItem,
  type ProcessFlowStreamFreshness,
  type ProjectRecord,
  type ProviderQuotaInput,
  type RetrospectiveProposal,
  type TaggedMetricInput,
  type ThreadBossMode,
  type ThreadTeamPresetProvenance,
  type UnitExecutionEvidence,
  type VerifiedCiCheckEvidence,
  type VerifiedPrEvidence,
  type VerifiedTestRunEvidence,
  type WorkbenchPermissionMode,
  type WorkbenchThread,
  type WorkbenchWorkspaceMode,
  type WorkflowExecutionLifecycleState,
} from '@agent-os-protocol/protocol-core';
import { ProjectForgeController } from '@agent-os/forge';
import {
  McpGatewayError,
  applyMcpGatewaySync,
  listMcpGatewayBackups,
  listMcpGatewayClients,
  previewMcpGatewaySync,
  restoreMcpGatewayBackup,
  type McpGatewayClientId,
  type McpGatewayLocationOptions,
  type McpGatewayServerSpec,
} from '@agent-os/adapters';
import {
  buildDefaultSandboxPolicy,
  enforceMonotonicSandboxPolicy,
  explainSandboxExecution,
  isValidSandboxProfile,
  loadSandboxPolicyFile,
  SandboxPolicyError,
  type CliSandboxProfile,
  type SandboxOperatorException,
  type SandboxPolicySpec,
} from '@agent-os/local-sandbox';
import {
  createTaskWorktree,
  inspectTaskWorktree,
  removeTaskWorktree,
  resolveTaskWorktreePath,
  WorktreeSafetyError,
  WORKTREE_ERROR_CODES,
} from '../../../packages/relay/src/worktree-manager.js';
import {
  WorkbenchPublicationCoordinator,
  WorkbenchPublishError,
  inspectWorktreeForSelection,
  toPublicOperation,
  type WorkbenchPrProvider,
} from '../../../packages/relay/src/workbench-publisher.js';
import { ScopedPtyManager } from '../../../packages/relay/src/scoped-pty-manager.js';
import type { PanelRouteContext } from './types.js';
import { refuseWithoutOperator, type OperatorRequestCheck } from './operator-auth.js';
import { paused as desktopPaused } from './desktop-execution.js';
import { resolveProjectEditor } from './project-editor-profile.js';
import { handleDesktopProjectRoutes } from './desktop-project-routes.js';
import { handleDesktopCollaborationRoutes } from './desktop-collaboration-routes.js';
import { handleDesktopEventHistoryRoutes } from './event-history-routes.js';
import { handleDesktopMachinesEnvironmentsRoutes } from './machines-environments-routes.js';
import { handleDesktopPhase54FlowRoutes } from './phase54-flow-routes.js';
import { handleDesktopPhase55ProofRoutes } from './phase55-proof-routes.js';
import { handleDesktopPhase62ProofRoutes } from './phase62-proof-routes.js';
import {
  DesktopProcessFlowStreamHub,
  handleDesktopProcessFlowRoutes,
  type DesktopCoordinatorObservation,
} from './process-flow-routes.js';

const defaultDesktopProcessFlowHubs = new WeakMap<DesktopProjectStore, DesktopProcessFlowStreamHub>();

function resolveDesktopProcessFlowStreamHub(
  deps: WorkbenchRouteDeps,
): DesktopProcessFlowStreamHub | undefined {
  if (deps.processFlowStreamHub) return deps.processFlowStreamHub;
  if (!deps.projectStore) return undefined;
  let hub = defaultDesktopProcessFlowHubs.get(deps.projectStore);
  if (!hub) {
    hub = new DesktopProcessFlowStreamHub();
    defaultDesktopProcessFlowHubs.set(deps.projectStore, hub);
  }
  return hub;
}

export interface WorkbenchRouteDeps {
  manager: ThreadWorkbenchManager;
  publisher: WorkbenchPublicationCoordinator;
  /** Phase 47 WP-A: Transactional CAS Desktop Project Store (`desktop-projects.json`). */
  projectStore?: DesktopProjectStore;
  /** Phase 48 Sprint 48.0.1: Restart-durable revision-pinned Event History store. */
  eventHistoryStore?: EventHistoryStore;
  eventHistoryFetch?: typeof fetch;
  eventHistoryGithubApiBaseUrl?: string;
  eventHistoryGetGithubToken?: () => Promise<string | null>;
  projectDraftRuntime?: import('./desktop-project-execution.js').ProjectDraftRuntime;
  /** Phase 47 WP-C: Scoped `project:<id>` lexical context index + controlled local Forge pipeline. */
  projectContextIndex?: ProjectContextSearchIndex;
  projectForgeController?: ProjectForgeController;
  policyStore?: ExecutionPolicyStore;
  companionGrants?: CompanionThreadGrantStore;
  ptyManager?: ScopedPtyManager;
  getSurface?: () => ExecutionSurface;
  getActiveWorkspaceDir: () => string;
  /** Stdio MCP server the gateway registers in each client (absolute command + args). */
  getMcpGatewayServer?: () => McpGatewayServerSpec;
  /** Panel state directory for gateway backups (never inside the workspace). */
  mcpGatewayStateDir?: string;
  mcpGatewayLocations?: McpGatewayLocationOptions;
  prProvider?: WorkbenchPrProvider;
  /** Phase 45 (T14): Agent SRE + monotonic policy gate for mutating MCP gateway & PTY session creation. */
  authorizeSreExecution?: (input: {
    action: string;
    actionKind: 'dispatch' | 'mutate' | 'tool_exec' | 'tool_write';
    toolName?: string;
    targetPath?: string;
    threadId?: string;
    phase?: 'new' | 'queued' | 'in_flight';
    executionRef?: string;
  }) => { allowed: boolean; status: number; code?: string; reason: string };
  onEvent?: (type: string, payload: Record<string, unknown>) => void;
  /**
   * Human-operator factor (Sprint 37.4.0 fix wave): issuing an execution grant (PTY write, CLI config
   * apply, companion steer) raises permissions, so it needs the paired operator session; absent →
   * fails closed (403). Revoking a grant stays open (narrowing).
   */
  operator?: OperatorRequestCheck;
  /** Authoritative trusted signer public keys resolved strictly from Desktop policy/env (NEVER caller body). */
  getTrustedSignerKeys?: () => string[];
  /** Authenticated Desktop operator identity resolved strictly from local authority (NEVER caller body). */
  getOperatorIdentity?: () => string;
  /** Optional persistence callback writing an accepted sanitized retrospective once into Living Memory. */
  persistRetrospectiveMemory?: (workflow: DeliveryWorkflowRecord, proposal: RetrospectiveProposal) => string;
  /** Required Desktop runtime dispatcher starting real agent execution for Construction fan-out units. */
  dispatchWorkflowUnit?: (ctx: {
    workflow: DeliveryWorkflowRecord;
    unit: DeliveryWorkUnit;
    idempotencyKey: string;
    linkedThreadId: string;
    linkedSprintCardId: string;
    worktreeBranch?: string;
    worktreePath?: string;
    permissionMode?: string;
  }) => Promise<{
    linkedRunId: string;
    executionState?: WorkflowExecutionLifecycleState;
    executorId?: string;
    executorWorkspacePath?: string;
  }>;
  /** Required authoritative run-status inspector for Desktop workflow runs started via `dispatchWorkflowUnit`. */
  getWorkflowRunStatus?: (runId: string) => {
    runId: string;
    workflowId: string;
    unitId: string;
    planRevision: number;
    linkedThreadId: string;
    linkedSprintCardId: string;
    expectedWorkspacePath: string;
    executorWorkspacePath: string;
    executorPermissionVerified: boolean;
    executorId?: string;
    status: WorkflowExecutionLifecycleState;
    error?: string;
    outputDigest?: string;
  } | undefined;
  /** Optional authoritative Desktop Operations Gate verifier (runs/inspects real test/CI/PR evidence for exact commitSha). */
  verifyDesktopOperationsEvidence?: (ctx: {
    workspaceDir: string;
    workflow: DeliveryWorkflowRecord;
    targetCommitSha: string;
    prUrl?: string;
  }) => Promise<{
    testRuns: VerifiedTestRunEvidence[];
    ciCheck: VerifiedCiCheckEvidence | null;
    prStatus: VerifiedPrEvidence | null;
  }>;
  /** Optional clock seam for deterministic testing. */
  nowMs?: () => number;
  /** Optional background-agents pause state getter for canonical decision summary. */
  getBackgroundPaused?: () => boolean;
  /** Optional spend/quota/thermal telemetry hook for canonical decision summary. */
  getDecisionSpendAndQuotas?: () => {
    confirmedSpendUsd?: TaggedMetricInput<number>;
    reservedSpendUsd?: TaggedMetricInput<number>;
    providerQuotas?: ProviderQuotaInput[];
    gpuThermal?: TaggedMetricInput<string>;
    stalledThresholdMs?: number;
  };
  /** Phase 56 / Sprint 56.0.1 — Out-of-checkout private atomic store for personal `Mark seen` markers. */
  processFlowSeenStore?: ProcessFlowSeenStore;
  /** Phase 56 / Sprint 56.0.3 — Authenticated scoped SSE invalidation hub for Process Flow. */
  processFlowStreamHub?: DesktopProcessFlowStreamHub;
  getProcessFlowStreamState?: (workspaceDir: string) => {
    freshness?: ProcessFlowStreamFreshness;
    disconnected?: boolean;
    observedAt?: string | null;
    staleThresholdMs?: number;
  };
  getProcessFlowCoordinatorObservation?: (
    workspaceDir: string,
    project: ProjectRecord,
  ) => DesktopCoordinatorObservation | null;
}

const VALID_MODES = new Set<WorkbenchPermissionMode>([
  'supervised',
  'auto-accept-edits',
  'policy-auto',
  'full-access',
]);

/** Targets and the actions each one may be granted. `*` is never issued over HTTP. */
const GRANTABLE_ACTIONS: Record<string, ReadonlySet<ExecutionAction>> = {
  pty: new Set<ExecutionAction>(['pty:attach', 'pty:write']),
  'mcp-gateway': new Set<ExecutionAction>(['cli-config:preview', 'cli-config:apply', 'cli-config:restore']),
  companion: new Set<ExecutionAction>(['companion:view', 'companion:steer']),
};

function samePath(a: string, b: string): boolean {
  const norm = (p: string) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
  return norm(a) === norm(b);
}

/**
 * Local execution is pinned to the Panel's active workspace. A request may restate it
 * (`workspaceDir`), but naming any other directory is refused rather than honoured.
 */
function pinnedWorkspace(requested: unknown, active: string): string {
  if (typeof requested === 'string' && requested.trim() && !samePath(requested.trim(), active)) {
    throw new ExecutionPolicyError(403, 'SCOPE_MISMATCH', 'Requests are limited to the Panel\'s active workspace.');
  }
  return active;
}

export const WORKBENCH_ROUTE_ERROR_CODES = {
  HOSTED_DENIED: 'WORKBENCH_HOSTED_DENIED',
  INVALID_JSON: 'WORKBENCH_INVALID_JSON',
  BODY_TOO_LARGE: 'WORKBENCH_BODY_TOO_LARGE',
  INVALID_REQUEST: 'WORKBENCH_INVALID_REQUEST',
  THREAD_NOT_FOUND: 'THREAD_NOT_FOUND',
  /** A dedicated thread's worktree directory is gone; recreate it or convert the thread to shared. */
  WORKTREE_MISSING: 'WORKBENCH_WORKTREE_MISSING',
  WORKTREE_PRESENT: 'WORKBENCH_WORKTREE_PRESENT',
  WORKTREE_CREATE_FAILED: 'WORKBENCH_WORKTREE_CREATE_FAILED',
  /** The worktree folder exists with content that is not this repository's worktree; nothing is touched. */
  WORKTREE_PATH_OCCUPIED: 'WORKBENCH_WORKTREE_PATH_OCCUPIED',
  NOT_A_GIT_REPO: 'WORKBENCH_NOT_A_GIT_REPO',
  PROJECT_MISSING: 'WORKBENCH_PROJECT_MISSING',
} as const;

/** The pseudo-thread for the Panel's active workspace (always the shared project directory). */
export const ACTIVE_WORKSPACE_THREAD_ID = 'active-workspace';

class WorkbenchHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

function invalid(message: string): never {
  throw new WorkbenchHttpError(400, WORKBENCH_ROUTE_ERROR_CODES.INVALID_REQUEST, message);
}

const execFileAsync = promisify(execFile);

interface GitRepoProbe {
  isRepo: boolean;
  hasHead: boolean;
  branch: string | null;
  headSha: string | null;
}

async function gitOut(cwd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      windowsHide: true,
      timeout: 15_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    return stdout.trim();
  } catch {
    return null;
  }
}

function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Is `dir` inside a Git work tree, and does it have a commit a worktree can branch from? */
async function probeGitRepo(dir: string): Promise<GitRepoProbe> {
  if (!isDirectory(dir)) return { isRepo: false, hasHead: false, branch: null, headSha: null };
  const inside = await gitOut(dir, ['rev-parse', '--is-inside-work-tree']);
  if (inside !== 'true') return { isRepo: false, hasHead: false, branch: null, headSha: null };
  const headSha = await gitOut(dir, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  const branch = headSha
    ? await gitOut(dir, ['rev-parse', '--abbrev-ref', 'HEAD'])
    : await gitOut(dir, ['symbolic-ref', '--short', 'HEAD']);
  return { isRepo: true, hasHead: Boolean(headSha), branch: branch || null, headSha: headSha || null };
}

/** A dedicated worktree is present when its directory still carries the `.git` link file. */
function dedicatedWorktreePresent(thread: WorkbenchThread): boolean {
  return thread.workspaceMode === 'dedicated' && existsSync(join(thread.worktreePath, '.git'));
}

/** Thread as served over HTTP: the stored record plus whether its workspace exists right now. */
function threadView(thread: WorkbenchThread): WorkbenchThread & { worktreeAvailable: boolean } {
  return {
    ...thread,
    worktreeAvailable: thread.workspaceMode === 'shared' ? isDirectory(thread.projectDir) : dedicatedWorktreePresent(thread),
  };
}

function worktreeMissing(thread: WorkbenchThread): WorkbenchHttpError {
  return new WorkbenchHttpError(
    409,
    WORKBENCH_ROUTE_ERROR_CODES.WORKTREE_MISSING,
    `The dedicated worktree for thread "${thread.title}" is missing (${thread.worktreePath}). Recreate it, or convert the thread to the shared project directory.`,
    {
      threadId: thread.threadId,
      worktreePath: thread.worktreePath,
      branch: thread.branch,
      recovery: ['recreate-worktree', 'convert-to-shared'],
    },
  );
}

/**
 * The directory a thread reviews and publishes from. Never falls back: an unknown thread is a 404,
 * a dedicated thread without its worktree is a 409 with recovery choices.
 */
function resolveThreadWorkspace(threadId: string, manager: ThreadWorkbenchManager, activeWorkspaceDir: string): string {
  if (threadId === ACTIVE_WORKSPACE_THREAD_ID) return activeWorkspaceDir;
  const thread = manager.getThread(threadId);
  if (!thread) {
    throw new WorkbenchHttpError(404, WORKBENCH_ROUTE_ERROR_CODES.THREAD_NOT_FOUND, `Unknown thread "${threadId}".`);
  }
  if (thread.workspaceMode === 'shared') {
    if (!isDirectory(thread.projectDir)) {
      throw new WorkbenchHttpError(409, WORKBENCH_ROUTE_ERROR_CODES.PROJECT_MISSING, `The project directory of thread "${thread.title}" is missing.`, { threadId });
    }
    return thread.projectDir;
  }
  if (!dedicatedWorktreePresent(thread)) throw worktreeMissing(thread);
  return thread.worktreePath;
}

function requireThread(manager: ThreadWorkbenchManager, threadId: string): WorkbenchThread {
  const thread = manager.getThread(threadId);
  if (!thread) throw new WorkbenchHttpError(404, WORKBENCH_ROUTE_ERROR_CODES.THREAD_NOT_FOUND, `Unknown thread "${threadId}".`);
  return thread;
}

/** Parse a JSON object body, honouring the parseBody sentinels and refusing unknown fields. */
async function readStrictBody(ctx: PanelRouteContext, allowed: readonly string[]): Promise<Record<string, unknown>> {
  const body = (await ctx.parseBody(ctx.req)) as unknown;
  if (!body || typeof body !== 'object' || Array.isArray(body)) invalid('Request body must be a JSON object.');
  const rec = body as Record<string, unknown>;
  if (rec.__invalid_json === true) throw new WorkbenchHttpError(400, WORKBENCH_ROUTE_ERROR_CODES.INVALID_JSON, 'Request body is not valid JSON.');
  if (rec.__body_too_large === true) throw new WorkbenchHttpError(413, WORKBENCH_ROUTE_ERROR_CODES.BODY_TOO_LARGE, 'Request body is too large.');
  if (rec.__read_error === true) throw new WorkbenchHttpError(400, WORKBENCH_ROUTE_ERROR_CODES.INVALID_JSON, 'Request body could not be read.');
  const unknown = Object.keys(rec).filter((k) => !allowed.includes(k));
  if (unknown.length > 0) invalid(`Unknown field(s): ${unknown.slice(0, 5).join(', ')}.`);
  return rec;
}

function optString(body: Record<string, unknown>, field: string, max = 500): string | undefined {
  const v = body[field];
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || v.length > max) invalid(`${field} must be a string of at most ${max} characters.`);
  return v.trim();
}

function reqString(body: Record<string, unknown>, field: string, max = 500): string {
  const v = optString(body, field, max);
  if (!v) invalid(`Missing required field: ${field}.`);
  return v;
}

function optStringArray(body: Record<string, unknown>, field: string, maxItems = 2_000): string[] {
  const v = body[field];
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > maxItems || v.some((x) => typeof x !== 'string' || x.length > 4_096)) {
    invalid(`${field} must be an array of strings.`);
  }
  return v as string[];
}

function optBoolean(body: Record<string, unknown>, field: string): boolean | undefined {
  const v = body[field];
  if (v === undefined) return undefined;
  if (typeof v !== 'boolean') invalid(`${field} must be a boolean.`);
  return v;
}

function optReceipt(body: Record<string, unknown>, field = 'decisionReceipt'): DecisionReceipt | undefined {
  const v = body[field];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'object' || Array.isArray(v)) invalid(`${field} must be a signed DecisionReceipt object.`);
  return v as DecisionReceipt;
}

function sendRouteError(ctx: PanelRouteContext, err: unknown): void {
  if (err instanceof WorkbenchHttpError || err instanceof WorkbenchPublishError) {
    ctx.sendJson(ctx.res, { ok: false, ...err.details, code: err.code, error: err.message }, err.status, ctx.req);
    return;
  }
  if (err instanceof ExecutionPolicyError || err instanceof McpGatewayError) {
    ctx.sendJson(ctx.res, { ok: false, code: err.code, error: err.message }, err.status, ctx.req);
    return;
  }
  const msg = err instanceof Error ? err.message : String(err);
  const codeMatch = msg.match(/^([A-Z][A-Z0-9_]{2,}):/);
  const status = msg.includes('THREAD_NOT_FOUND') ? 404
    : msg.includes('CONFLICT') || msg.includes('THREAD_ARCHIVED') ? 409
    : msg.includes('GOVERNANCE_RECEIPT') || msg.includes('FORBIDDEN') || msg.includes('DENIED') ? 403
    : 400;
  ctx.sendJson(ctx.res, { ok: false, error: msg, ...(codeMatch ? { code: codeMatch[1] } : {}) }, status, ctx.req);
}

/**
 * Create (or re-attach) the dedicated worktree for `threadId`. For a new thread a failure leaves
 * nothing behind (worktree, branch); when recreating, the thread's branch and its commits are kept.
 * A folder that already exists at the worktree path and is not this repository's worktree is refused
 * with a 409 and never modified. Cleanup after a failure only touches what this call created, and
 * only through `removeTaskWorktree` (registered, clean worktrees; never a recursive delete).
 */
async function createDedicatedWorktree(
  projectDir: string,
  threadId: string,
  opts: { newThread: boolean },
): Promise<{ branch: string; worktreePath: string }> {
  const wtPath = resolveTaskWorktreePath(projectDir, threadId);
  const existedBefore = existsSync(wtPath);
  try {
    const wt = await createTaskWorktree(projectDir, threadId, 'workbench');
    return { branch: wt.branch, worktreePath: wt.worktreePath };
  } catch (err) {
    if (err instanceof WorktreeSafetyError && err.code === WORKTREE_ERROR_CODES.PATH_OCCUPIED) {
      throw new WorkbenchHttpError(409, WORKBENCH_ROUTE_ERROR_CODES.WORKTREE_PATH_OCCUPIED, err.message, {
        threadId,
        worktreePath: err.worktreePath,
        recovery: opts.newThread ? [] : ['convert-to-shared'],
      });
    }
    if (!existedBefore) {
      await removeTaskWorktree(projectDir, threadId, { deleteBranch: opts.newThread }).catch(() => undefined);
    }
    if (opts.newThread) await gitOut(projectDir, ['branch', '-D', `agent/workbench/${threadId}`]);
    const detail = err instanceof Error ? err.message.split('\n')[0].slice(0, 300) : String(err);
    throw new WorkbenchHttpError(500, WORKBENCH_ROUTE_ERROR_CODES.WORKTREE_CREATE_FAILED, `Could not create the dedicated worktree: ${detail}`);
  }
}

const THREAD_CREATE_FIELDS = [
  'title',
  'projectDir',
  'provider',
  'model',
  'permissionMode',
  'workspaceMode',
  'createWorktree',
  'assignedAgents',
  'teamPresetId',
  'bossMode',
  'bossAgentId',
  'lobbyRoomId',
  'linkedPhaseId',
  'linkedSprintId',
] as const;

function resolveLocalPresetProvenance(presetId: string): ThreadTeamPresetProvenance | null {
  const candidates = [join(process.cwd(), 'agent-os', 'sub-agents', 'presets.json')];
  const file = candidates.find((p) => existsSync(p));
  if (!file) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Record<string, { name?: string; description?: string; agents?: string[] }>;
    const entry = parsed[presetId];
    if (!entry) return null;
    const agents = Array.isArray(entry.agents) ? [...new Set(entry.agents.map((a) => String(a).trim()).filter(Boolean))] : [];
    const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : presetId;
    const description = typeof entry.description === 'string' ? entry.description.trim() : '';
    const revision = createHash('sha256')
      .update(JSON.stringify({ preset_id: presetId, name, description, agents }))
      .digest('hex');
    return {
      preset_id: presetId,
      preset_name: name,
      preset_revision: revision,
      expanded_members: agents,
      applied_at: new Date().toISOString(),
      applied_by: 'local-operator',
    };
  } catch {
    return null;
  }
}

async function probeBinaryAvailable(bin: string): Promise<boolean> {
  const cmd = process.platform === 'win32' ? 'where' : 'which';
  try {
    await execFileAsync(cmd, [bin], { timeout: 2_500, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

async function listDesktopRuntimeProfiles() {
  const [hasAgy, hasGemini, hasClaude, hasCodex] = await Promise.all([
    probeBinaryAvailable('agy'),
    probeBinaryAvailable('gemini'),
    probeBinaryAvailable('claude'),
    probeBinaryAvailable('codex'),
  ]);
  const hasMetaKey = Boolean(process.env.META_API_KEY?.trim() || process.env.MODEL_API_KEY?.trim());
  const hasXaiKey = Boolean(process.env.XAI_API_KEY?.trim());
  const hasGeminiKey = Boolean(process.env.GEMINI_API_KEY?.trim());
  const hasAnthropicKey = Boolean(process.env.ANTHROPIC_API_KEY?.trim() || process.env.ANTHROPIC_AUTH_TOKEN?.trim());
  const hasOpenAiKey = Boolean(process.env.OPENAI_API_KEY?.trim());
  return [
    {
      id: 'antigravity-agy',
      provider_id: 'antigravity-agy',
      label: 'Google Antigravity (agy / ACP · Gemini 4 Neon)',
      runtimeKind: 'local-acp',
      runtime_kind: 'local-acp',
      auth_mode: hasAgy ? 'antigravity-account (entitled-plan)' : 'unavailable (not configured)',
      billingMode: 'antigravity-account (entitled-plan)',
      billing_mode: 'antigravity-account (entitled-plan · Pro/Ultra/Workspace Team/PAYG/Enterprise)',
      model_id: 'gemini-4-neon',
      models: ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'orchestrator'],
      discovery_source: 'local-probe',
      data_boundary: 'local-device-only',
      quota_status: hasAgy ? 'ready' : 'unavailable',
      hosted_supported: false,
      desktop_supported: true,
      status: hasAgy ? 'connected' : 'unavailable',
      detail: hasAgy
        ? 'Official agy / agy acp binary detected on Desktop. Reuses your local Antigravity account entitlement; never silently falls back to legacy gemini-cli or metered GEMINI_API_KEY.'
        : 'Official agy binary not detected in PATH. Desktop-only (unavailable in Hosted Web Panel); never silently falls back to legacy gemini-cli or GEMINI_API_KEY.',
      zeroSilentBillingSwitch: true,
    },
    {
      id: 'acp',
      provider_id: 'acp',
      label: 'Generic ACP (Agent Client Protocol)',
      runtimeKind: 'local-acp',
      runtime_kind: 'local-acp',
      auth_mode: 'host-managed',
      billingMode: 'host-managed',
      billing_mode: 'host-managed',
      model_id: 'acp-host-default',
      models: ['acp-host-default'],
      discovery_source: 'local-probe',
      data_boundary: 'local-device-only',
      quota_status: 'ready',
      hosted_supported: false,
      desktop_supported: true,
      status: 'ready',
      detail: 'JSON-RPC 2.0 stdio ACP adapter ready for any local ACP-compliant client or server harness (distinct from specialized antigravity-agy).',
      zeroSilentBillingSwitch: true,
    },
    {
      id: 'claude-cli',
      provider_id: 'claude-cli',
      label: 'Claude Code CLI',
      runtimeKind: 'local-cli',
      runtime_kind: 'local-cli',
      auth_mode: hasClaude ? 'cli-account-session (plan-managed)' : 'unavailable (not configured)',
      billingMode: 'cli-account-session (plan-managed)',
      billing_mode: 'cli-account-session (plan-managed)',
      model_id: 'claude-sonnet-4-6',
      models: ['claude-sonnet-4-6', 'claude-opus-4-6', 'claude-haiku-4-5'],
      discovery_source: 'local-probe',
      data_boundary: 'local-device-only',
      quota_status: hasClaude ? 'ready' : 'unavailable',
      hosted_supported: false,
      desktop_supported: true,
      status: hasClaude ? 'connected' : 'unavailable',
      detail: hasClaude ? 'Local claude CLI detected; uses your own claude login session (never silently switches to ANTHROPIC_API_KEY).' : 'claude CLI binary not detected in PATH (Desktop-only).',
      zeroSilentBillingSwitch: true,
    },
    {
      id: 'codex-cli',
      provider_id: 'codex-cli',
      label: 'OpenAI Codex CLI',
      runtimeKind: 'local-cli',
      runtime_kind: 'local-cli',
      auth_mode: hasCodex ? 'cli-account-session (plan-managed)' : 'unavailable (not configured)',
      billingMode: 'cli-account-session (plan-managed)',
      billing_mode: 'cli-account-session (plan-managed)',
      model_id: 'gpt-5',
      models: ['gpt-5', 'o3'],
      discovery_source: 'local-probe',
      data_boundary: 'local-device-only',
      quota_status: hasCodex ? 'ready' : 'unavailable',
      hosted_supported: false,
      desktop_supported: true,
      status: hasCodex ? 'connected' : 'unavailable',
      detail: hasCodex ? 'Local codex CLI detected; uses your own codex login session (never silently switches to OPENAI_API_KEY).' : 'codex CLI binary not detected in PATH (Desktop-only).',
      zeroSilentBillingSwitch: true,
    },
    {
      id: 'gemini-cli',
      provider_id: 'gemini-cli',
      label: 'Gemini CLI (Legacy)',
      runtimeKind: 'local-cli-legacy',
      runtime_kind: 'local-cli-legacy',
      auth_mode: hasGemini ? 'cli-account-session (plan-managed)' : 'unavailable (not configured)',
      billingMode: 'cli-account-session (plan-managed)',
      billing_mode: 'cli-account-session (plan-managed)',
      model_id: 'gemini-2.5-pro',
      models: ['gemini-2.5-pro', 'gemini-2.5-flash'],
      discovery_source: 'local-probe',
      data_boundary: 'local-device-only',
      quota_status: hasGemini ? 'ready' : 'unavailable',
      hosted_supported: false,
      desktop_supported: true,
      status: hasGemini ? 'connected' : 'unavailable',
      detail: hasGemini ? 'Local legacy gemini CLI detected; kept explicitly separate from Antigravity agy/ACP and metered GEMINI_API_KEY.' : 'Legacy gemini CLI binary not detected in PATH (Desktop-only).',
      zeroSilentBillingSwitch: true,
    },
    {
      id: 'meta-muse-compatible',
      provider_id: 'meta-muse-compatible',
      label: 'Meta Muse Standard API (api.meta.ai)',
      runtimeKind: 'api',
      runtime_kind: 'api',
      auth_mode: hasMetaKey ? 'byok-api-key (metered)' : 'unavailable (not configured)',
      billingMode: 'byok-api-key (metered)',
      billing_mode: 'byok-api-key (metered)',
      model_id: 'muse-spark-1.3',
      models: ['muse-wonder-1.0', 'muse-spark-1.3', 'muse-ember-1.1'],
      discovery_source: 'curated-fallback',
      data_boundary: 'external-provider-api (api.meta.ai)',
      quota_status: hasMetaKey ? 'ready' : 'auth-required',
      hosted_supported: true,
      desktop_supported: true,
      status: hasMetaKey ? 'connected' : 'ready',
      detail: 'Official Meta Model API Standard (META_API_KEY / MODEL_API_KEY). Fail-closed api.meta.ai guard; live /v1/models wins over curated Standard fallback.',
      zeroSilentBillingSwitch: true,
    },
    {
      id: 'xai-compatible',
      provider_id: 'xai-compatible',
      label: 'xAI / Grok API (api.x.ai)',
      runtimeKind: 'api',
      runtime_kind: 'api',
      auth_mode: hasXaiKey ? 'byok-api-key (metered)' : 'unavailable (not configured)',
      billingMode: 'byok-api-key (metered)',
      billing_mode: 'byok-api-key (metered)',
      model_id: 'grok-4',
      models: ['grok-4', 'grok-3', 'grok-3-mini'],
      discovery_source: 'curated-fallback',
      data_boundary: 'external-provider-api (api.x.ai)',
      quota_status: hasXaiKey ? 'ready' : 'auth-required',
      hosted_supported: true,
      desktop_supported: true,
      status: hasXaiKey ? 'connected' : 'ready',
      detail: 'Official xAI / Grok API (XAI_API_KEY). Fail-closed api.x.ai guard; live /v1/models wins over verified curated fallback.',
      zeroSilentBillingSwitch: true,
    },
    {
      id: 'api',
      provider_id: 'api',
      label: 'BYOK Cloud API (Anthropic / OpenAI / Gemini Developer)',
      runtimeKind: 'api',
      runtime_kind: 'api',
      auth_mode: (hasAnthropicKey || hasOpenAiKey || hasGeminiKey) ? 'byok-api-key (metered)' : 'unavailable (not configured)',
      billingMode: 'byok-api-key (metered)',
      billing_mode: 'byok-api-key (metered)',
      model_id: hasAnthropicKey ? 'claude-sonnet-4-6' : hasOpenAiKey ? 'gpt-4o' : 'gemini-2.5-flash',
      models: ['claude-sonnet-4-6', 'gpt-4o', 'gemini-2.5-flash'],
      discovery_source: 'curated-fallback',
      data_boundary: 'external-provider-api (configured-provider)',
      quota_status: (hasAnthropicKey || hasOpenAiKey || hasGeminiKey) ? 'ready' : 'auth-required',
      hosted_supported: true,
      desktop_supported: true,
      status: (hasAnthropicKey || hasOpenAiKey || hasGeminiKey) ? 'connected' : 'ready',
      detail: 'Uses explicitly configured BYOK API keys; never auto-invoked by local ($0) or CLI/Antigravity profiles.',
      zeroSilentBillingSwitch: true,
    },
    {
      id: 'local-offline',
      provider_id: 'local-offline',
      label: 'Local Offline LLM (Ollama / LM Studio / Unsloth)',
      runtimeKind: 'local-offline',
      runtime_kind: 'local-offline',
      auth_mode: 'local-offline ($0)',
      billingMode: 'local-offline ($0)',
      billing_mode: 'local-offline ($0)',
      model_id: 'local-model',
      models: ['local-model'],
      discovery_source: 'local-probe',
      data_boundary: 'local-device-only',
      quota_status: 'ready',
      hosted_supported: false,
      desktop_supported: true,
      status: 'ready',
      detail: '$0 loopback inference on your device; strictly refuses cloud failover even when cloud API keys are present.',
      zeroSilentBillingSwitch: true,
    },
  ];
}

export async function handleWorkbenchRoutes(
  ctx: PanelRouteContext,
  deps: WorkbenchRouteDeps,
): Promise<boolean> {
  const { req, res, url, path, method, parseBody, sendJson, isAllowedLocalMutation, matchRoute } = ctx;
  const isWorkbenchRoute = path.startsWith('/api/workbench/') && path !== '/api/workbench/capabilities';
  const isGatewayRoute = path.startsWith('/api/mcp-gateway/');
  const isPtyRoute = path.startsWith('/api/pty/');
  if (!isWorkbenchRoute && !isGatewayRoute && !isPtyRoute) {
    return false;
  }

  const surface: ExecutionSurface = deps.getSurface?.() ?? 'local';

  // Reads here expose diffs, session ids and grant ids, so they get the same loopback Host /
  // Origin check as mutations (blocks DNS-rebinding pages from reading them).
  if (!isAllowedLocalMutation(req)) {
    sendJson(res, { error: 'Cross-origin requests are blocked on the local Panel.', code: 'WORKBENCH_LOOPBACK_REQUIRED' }, 403, req);
    return true;
  }

  // Threads, projects, workflows, worktrees and publication touch the local filesystem and Git remotes.
  const isThreadRoute = path === '/api/workbench/workspace'
    || path === '/api/workbench/workflows'
    || path.startsWith('/api/workbench/workflows/')
    || path === '/api/workbench/projects'
    || path.startsWith('/api/workbench/projects/')
    || path === '/api/workbench/process-flow'
    || path.startsWith('/api/workbench/process-flow/')
    || path === '/api/workbench/decision-summary'
    || path.startsWith('/api/workbench/phase54/')
    || path.startsWith('/api/workbench/phase55/')
    || path.startsWith('/api/workbench/collaboration/')
    || path.startsWith('/api/workbench/event-history/')
    || ((path === '/api/workbench/threads' || path.startsWith('/api/workbench/threads/')) && !/\/companion-[a-z]+(?:\/|$)/.test(path));
  if (isThreadRoute && surface === 'hosted') {
    sendJson(res, { ok: false, error: 'Workbench threads and publication are local-only and disabled on hosted surfaces.', code: WORKBENCH_ROUTE_ERROR_CODES.HOSTED_DENIED }, 403, req);
    return true;
  }

  // ── Phase 56 / Sprint 56.0.1 — Desktop Process Flow Read & Personal `Mark seen` Routes ──
  if (
    (path === '/api/workbench/process-flow' || path.startsWith('/api/workbench/process-flow/')) &&
    deps.projectStore &&
    deps.processFlowSeenStore
  ) {
    if (
      await handleDesktopProcessFlowRoutes(ctx, {
        projectStore: deps.projectStore,
        threadManager: deps.manager,
        seenStore: deps.processFlowSeenStore,
        getActiveWorkspaceDir: deps.getActiveWorkspaceDir,
        operator: deps.operator,
        getOperatorIdentity: deps.getOperatorIdentity,
        nowMs: deps.nowMs,
        getStreamState: deps.getProcessFlowStreamState,
        getCoordinatorObservation: deps.getProcessFlowCoordinatorObservation,
        getDecisionSpendAndQuotas: deps.getDecisionSpendAndQuotas,
        streamHub: resolveDesktopProcessFlowStreamHub(deps),
        onEvent: deps.onEvent,
      })
    ) {
      return true;
    }
  }

  // ── Phase 48 / Sprint 48.0.4 — Canonical Decision Summary (`GET /api/workbench/decision-summary`) ──
  if (path === '/api/workbench/decision-summary' && method === 'GET') {
    const workspaceDir = deps.getActiveWorkspaceDir();
    const nowMs = deps.nowMs?.() ?? Date.now();
    const telemetry = deps.getDecisionSpendAndQuotas?.();
    const projectInputs = deps.projectStore?.getWorkspaceDecisionInputs(workspaceDir);

    const pendingDecisions: PendingDecisionItem[] = (projectInputs?.pendingRequests ?? []).map((reqItem) => {
      const kind: PendingDecisionItem['kind'] =
        reqItem.category === 'scope_change'
          ? 'scope'
          : reqItem.category === 'pr_review' || reqItem.category === 'merge_readiness'
            ? 'review'
            : 'approval';
      return {
        decision_id: reqItem.request_id,
        kind,
        title: reqItem.title,
        summary: reqItem.description,
        project_id: reqItem.project_id,
        operation_id: reqItem.operation_id ?? null,
        request_id: reqItem.request_id,
        target_view: 'projects',
        action_label: 'Review in Projects',
        action_path: `/workbench/?workspace=work&project=${encodeURIComponent(reqItem.project_id)}`,
        requested_at: reqItem.created_at,
        estimated_cost_usd: null,
      };
    });

    const activeRuns: ActiveRunInput[] = (projectInputs?.activeOutbox ?? []).map((op) => ({
      run_id: op.runtime_session_id || op.operation_id,
      title: `${op.work_unit_id} (${op.assignee_agent_id})`,
      project_id: op.project_id,
      operation_id: op.operation_id,
      execution_mode: op.execution_mode || 'draft_proposal',
      status: op.status,
      last_confirmed_event: op.evidence?.summary
        ? `Report: ${op.evidence.summary}`
        : op.workbench_publish_op_id
          ? 'Draft PR publish intent recorded'
          : op.runtime_session_id
            ? `Running in ${op.execution_mode || 'draft_proposal'}`
            : `Assigned (${op.status})`,
      last_confirmed_at: op.evidence?.reported_at || op.updated_at || op.created_at,
      last_heartbeat_at: op.updated_at || null,
      stalled_threshold_ms: telemetry?.stalledThresholdMs,
      reconciliation_required: Boolean(op.reconciliation_required),
    }));

    const reconciliationItems = (projectInputs?.reconciliationOutbox ?? []).map((op) => ({
      id: op.operation_id,
      summary: `Work unit ${op.work_unit_id} has an in-flight external action requiring reconciliation.`,
      external_action_note:
        'Local state rollback never reverses external actions such as completed payments or public GitHub PRs.',
    }));

    const confirmedSpendUsd: TaggedMetricInput<number> = telemetry?.confirmedSpendUsd ?? {
      value: projectInputs?.latestSpendObservedAt ? projectInputs.confirmedSpendUsd : null,
      freshness: 'estimated',
      source: 'desktop-project-store',
      observed_at: projectInputs?.latestSpendObservedAt ?? null,
    };
    const reservedSpendUsd: TaggedMetricInput<number> = telemetry?.reservedSpendUsd ?? {
      value: projectInputs?.latestSpendObservedAt ? projectInputs.reservedSpendUsd : null,
      freshness: 'estimated',
      source: 'desktop-project-store',
      observed_at: projectInputs?.latestSpendObservedAt ?? null,
    };

    const summary = buildCanonicalDecisionSummary({
      surface: 'desktop',
      nowMs,
      backgroundPaused: deps.getBackgroundPaused?.() ?? (deps.projectDraftRuntime ? desktopPaused(deps.projectDraftRuntime.stateDir) : false),
      walletMode: 'browse_only_zero',
      walletAutomaticSpendUsd: 0,
      pendingDecisions,
      activeRuns,
      confirmedSpendUsd,
      reservedSpendUsd,
      providerQuotas: telemetry?.providerQuotas ?? [],
      gpuThermal: telemetry?.gpuThermal,
      reconciliationItems,
    });

    sendJson(res, { ok: true, summary, tray: formatTrayDecisionPayload(summary) }, 200, req);
    return true;
  }

  // ── Phase 51 / Sprint 51.0.3 — Unified Machines & Environments (`/api/workbench/machines-environments*`) ──
  if (path === '/api/workbench/machines-environments' || path.startsWith('/api/workbench/machines-environments/')) {
    const machinesStateDir = deps.mcpGatewayStateDir ?? deps.projectDraftRuntime?.stateDir;
    if (machinesStateDir) {
      if (
        await handleDesktopMachinesEnvironmentsRoutes(ctx, {
          stateDir: machinesStateDir,
          getActiveWorkspaceDir: deps.getActiveWorkspaceDir,
          projectStore: deps.projectStore,
          operator: deps.operator,
          getOperatorIdentity: deps.getOperatorIdentity,
          onEvent: deps.onEvent,
        })
      ) {
        return true;
      }
    }
  }

  // ── Phase 54 / Sprint 54.0.3 — Daily-Driver Flow Routes (`/api/workbench/phase54/*`) ──
  if (path.startsWith('/api/workbench/phase54/')) {
    const phase54StateDir = deps.mcpGatewayStateDir ?? deps.projectDraftRuntime?.stateDir;
    if (phase54StateDir) {
      if (
        await handleDesktopPhase54FlowRoutes(ctx, {
          stateDir: phase54StateDir,
          projectStore: deps.projectStore,
          getActiveWorkspaceDir: deps.getActiveWorkspaceDir,
          operator: deps.operator,
          getOperatorIdentity: deps.getOperatorIdentity,
        })
      ) {
        return true;
      }
    }
  }

  // ── Phase 55 / Sprint 55.0.3 — Proof Pack v2 & Three-Supplier Comparison Routes (`/api/workbench/phase55/*`) ──
  if (path.startsWith('/api/workbench/phase55/')) {
    if (
      await handleDesktopPhase55ProofRoutes(ctx, {
        getActiveWorkspaceDir: deps.getActiveWorkspaceDir,
        operator: deps.operator,
        getOperatorIdentity: deps.getOperatorIdentity,
      })
    ) {
      return true;
    }
  }

  // ── Phase 62 / Sprint 62.0.3 — Proof Pack v3 Read-Only Route (`/api/workbench/phase62/*`) ──
  if (path.startsWith('/api/workbench/phase62/')) {
    if (
      await handleDesktopPhase62ProofRoutes(ctx, {
        getActiveWorkspaceDir: deps.getActiveWorkspaceDir,
        operator: deps.operator,
        getOperatorIdentity: deps.getOperatorIdentity,
      })
    ) {
      return true;
    }
  }

  // ── Phase 48 / Sprint 48.0.1 — Desktop Event History, Offline #827 Replay & Public PR Check ──
  if (path.startsWith('/api/workbench/event-history/') && deps.eventHistoryStore) {
    if (
      await handleDesktopEventHistoryRoutes(ctx, {
        eventHistoryStore: deps.eventHistoryStore,
        fetchImpl: deps.eventHistoryFetch,
        githubApiBaseUrl: deps.eventHistoryGithubApiBaseUrl,
        getGithubToken: deps.eventHistoryGetGithubToken,
        nowMs: deps.nowMs,
      })
    ) {
      return true;
    }
  }

  // ── Phase 57 / Sprint 57.0.2 — Desktop Async Collaboration & Rich Artifact Preview Routes ──
  if (
    path.startsWith('/api/workbench/collaboration/') ||
    /^\/api\/workbench\/threads\/[^/]+\/(?:reactions|turns\/[^/]+\/reactions(?:\/[^/]+)?|saved|notifications|attachments(?:\/[^/]+(?:\/content)?)?)$/.test(path)
  ) {
    const collabStateDir = deps.mcpGatewayStateDir ?? deps.projectDraftRuntime?.stateDir;
    if (collabStateDir) {
      if (
        await handleDesktopCollaborationRoutes(ctx, {
          manager: deps.manager,
          projectStore: deps.projectStore,
          stateDir: collabStateDir,
          getActiveWorkspaceDir: deps.getActiveWorkspaceDir,
          operator: deps.operator,
          getOperatorIdentity: deps.getOperatorIdentity ? () => deps.getOperatorIdentity!() : undefined,
          nowMs: deps.nowMs,
        })
      ) {
        return true;
      }
    }
  }

  // ── Phase 47 / Sprint 47.0.0 WP-A — Desktop Workbench Projects (`/api/workbench/projects*`) ──
  if ((path === '/api/workbench/projects' || path.startsWith('/api/workbench/projects/')) && deps.projectStore) {
    if (
      await handleDesktopProjectRoutes(ctx, {
        projectStore: deps.projectStore,
        projectDraftRuntime: deps.projectDraftRuntime,
        resolveWorktreeProfile: (op) => deps.projectDraftRuntime
          ? resolveProjectEditor(deps.projectDraftRuntime.stateDir, deps.getActiveWorkspaceDir(), op) : null,
        threadManager: deps.manager,
        getActiveWorkspaceDir: deps.getActiveWorkspaceDir,
        operator: deps.operator,
        getOperatorIdentity: deps.getOperatorIdentity,
        getTrustedSignerKeys: deps.getTrustedSignerKeys,
        contextIndex: deps.projectContextIndex,
        forgeController: deps.projectForgeController,
        publisher: deps.publisher,
        processFlowSeenStore: deps.processFlowSeenStore,
        processFlowStreamHub: resolveDesktopProcessFlowStreamHub(deps),
        stateDir: deps.mcpGatewayStateDir ?? deps.projectDraftRuntime?.stateDir,
        nowMs: deps.nowMs,
        onEvent: deps.onEvent,
      })
    ) {
      return true;
    }
  }

  // ── Shared Execution Policy Grants ──
  if (path === '/api/workbench/execution-grants' && method === 'GET') {
    sendJson(res, { ok: true, data: deps.policyStore?.listGrants() ?? [] }, 200, req);
    return true;
  }

  if (path === '/api/workbench/execution-grants' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
      return true;
    }
    if (!deps.policyStore) {
      sendJson(res, { ok: false, error: 'ExecutionPolicyStore unavailable.' }, 503, req);
      return true;
    }
    if (refuseWithoutOperator(ctx, deps.operator, 'Issuing an execution grant')) return true;
    try {
      const body = await parseBody(req);
      const target = String(body.target ?? '').trim();
      const allowed = GRANTABLE_ACTIONS[target];
      if (!allowed) {
        sendJson(res, { ok: false, code: 'ACTION_DENIED', error: `target must be one of: ${Object.keys(GRANTABLE_ACTIONS).join(', ')}.` }, 400, req);
        return true;
      }
      const actions = Array.isArray(body.actions) ? body.actions.map(String) : [];
      const invalid = actions.filter((a) => !allowed.has(a as ExecutionAction));
      if (actions.length === 0 || invalid.length > 0) {
        sendJson(res, { ok: false, code: 'ACTION_DENIED', error: `Invalid actions for target "${target}": ${invalid.join(', ') || '(none given)'}.` }, 400, req);
        return true;
      }
      const grant = deps.policyStore.issueGrant({
        principal: String(body.principal ?? 'local-operator').slice(0, 200),
        // The surface is the server's own, never a value the client asserts.
        surface,
        workspaceDir: pinnedWorkspace(body.workspaceDir, deps.getActiveWorkspaceDir()),
        threadId: typeof body.threadId === 'string' ? body.threadId : undefined,
        target,
        actions: actions as ExecutionAction[],
        ttlMs: typeof body.ttlMs === 'number' ? body.ttlMs : undefined,
      });
      sendJson(res, { ok: true, grant }, 201, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  const execGrantRevokeMatch = matchRoute('/api/workbench/execution-grants/:grantId', path);
  if (execGrantRevokeMatch && method === 'DELETE') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
      return true;
    }
    const revoked = deps.policyStore?.revokeGrant(execGrantRevokeMatch.grantId) ?? false;
    sendJson(res, { ok: revoked, grantId: execGrantRevokeMatch.grantId }, revoked ? 200 : 404, req);
    return true;
  }

  // ── Unified Local MCP & CLI Gateway ──
  const gatewayServer = (): McpGatewayServerSpec => {
    const spec = deps.getMcpGatewayServer?.();
    if (!spec) throw new McpGatewayError(503, 'INVALID_SERVER', 'MCP gateway server command is not configured on this Panel.');
    return spec;
  };
  const gatewayStateDir = (): string => {
    if (!deps.mcpGatewayStateDir) throw new McpGatewayError(503, 'INVALID_SERVER', 'MCP gateway state directory is not configured.');
    return deps.mcpGatewayStateDir;
  };

  if (path === '/api/mcp-gateway/clients' && method === 'GET') {
    try {
      const ws = pinnedWorkspace(url.searchParams.get('workspaceDir'), deps.getActiveWorkspaceDir());
      sendJson(res, { ok: true, workspaceDir: ws, data: listMcpGatewayClients(ws, deps.mcpGatewayLocations) }, 200, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  if (path === '/api/mcp-gateway/backups' && method === 'GET') {
    try {
      const ws = deps.getActiveWorkspaceDir();
      sendJson(res, { ok: true, data: listMcpGatewayBackups(gatewayStateDir(), ws) }, 200, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  if (path === '/api/mcp-gateway/sync' && method === 'POST') {
    try {
      const body = await parseBody(req);
      const workspaceDir = pinnedWorkspace(body.workspaceDir, deps.getActiveWorkspaceDir());
      const clientIds = Array.isArray(body.clientIds) ? (body.clientIds.map(String) as McpGatewayClientId[]) : [];
      const dryRun = body.dryRun !== false;
      const extraEnv = body.extraEnv && typeof body.extraEnv === 'object' && !Array.isArray(body.extraEnv)
        ? (body.extraEnv as Record<string, string>)
        : undefined;
      const server = gatewayServer();

      if (dryRun) {
        const preview = previewMcpGatewaySync({ workspaceDir, clientIds, extraEnv, server, locations: deps.mcpGatewayLocations });
        sendJson(res, preview, 200, req);
        return true;
      }

      if (!deps.policyStore) {
        sendJson(res, { ok: false, error: 'ExecutionPolicyStore unavailable.' }, 503, req);
        return true;
      }
      const previewDigest = String(body.previewDigest ?? '').trim();
      const grantId = typeof body.grantId === 'string' ? body.grantId.trim() : undefined;
      if (!previewDigest) {
        sendJson(res, { ok: false, error: 'Missing required field: previewDigest for apply.' }, 400, req);
        return true;
      }
      if (deps.authorizeSreExecution) {
        const sreGate = deps.authorizeSreExecution({
          action: 'desktop.mcp_gateway.sync_apply',
          actionKind: 'tool_write',
          toolName: 'mcp_gateway.sync',
          targetPath: workspaceDir,
          phase: 'new',
          executionRef: `mcp-sync:${previewDigest.slice(0, 16)}`,
        });
        if (!sreGate.allowed) {
          sendJson(res, { ok: false, code: sreGate.code ?? 'SRE_CAPABILITY_BLOCKED', error: sreGate.reason }, sreGate.status, req);
          return true;
        }
      }
      const applied = applyMcpGatewaySync({
        workspaceDir,
        clientIds,
        previewDigest,
        extraEnv,
        server,
        stateDir: gatewayStateDir(),
        locations: deps.mcpGatewayLocations,
        policyStore: deps.policyStore,
        grantId,
        surface,
      });
      deps.onEvent?.('mcp_gateway_synced', { clients: applied.appliedClients, previewDigest: applied.previewDigest, backupId: applied.backupId });
      sendJson(res, applied, 200, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  if (path === '/api/mcp-gateway/restore' && method === 'POST') {
    if (!deps.policyStore) {
      sendJson(res, { ok: false, error: 'ExecutionPolicyStore unavailable.' }, 503, req);
      return true;
    }
    try {
      const body = await parseBody(req);
      const workspaceDir = pinnedWorkspace(body.workspaceDir, deps.getActiveWorkspaceDir());
      const backupId = String(body.backupId ?? '').trim();
      const clientId = typeof body.clientId === 'string' && body.clientId.trim()
        ? (body.clientId.trim() as McpGatewayClientId)
        : undefined;
      const grantId = typeof body.grantId === 'string' ? body.grantId.trim() : undefined;
      if (deps.authorizeSreExecution) {
        const sreGate = deps.authorizeSreExecution({
          action: 'desktop.mcp_gateway.restore',
          actionKind: 'tool_write',
          toolName: 'mcp_gateway.restore',
          targetPath: workspaceDir,
          phase: 'new',
          executionRef: `mcp-restore:${backupId}`,
        });
        if (!sreGate.allowed) {
          sendJson(res, { ok: false, code: sreGate.code ?? 'SRE_CAPABILITY_BLOCKED', error: sreGate.reason }, sreGate.status, req);
          return true;
        }
      }
      const restored = restoreMcpGatewayBackup({
        workspaceDir,
        backupId,
        clientId,
        force: body.force === true,
        stateDir: gatewayStateDir(),
        locations: deps.mcpGatewayLocations,
        policyStore: deps.policyStore,
        grantId,
        surface,
      });
      deps.onEvent?.('mcp_gateway_restored', { backupId, clients: restored.restored.map((r) => r.clientId) });
      sendJson(res, restored, 200, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  // ── Scoped Loopback PTY Sessions ──
  if (path === '/api/pty/sessions' && method === 'GET') {
    sendJson(res, { ok: true, data: deps.ptyManager?.listSessions() ?? [] }, 200, req);
    return true;
  }

  if (path === '/api/pty/sessions' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
      return true;
    }
    if (!deps.ptyManager) {
      sendJson(res, { ok: false, error: 'ScopedPtyManager unavailable.' }, 503, req);
      return true;
    }
    try {
      const body = await parseBody(req);
      const threadId = String(body.threadId ?? 'active-workspace').trim();
      const workspaceDir = pinnedWorkspace(body.workspaceDir, deps.getActiveWorkspaceDir());
      const grantId = typeof body.grantId === 'string' ? body.grantId.trim() : undefined;
      const worktreePath = resolveThreadWorkspace(threadId, deps.manager, workspaceDir);
      if (deps.authorizeSreExecution) {
        const sreGate = deps.authorizeSreExecution({
          action: 'desktop.pty.create_session',
          actionKind: 'tool_exec',
          toolName: 'pty.create_session',
          targetPath: worktreePath,
          threadId,
          phase: 'new',
          executionRef: `pty:${threadId}`,
        });
        if (!sreGate.allowed) {
          sendJson(res, { ok: false, code: sreGate.code ?? 'SRE_CAPABILITY_BLOCKED', error: sreGate.reason }, sreGate.status, req);
          return true;
        }
      }
      const session = deps.ptyManager.createSession({
        threadId,
        workspaceDir,
        worktreePath,
        grantId,
        surface,
      });
      sendJson(res, { ok: true, session }, 201, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  const ptyDeleteMatch = matchRoute('/api/pty/sessions/:sessionId', path);
  if (ptyDeleteMatch && method === 'DELETE') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
      return true;
    }
    const killed = deps.ptyManager?.killSession(ptyDeleteMatch.sessionId) ?? false;
    sendJson(res, { ok: killed, sessionId: ptyDeleteMatch.sessionId }, killed ? 200 : 404, req);
    return true;
  }

  // ── Revocable Per-Thread Companion Grants ──
  const cgListMatch = matchRoute('/api/workbench/threads/:id/companion-grants', path);
  if (cgListMatch && method === 'GET') {
    sendJson(res, { ok: true, data: deps.companionGrants?.listGrantsForThread(cgListMatch.id) ?? [] }, 200, req);
    return true;
  }

  if (cgListMatch && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
      return true;
    }
    if (!deps.companionGrants) {
      sendJson(res, { ok: false, error: 'CompanionThreadGrantStore unavailable.' }, 503, req);
      return true;
    }
    try {
      const body = await parseBody(req);
      const pairedPrincipal = String(body.pairedPrincipal ?? '').trim();
      const scopes = Array.isArray(body.scopes) ? (body.scopes.map(String) as CompanionThreadScope[]) : [];
      // Must name a live execution grant for target "companion" on this thread; the store
      // rechecks it on create and on every companion request.
      const localAuthorizationGrantId = String(body.localAuthorizationGrantId ?? '').trim();
      if (!localAuthorizationGrantId) {
        sendJson(res, { ok: false, code: 'COMPANION_SCOPE_DENIED', error: 'localAuthorizationGrantId is required.' }, 400, req);
        return true;
      }
      const grant = deps.companionGrants.createGrant({
        threadId: cgListMatch.id,
        pairedPrincipal,
        scopes,
        localAuthorizationGrantId,
        ttlMs: typeof body.ttlMs === 'number' ? body.ttlMs : undefined,
      });
      sendJson(res, { ok: true, grant }, 201, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  const cgDeleteMatch = matchRoute('/api/workbench/threads/:id/companion-grants/:grantId', path);
  if (cgDeleteMatch && method === 'DELETE') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { error: 'Cross-origin mutations are blocked on the local Panel.' }, 403, req);
      return true;
    }
    const revoked = deps.companionGrants?.revokeGrant(cgDeleteMatch.id, cgDeleteMatch.grantId) ?? false;
    sendJson(res, { ok: revoked, grantId: cgDeleteMatch.grantId }, revoked ? 200 : 404, req);
    return true;
  }

  const cgSteerMatch = matchRoute('/api/workbench/threads/:id/companion-steer', path);
  if (cgSteerMatch && method === 'POST') {
    if (!deps.companionGrants) {
      sendJson(res, { ok: false, error: 'CompanionThreadGrantStore unavailable.' }, 503, req);
      return true;
    }
    try {
      const body = await parseBody(req);
      const grantId = String(body.grantId ?? '').trim();
      const pairedPrincipal = typeof body.pairedPrincipal === 'string' ? body.pairedPrincipal.trim() : undefined;
      const requestedAction = typeof body.requestedAction === 'string' ? body.requestedAction.trim() : undefined;
      const check = deps.companionGrants.verifyScope({
        threadId: cgSteerMatch.id,
        grantId,
        pairedPrincipal,
        scope: 'request_pause_steer',
        requestedAction,
      });
      if (!check.allowed) {
        sendJson(res, { ok: false, code: check.code, error: check.reason }, 403, req);
        return true;
      }
      deps.onEvent?.('companion_steer_requested', {
        threadId: cgSteerMatch.id,
        grantId,
        directive: String(body.directive ?? 'pause').slice(0, 200),
      });
      sendJson(res, { ok: true, acceptedAsRequest: true, allowRemoteExecution: false, threadId: cgSteerMatch.id }, 200, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  // ── Worktree Threads & Exact-Tree PR Publication ──
  if (path === '/api/workbench/runtime-profiles' && method === 'GET') {
    try {
      const profiles = await listDesktopRuntimeProfiles();
      sendJson(res, { ok: true, profiles }, 200, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  if (path === '/api/workbench/workspace' && method === 'GET') {
    try {
      const workspaceDir = deps.getActiveWorkspaceDir();
      const probe = await probeGitRepo(workspaceDir);
      sendJson(res, {
        ok: true,
        workspaceDir,
        name: basename(resolve(workspaceDir)) || workspaceDir,
        isGitRepo: probe.isRepo,
        hasCommits: probe.hasHead,
        branch: probe.branch,
        headSha: probe.headSha,
        // A dedicated worktree needs a commit to branch from.
        defaultWorkspaceMode: probe.isRepo && probe.hasHead ? 'dedicated' : 'shared',
      }, 200, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  if (path === '/api/workbench/threads' && method === 'GET') {
    try {
      const pageRaw = url.searchParams.get('page');
      const sizeRaw = url.searchParams.get('page_size');
      const queryRaw = (url.searchParams.get('q') ?? '').trim().toLowerCase();
      if (pageRaw !== null && !/^\d{1,9}$/.test(pageRaw)) invalid('page must be a positive integer.');
      if (sizeRaw !== null && !/^\d{1,9}$/.test(sizeRaw)) invalid('page_size must be a positive integer.');
      const page = Math.max(1, Number(pageRaw ?? 1) || 1);
      const pageSize = Math.min(200, Math.max(1, Number(sizeRaw ?? 50) || 50));
      let all = deps.manager.listThreads();
      if (queryRaw) {
        all = all.filter((t) =>
          `${t.threadId} ${t.title} ${t.branch ?? ''} ${t.provider} ${t.model} ${t.permissionMode}`
            .toLowerCase()
            .includes(queryRaw),
        );
      }
      const start = (page - 1) * pageSize;
      const slice = all.slice(start, start + pageSize);
      sendJson(
        res,
        {
          ok: true,
          data: slice.map(threadView),
          total: all.length,
          page,
          page_size: pageSize,
          hasMore: start + slice.length < all.length,
        },
        200,
        req,
      );
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  if (path === '/api/workbench/threads' && method === 'POST') {
    try {
      const body = await readStrictBody(ctx, THREAD_CREATE_FIELDS);
      const title = reqString(body, 'title', 200);
      const provider = reqString(body, 'provider', 100);
      const model = reqString(body, 'model', 200);
      const projectDir = pinnedWorkspace(optString(body, 'projectDir', 4_096), deps.getActiveWorkspaceDir());
      const modeRaw = optString(body, 'permissionMode', 40) ?? 'supervised';
      if (!VALID_MODES.has(modeRaw as WorkbenchPermissionMode)) {
        invalid(`permissionMode must be one of: ${Array.from(VALID_MODES).join(', ')}.`);
      }
      const permissionMode = modeRaw as WorkbenchPermissionMode;
      if (
        permissionMode !== 'supervised' &&
        refuseWithoutOperator(ctx, deps.operator, 'Creating a Workbench thread with an elevated permission mode')
      ) {
        return true;
      }
      const workspaceRaw = optString(body, 'workspaceMode', 20);
      if (workspaceRaw !== undefined && workspaceRaw !== 'dedicated' && workspaceRaw !== 'shared') {
        invalid("workspaceMode must be 'dedicated' or 'shared'.");
      }
      // `createWorktree` is the older spelling of the same choice; both must agree when both are sent.
      const legacyCreate = optBoolean(body, 'createWorktree');
      const legacyMode: WorkbenchWorkspaceMode | undefined = legacyCreate === undefined ? undefined : legacyCreate ? 'dedicated' : 'shared';
      if (workspaceRaw && legacyMode && workspaceRaw !== legacyMode) invalid('workspaceMode and createWorktree disagree.');
      if (!isDirectory(projectDir)) {
        throw new WorkbenchHttpError(409, WORKBENCH_ROUTE_ERROR_CODES.PROJECT_MISSING, 'The project directory does not exist.');
      }
      const probe = await probeGitRepo(projectDir);
      const workspaceMode: WorkbenchWorkspaceMode = (workspaceRaw as WorkbenchWorkspaceMode | undefined)
        ?? legacyMode
        ?? (probe.isRepo && probe.hasHead ? 'dedicated' : 'shared');
      if (workspaceMode === 'dedicated' && !probe.isRepo) {
        throw new WorkbenchHttpError(400, WORKBENCH_ROUTE_ERROR_CODES.NOT_A_GIT_REPO, 'A dedicated worktree needs the project to be a Git repository. Choose the shared workspace instead.');
      }

      const bossModeRaw = optString(body, 'bossMode', 20);
      if (bossModeRaw !== undefined && !isThreadBossMode(bossModeRaw)) {
        invalid("bossMode must be 'inherit', 'assigned', or 'none'.");
      }
      const bossMode: ThreadBossMode = (bossModeRaw as ThreadBossMode | undefined) ?? 'inherit';
      const bossAgentId = bossMode === 'assigned' ? optString(body, 'bossAgentId', 120) ?? null : null;
      if (bossMode === 'assigned' && !bossAgentId) {
        invalid("bossAgentId is required when bossMode is 'assigned'.");
      }
      const teamPresetId = optString(body, 'teamPresetId', 120);
      let teamPreset: ThreadTeamPresetProvenance | null = null;
      const assignedSet = new Set<string>(optStringArray(body, 'assignedAgents', 64));
      if (teamPresetId) {
        teamPreset = resolveLocalPresetProvenance(teamPresetId);
        if (!teamPreset) invalid(`Unknown teamPresetId "${teamPresetId}".`);
        for (const slug of teamPreset.expanded_members) assignedSet.add(slug);
      }
      if (bossAgentId) assignedSet.add(bossAgentId);
      const lobbyRoomId = optString(body, 'lobbyRoomId', 120);
      const linkedPhaseId = optString(body, 'linkedPhaseId', 120) ?? null;
      const linkedSprintId = optString(body, 'linkedSprintId', 120) ?? null;

      let thread: WorkbenchThread;
      if (workspaceMode === 'dedicated') {
        // Create the worktree first: if that fails no thread is recorded at all.
        const threadId = deps.manager.allocateThreadId();
        const wt = await createDedicatedWorktree(projectDir, threadId, { newThread: true });
        try {
          thread = deps.manager.createThread({
            threadId, title, projectDir, provider, model, permissionMode,
            workspaceMode: 'dedicated', branch: wt.branch, worktreePath: wt.worktreePath,
            assignedAgents: [...assignedSet],
            teamPreset,
            bossMode,
            bossAgentId,
            ...(lobbyRoomId ? { lobbyRoomId } : {}),
            linkedPhaseId,
            linkedSprintId,
          });
        } catch (err) {
          await removeTaskWorktree(projectDir, threadId, { deleteBranch: true }).catch(() => undefined);
          throw err;
        }
      } else {
        thread = deps.manager.createThread({
          title, projectDir, provider, model, permissionMode, workspaceMode: 'shared',
          assignedAgents: [...assignedSet],
          teamPreset,
          bossMode,
          bossAgentId,
          ...(lobbyRoomId ? { lobbyRoomId } : {}),
          linkedPhaseId,
          linkedSprintId,
        });
      }
      deps.onEvent?.('workbench_thread_created', { threadId: thread.threadId, workspaceMode: thread.workspaceMode });
      sendJson(res, { ok: true, thread: threadView(thread) }, 201, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  const threadMatch = matchRoute('/api/workbench/threads/:id', path);
  if (threadMatch && method === 'GET') {
    try {
      sendJson(res, { ok: true, thread: threadView(requireThread(deps.manager, threadMatch.id)) }, 200, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  const coordMatch = matchRoute('/api/workbench/threads/:id/coordination', path);
  if (coordMatch && method === 'PATCH') {
    try {
      const body = await readStrictBody(ctx, [
        'title',
        'assignedAgents',
        'teamPresetId',
        'bossMode',
        'bossAgentId',
        'lobbyRoomId',
        'linkedPhaseId',
        'linkedSprintId',
      ]);
      const bossModeRaw = optString(body, 'bossMode', 20);
      if (bossModeRaw !== undefined && !isThreadBossMode(bossModeRaw)) {
        invalid("bossMode must be 'inherit', 'assigned', or 'none'.");
      }
      const bossMode = bossModeRaw as ThreadBossMode | undefined;
      const bossAgentId = body.bossAgentId === null ? null : optString(body, 'bossAgentId', 120);
      if (bossMode === 'assigned' && !bossAgentId) {
        invalid("bossAgentId is required when bossMode is 'assigned'.");
      }
      const presetId = body.teamPresetId === null ? undefined : optString(body, 'teamPresetId', 120);
      let teamPreset: ThreadTeamPresetProvenance | null | undefined;
      let assignedAgents = body.assignedAgents !== undefined ? optStringArray(body, 'assignedAgents', 64) : undefined;
      if (presetId) {
        const resolved = resolveLocalPresetProvenance(presetId);
        if (!resolved) invalid(`Unknown teamPresetId "${presetId}".`);
        teamPreset = resolved;
        assignedAgents = [...new Set([...(assignedAgents ?? []), ...resolved.expanded_members])];
      } else if (body.teamPresetId === null) {
        teamPreset = null;
      }
      if (bossAgentId && assignedAgents) {
        assignedAgents = [...new Set([...assignedAgents, bossAgentId])];
      }
      const existingThread = deps.manager.getThread(coordMatch.id);
      if (existingThread?.projectId && deps.projectStore) {
        const activeWs = deps.getActiveWorkspaceDir();
        if (!samePath(existingThread.projectDir, activeWs)) {
          throw new ExecutionPolicyError(403, 'SCOPE_MISMATCH', 'Thread belongs to a different workspace.');
        }
        const proj = deps.projectStore.getProject(activeWs, existingThread.projectId);
        if (!proj) {
          throw new WorkbenchHttpError(404, 'PROJECT_NOT_FOUND', 'Parent project not found in active workspace.');
        }
        if (proj.status === 'archived') {
          throw new WorkbenchHttpError(409, 'PROJECT_ARCHIVED', `Project "${proj.project_id}" is archived and read-only.`);
        }
        const rosterSet = new Set(proj.selected_roster_ids);
        if (bossAgentId && !rosterSet.has(bossAgentId)) {
          throw new WorkbenchHttpError(403, 'PROJECT_BOSS_INELIGIBLE', `bossAgentId "${bossAgentId}" is not in project selected_roster_ids.`);
        }
        if (assignedAgents) {
          const outside = assignedAgents.filter((a) => !rosterSet.has(a));
          if (outside.length > 0) {
            throw new WorkbenchHttpError(403, 'AGENT_NOT_IN_PROJECT_ROSTER', `Agents outside project roster: ${outside.join(', ')}`);
          }
        }
        const reqLobbyRoom = optString(body, 'lobbyRoomId', 120);
        if (reqLobbyRoom && reqLobbyRoom.toLowerCase() === 'general') {
          throw new WorkbenchHttpError(400, 'CANNOT_MIGRATE_GENERAL', 'Cannot bind a project thread to #general.');
        }
      }
      const updated = deps.manager.updateThreadCoordination(coordMatch.id, {
        title: optString(body, 'title', 200),
        assignedAgents,
        teamPreset,
        bossMode,
        bossAgentId,
        lobbyRoomId: optString(body, 'lobbyRoomId', 120),
        linkedPhaseId: body.linkedPhaseId === null ? null : optString(body, 'linkedPhaseId', 120),
        linkedSprintId: body.linkedSprintId === null ? null : optString(body, 'linkedSprintId', 120),
      });
      deps.onEvent?.('workbench_thread_updated', { threadId: updated.threadId, bossMode: updated.bossMode });
      sendJson(res, { ok: true, thread: threadView(updated) }, 200, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  const archiveMatch = matchRoute('/api/workbench/threads/:id/archive', path);
  if (archiveMatch && method === 'POST') {
    try {
      await readStrictBody(ctx, []);
      const targetThread = deps.manager.getThread(archiveMatch.id);
      if (targetThread?.projectId && deps.projectStore) {
        const activeWs = deps.getActiveWorkspaceDir();
        const proj = deps.projectStore.getProject(activeWs, targetThread.projectId);
        if (proj && proj.root_thread_id === targetThread.threadId) {
          throw new WorkbenchHttpError(400, 'CANNOT_ARCHIVE_PROJECT_ROOT_THREAD', 'Cannot archive a project root thread directly; archive the project instead.');
        }
      }
      const archived = deps.manager.archiveThread(archiveMatch.id);
      deps.onEvent?.('workbench_thread_archived', { threadId: archived.threadId, auditPreserved: true });
      sendJson(res, { ok: true, archived: true, thread: threadView(archived) }, 200, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  const workspaceMatch = matchRoute('/api/workbench/threads/:id/workspace', path);
  if (workspaceMatch && method === 'POST') {
    try {
      const body = await readStrictBody(ctx, ['action']);
      const action = reqString(body, 'action', 40);
      if (action !== 'recreate-worktree' && action !== 'convert-to-shared') {
        invalid("action must be 'recreate-worktree' or 'convert-to-shared'.");
      }
      const thread = requireThread(deps.manager, workspaceMatch.id);
      if (thread.workspaceMode !== 'dedicated') {
        invalid('This thread already uses the shared project directory.');
      }
      if (dedicatedWorktreePresent(thread)) {
        // Present means a registered worktree of this repository; anything else at the path is
        // reported (and left alone) instead of being treated as healthy.
        const st = await inspectTaskWorktree(thread.projectDir, thread.threadId).catch(() => null);
        if (!st || st.state === 'valid') {
          throw new WorkbenchHttpError(409, WORKBENCH_ROUTE_ERROR_CODES.WORKTREE_PRESENT, 'The dedicated worktree is present; nothing to recover.', { threadId: thread.threadId });
        }
      }
      let updated: WorkbenchThread;
      if (action === 'recreate-worktree') {
        // Re-attaches the thread's branch when it still exists, so committed work is kept.
        const wt = await createDedicatedWorktree(thread.projectDir, thread.threadId, { newThread: false });
        updated = deps.manager.setWorkspace(thread.threadId, { workspaceMode: 'dedicated', branch: wt.branch, worktreePath: wt.worktreePath });
      } else {
        updated = deps.manager.setWorkspace(thread.threadId, { workspaceMode: 'shared' });
      }
      deps.onEvent?.('workbench_thread_workspace_changed', { threadId: updated.threadId, action });
      sendJson(res, { ok: true, action, thread: threadView(updated) }, 200, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  const handoffMatch = matchRoute('/api/workbench/threads/:id/handoff', path);
  if (handoffMatch && method === 'POST') {
    try {
      const body = await readStrictBody(ctx, ['toProvider', 'toModel']);
      const toProvider = reqString(body, 'toProvider', 100);
      const toModel = reqString(body, 'toModel', 200);
      const thread = deps.manager.switchThreadModel(handoffMatch.id, { provider: toProvider, model: toModel });
      sendJson(res, { ok: true, thread: threadView(thread) }, 200, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  const compareMatch = matchRoute('/api/workbench/threads/:id/compare', path);
  if (compareMatch && method === 'POST') {
    try {
      const body = await readStrictBody(ctx, ['variants', 'prompt', 'projectDir']);
      if (body.variants !== undefined && !Array.isArray(body.variants)) invalid('variants must be an array.');
      const variants = Array.isArray(body.variants)
        ? body.variants.map((v) => {
            const rec = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
            return { provider: String(rec.provider ?? '').trim(), model: String(rec.model ?? '').trim() };
          })
        : [];
      const prompt = optString(body, 'prompt', 20_000) ?? '';
      const projectDir = pinnedWorkspace(optString(body, 'projectDir', 4_096), deps.getActiveWorkspaceDir());
      const probe = await probeGitRepo(projectDir);
      const resCompare = deps.manager.spawnParallelModelCompare({ prompt, projectDir, variants });
      // Each variant gets its own real worktree (or, outside Git, the shared directory, stated as such).
      const created: string[] = [];
      try {
        for (const t of resCompare.threads) {
          if (probe.isRepo && probe.hasHead) {
            const wt = await createDedicatedWorktree(projectDir, t.threadId, { newThread: true });
            created.push(t.threadId);
            deps.manager.setWorkspace(t.threadId, { workspaceMode: 'dedicated', branch: wt.branch, worktreePath: wt.worktreePath });
          } else {
            deps.manager.setWorkspace(t.threadId, { workspaceMode: 'shared' });
          }
        }
      } catch (err) {
        for (const id of created) await removeTaskWorktree(projectDir, id, { deleteBranch: true }).catch(() => undefined);
        for (const t of resCompare.threads) deps.manager.removeThread(t.threadId);
        throw err;
      }
      const threads = resCompare.threads.map((t) => threadView(deps.manager.getThread(t.threadId) ?? t));
      sendJson(res, { ok: true, compareGroupId: resCompare.compareGroupId, threads }, 201, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  const reviewMatch = matchRoute('/api/workbench/threads/:id/review', path);
  if (reviewMatch && method === 'GET') {
    try {
      const worktreePath = resolveThreadWorkspace(reviewMatch.id, deps.manager, deps.getActiveWorkspaceDir());
      const baseRef = url.searchParams.get('baseRef') ?? undefined;
      const review = await inspectWorktreeForSelection({ worktreePath, baseRef });
      const thread = deps.manager.getThread(reviewMatch.id);
      sendJson(res, {
        ok: true,
        threadId: reviewMatch.id,
        workspaceMode: thread ? thread.workspaceMode : 'shared',
        ...review,
      }, 200, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  const selectionMatch = matchRoute('/api/workbench/threads/:id/selection', path);
  if (selectionMatch && method === 'POST') {
    try {
      const body = await readStrictBody(ctx, ['expectedHead', 'action', 'hunkIds', 'untrackedPaths', 'confirmDestructiveDiscard']);
      const expectedHead = reqString(body, 'expectedHead', 100);
      const actionRaw = optString(body, 'action', 40) ?? 'stage-for-pr';
      if (actionRaw !== 'stage-for-pr' && actionRaw !== 'discard') invalid("action must be 'stage-for-pr' or 'discard'.");
      const hunkIds = optStringArray(body, 'hunkIds');
      const untrackedPaths = optStringArray(body, 'untrackedPaths');
      const confirmDestructiveDiscard = optBoolean(body, 'confirmDestructiveDiscard') === true;
      const worktreePath = resolveThreadWorkspace(selectionMatch.id, deps.manager, deps.getActiveWorkspaceDir());
      const result = await deps.publisher.createSelectionPlan({
        threadId: selectionMatch.id,
        worktreePath,
        expectedHead,
        hunkIds,
        untrackedPaths,
        action: actionRaw,
        confirmDestructiveDiscard,
      });
      sendJson(res, result, 200, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  const previewMatch = matchRoute('/api/workbench/threads/:id/pr-preview', path);
  if (previewMatch && method === 'POST') {
    try {
      const body = await readStrictBody(ctx, ['planId', 'destination', 'baseBranch', 'commitMessage', 'prTitle']);
      const planId = reqString(body, 'planId', 200);
      const destination = reqString(body, 'destination', 200);
      const baseBranch = optString(body, 'baseBranch', 250) || 'main';
      const commitMessage = reqString(body, 'commitMessage', 10_000);
      const prTitle = optString(body, 'prTitle', 500);
      const preview = await deps.publisher.previewPrPublication({
        threadId: previewMatch.id,
        planId,
        destination,
        baseBranch,
        commitMessage,
        prTitle,
      });
      sendJson(res, preview, 200, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  const prMatch = matchRoute('/api/workbench/threads/:id/pr', path);
  if (prMatch && method === 'POST') {
    if (deps.manager.getThread(prMatch.id)?.projectId && deps.manager.getThread(prMatch.id)?.linkedTaskId) {
      sendJson(res, { ok: false, code: 'PROJECT_REVIEW_REQUIRED', error: 'Review this assignment in Projects before publishing a draft.' }, 409, req);
      return true;
    }
    try {
      const body = await readStrictBody(ctx, ['operationId', 'planId', 'treeOid', 'baseBranch', 'commitMessage', 'prTitle', 'destination', 'decisionReceipt']);
      const operationId = reqString(body, 'operationId', 128);
      const planId = reqString(body, 'planId', 200);
      const treeOid = reqString(body, 'treeOid', 100);
      const baseBranch = optString(body, 'baseBranch', 250) || 'main';
      const commitMessage = reqString(body, 'commitMessage', 10_000);
      const prTitle = optString(body, 'prTitle', 500);
      const destination = reqString(body, 'destination', 200);
      const decisionReceipt = optReceipt(body);
      const op = await deps.publisher.publishSelectedTreeAsPr({
        operationId,
        threadId: prMatch.id,
        planId,
        treeOid,
        baseBranch,
        commitMessage,
        prTitle,
        destination,
        decisionReceipt,
        prProvider: deps.prProvider,
      });
      deps.onEvent?.('workbench_pr_published', { threadId: prMatch.id, operationId: op.operationId, stage: op.stage });
      sendJson(res, { ok: true, operation: toPublicOperation(op) }, 200, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  // Unfinished publications of a thread, with the original plan and approved terms (UI recovery).
  const publicationsMatch = matchRoute('/api/workbench/threads/:id/publications', path);
  if (publicationsMatch && method === 'GET') {
    try {
      if (publicationsMatch.id !== ACTIVE_WORKSPACE_THREAD_ID) requireThread(deps.manager, publicationsMatch.id);
      for (const key of url.searchParams.keys()) invalid(`Unknown query parameter: ${key}.`);
      const data = await deps.publisher.listRecoverableOperations(publicationsMatch.id);
      // Pushed publications whose PR the operator opens by hand: settled, listed apart, never recoverable.
      const manualPr = deps.publisher.listManualPrOperations(publicationsMatch.id);
      sendJson(res, { ok: true, threadId: publicationsMatch.id, data, total: data.length, manualPr }, 200, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  const resumeMatch = matchRoute('/api/workbench/threads/:id/operations/:operationId/resume', path);
  if (resumeMatch && method === 'POST') {
    try {
      const body = await readStrictBody(ctx, ['decisionReceipt']);
      const op = await deps.publisher.resumeOperation({
        threadId: resumeMatch.id,
        operationId: resumeMatch.operationId,
        decisionReceipt: optReceipt(body),
        prProvider: deps.prProvider,
      });
      deps.onEvent?.('workbench_pr_published', { threadId: resumeMatch.id, operationId: op.operationId, stage: op.stage, resumed: true });
      sendJson(res, { ok: true, operation: toPublicOperation(op) }, 200, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  const abandonMatch = matchRoute('/api/workbench/threads/:id/operations/:operationId/abandon', path);
  if (abandonMatch && method === 'POST') {
    try {
      await readStrictBody(ctx, []);
      const op = await deps.publisher.abandonOperation(abandonMatch.id, abandonMatch.operationId);
      sendJson(res, { ok: true, operation: toPublicOperation(op) }, 200, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  // The operator opens the PR of a pushed publication by hand (dismisses the manual-PR notice).
  const acknowledgeMatch = matchRoute('/api/workbench/threads/:id/operations/:operationId/acknowledge', path);
  if (acknowledgeMatch && method === 'POST') {
    try {
      await readStrictBody(ctx, []);
      const op = deps.publisher.acknowledgeManualPr(acknowledgeMatch.id, acknowledgeMatch.operationId);
      sendJson(res, { ok: true, operation: toPublicOperation(op) }, 200, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  const opMatch = matchRoute('/api/workbench/threads/:id/operations/:operationId', path);
  if (opMatch && method === 'GET') {
    const op = deps.publisher.getOperation(opMatch.id, opMatch.operationId);
    if (!op) {
      sendJson(res, { ok: false, code: 'OPERATION_NOT_FOUND', error: `Operation "${opMatch.operationId}" not found for thread "${opMatch.id}".` }, 404, req);
      return true;
    }
    sendJson(res, { ok: true, operation: toPublicOperation(op) }, 200, req);
    return true;
  }

const DESKTOP_WORKSPACES = new Set([
  'home', 'agents', 'teams', 'work',
  'learning', 'services', 'marketplace',
  'wallet', 'approvals',
  'advanced', 'settings',
]);
const DESKTOP_THEMES = new Set(['system', 'dark', 'light']);
const DESKTOP_MODEL_MODES = new Set(['sample', 'local', 'provider']);

interface StoredDesktopPreferences {
  theme: 'system' | 'dark' | 'light';
  preferredStartWorkspace: string;
  reducedMotion: boolean;
  largeType: boolean;
  highContrast: boolean;
  firstLaunchCompleted: boolean;
  activeModelMode: 'sample' | 'local' | 'provider';
}

const DEFAULT_PREFS: StoredDesktopPreferences = {
  theme: 'dark',
  preferredStartWorkspace: 'home',
  reducedMotion: false,
  largeType: false,
  highContrast: false,
  firstLaunchCompleted: false,
  activeModelMode: 'sample',
};

function readDesktopPreferences(stateDir?: string): StoredDesktopPreferences {
  if (!stateDir) return { ...DEFAULT_PREFS };
  const file = join(stateDir, 'desktop-preferences.json');
  if (!existsSync(file)) return { ...DEFAULT_PREFS };
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<StoredDesktopPreferences>;
    return {
      theme: raw.theme && DESKTOP_THEMES.has(raw.theme) ? raw.theme : DEFAULT_PREFS.theme,
      preferredStartWorkspace: raw.preferredStartWorkspace && DESKTOP_WORKSPACES.has(raw.preferredStartWorkspace)
        ? raw.preferredStartWorkspace
        : DEFAULT_PREFS.preferredStartWorkspace,
      reducedMotion: Boolean(raw.reducedMotion),
      largeType: Boolean(raw.largeType),
      highContrast: Boolean(raw.highContrast),
      firstLaunchCompleted: Boolean(raw.firstLaunchCompleted),
      activeModelMode: raw.activeModelMode && DESKTOP_MODEL_MODES.has(raw.activeModelMode)
        ? raw.activeModelMode
        : DEFAULT_PREFS.activeModelMode,
    };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

  // Phase 40 Sprint 40.0.2 — Desktop Shell Preferences (GET/PUT /api/workbench/preferences)
  if (path === '/api/workbench/preferences' && method === 'GET') {
    sendJson(res, { ok: true, preferences: readDesktopPreferences(deps.mcpGatewayStateDir) }, 200, req);
    return true;
  }

  if (path === '/api/workbench/preferences' && method === 'PUT') {
    try {
      const body = await readStrictBody(ctx, [
        'theme',
        'preferredStartWorkspace',
        'reducedMotion',
        'largeType',
        'highContrast',
        'firstLaunchCompleted',
        'activeModelMode',
      ]);
      const current = readDesktopPreferences(deps.mcpGatewayStateDir);
      const next: StoredDesktopPreferences = { ...current };
      if (body.theme !== undefined) {
        if (typeof body.theme !== 'string' || !DESKTOP_THEMES.has(body.theme)) invalid('theme must be system, dark, or light.');
        next.theme = body.theme as StoredDesktopPreferences['theme'];
      }
      if (body.preferredStartWorkspace !== undefined) {
        if (typeof body.preferredStartWorkspace !== 'string' || !DESKTOP_WORKSPACES.has(body.preferredStartWorkspace)) {
          invalid('preferredStartWorkspace must be one of the 11 desktop workspaces.');
        }
        next.preferredStartWorkspace = body.preferredStartWorkspace;
      }
      if (body.reducedMotion !== undefined) {
        if (typeof body.reducedMotion !== 'boolean') invalid('reducedMotion must be a boolean.');
        next.reducedMotion = body.reducedMotion;
      }
      if (body.largeType !== undefined) {
        if (typeof body.largeType !== 'boolean') invalid('largeType must be a boolean.');
        next.largeType = body.largeType;
      }
      if (body.highContrast !== undefined) {
        if (typeof body.highContrast !== 'boolean') invalid('highContrast must be a boolean.');
        next.highContrast = body.highContrast;
      }
      if (body.firstLaunchCompleted !== undefined) {
        if (typeof body.firstLaunchCompleted !== 'boolean') invalid('firstLaunchCompleted must be a boolean.');
        next.firstLaunchCompleted = body.firstLaunchCompleted;
      }
      if (body.activeModelMode !== undefined) {
        if (typeof body.activeModelMode !== 'string' || !DESKTOP_MODEL_MODES.has(body.activeModelMode)) {
          invalid('activeModelMode must be sample, local, or provider.');
        }
        next.activeModelMode = body.activeModelMode as StoredDesktopPreferences['activeModelMode'];
      }
      if (deps.mcpGatewayStateDir) {
        mkdirSync(deps.mcpGatewayStateDir, { recursive: true });
        writeFileSync(join(deps.mcpGatewayStateDir, 'desktop-preferences.json'), JSON.stringify(next, null, 2), 'utf8');
      }
      sendJson(res, { ok: true, preferences: next }, 200, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  // Phase 44 Sprint 44.0.4 + 44.0.5 Remediation — Adaptive Delivery Workflows (GET/POST /api/workbench/workflows*)
  const workflowStateFile = () =>
    deps.mcpGatewayStateDir
      ? join(deps.mcpGatewayStateDir, 'workflow-state.json')
      : join(deps.getActiveWorkspaceDir(), 'agent-os', 'workflow-state.json');

  const sprintCardsFile = () =>
    deps.mcpGatewayStateDir
      ? join(deps.mcpGatewayStateDir, 'workflow-sprint-cards.json')
      : join(deps.getActiveWorkspaceDir(), 'agent-os', 'workflow-sprint-cards.json');

  const activeWorkspaceScope = () => resolve(deps.getActiveWorkspaceDir());

  const inspectDesktopRepoContext = async (wsDir: string): Promise<{ repoName: string; branch: string; paths: string[]; packageScripts: Record<string, string> }> => {
    const repoName = basename(wsDir) || 'workspace';
    let branch = 'main';
    let paths: string[] = [];
    try {
      const br = await execFileAsync('git', ['-C', wsDir, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 3000 });
      if (br.stdout.trim()) branch = br.stdout.trim();
    } catch {
      // non-git workspace fallback
    }
    try {
      const ls = await execFileAsync('git', ['-C', wsDir, 'ls-files'], { timeout: 4000, maxBuffer: 2 * 1024 * 1024 });
      paths = ls.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).slice(0, 400);
    } catch {
      // Bounded directory walk fallback for non-git workspaces
      const walk = (dir: string, depth: number) => {
        if (depth > 3 || paths.length >= 200 || !existsSync(dir)) return;
        for (const ent of readdirSync(dir, { withFileTypes: true })) {
          if (ent.name === '.git' || ent.name === 'node_modules' || ent.name === 'dist') continue;
          const full = join(dir, ent.name);
          if (ent.isDirectory()) walk(full, depth + 1);
          else if (ent.isFile()) paths.push(relative(wsDir, full).replace(/\\/g, '/'));
          if (paths.length >= 200) break;
        }
      };
      walk(wsDir, 0);
    }
    let packageScripts: Record<string, string> = {};
    const pkgPath = join(wsDir, 'package.json');
    if (existsSync(pkgPath)) {
      try {
        const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, string> };
        if (parsed.scripts && typeof parsed.scripts === 'object') packageScripts = parsed.scripts;
      } catch {
        // ignore
      }
    }
    return { repoName, branch, paths, packageScripts };
  };

  const resolveDesktopTrustedSignerKeys = (): string[] => {
    if (deps.getTrustedSignerKeys) return deps.getTrustedSignerKeys();
    const rawKeys = [
      process.env.AGENT_OS_WORKBENCH_TRUSTED_SIGNERS,
      process.env.AGENT_OS_APPROVER_PUBKEY_PEM,
    ]
      .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      .flatMap((raw) => {
        const t = raw.trim();
        if (t.includes('BEGIN PUBLIC KEY')) return [t];
        return t.split(/[\r\n,;]+/).map((s) => s.trim()).filter(Boolean);
      });
    return Array.from(new Set(rawKeys));
  };

  const upsertDesktopSprintCard = (card: Record<string, unknown>): void => {
    const file = sprintCardsFile();
    mkdirSync(resolve(file, '..'), { recursive: true });
    let cards: Record<string, Record<string, unknown>> = {};
    if (existsSync(file)) {
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) cards = parsed as Record<string, Record<string, unknown>>;
      } catch {
        cards = {};
      }
    }
    cards[String(card.cardId)] = card;
    const tmp = `${file}.${randomUUID().slice(0, 8)}.tmp`;
    writeFileSync(tmp, JSON.stringify(cards, null, 2), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, file);
  };

  const readDesktopSprintCard = (cardId: string): Record<string, unknown> | undefined => {
    const file = sprintCardsFile();
    if (!existsSync(file)) return undefined;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Record<string, Record<string, unknown>>;
      return parsed?.[cardId];
    } catch {
      return undefined;
    }
  };

  if (path === '/api/workbench/workflows/inception-preview' && method === 'GET') {
    try {
      const wsDir = activeWorkspaceScope();
      const title = (url.searchParams.get('title') || 'Scoped delivery workflow').trim();
      const rawTrack = (url.searchParams.get('track') || 'feature-bolt').trim();
      const track: DeliveryTrackId = isValidDeliveryTrack(rawTrack) ? rawTrack : 'feature-bolt';
      const repoCtx = await inspectDesktopRepoContext(wsDir);
      const preview = buildBrownfieldInception({
        title,
        track,
        repoName: repoCtx.repoName,
        branch: repoCtx.branch,
        repoPaths: repoCtx.paths,
        packageScripts: repoCtx.packageScripts,
      });
      sendJson(res, { ok: true, workspaceScope: wsDir, track, preview }, 200, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  if (path === '/api/workbench/workflows' && (method === 'GET' || method === 'POST')) {
    try {
      const wsDir = activeWorkspaceScope();
      const wfStore = new DeliveryWorkflowStore({ stateFilePath: workflowStateFile() });
      if (method === 'GET') {
        const linkedThreadFilter = (url.searchParams.get('linkedThreadId') ?? '').trim();
        const rawList = wfStore.listWorkflows({ workspaceScope: wsDir });
        const filteredList = linkedThreadFilter
          ? rawList.filter((w) => w.linkedThreadId === linkedThreadFilter)
          : rawList;
        const scoped = filteredList.map((w) => ({
          ...w,
          planApprovalTermsDigest: computeWorkflowPlanApprovalTermsDigest(w),
        }));
        sendJson(res, { ok: true, workspaceScope: wsDir, tracks: Object.values(DELIVERY_TRACKS), workflows: scoped }, 200, req);
        return true;
      }
      if (refuseWithoutOperator(ctx, deps.operator, 'Creating a Desktop delivery workflow')) return true;
      const body = await readStrictBody(ctx, [
        'title',
        'track',
        'linkedThreadId',
        'linkedPhaseId',
        'repoSummary',
        'affectedPaths',
        'risks',
        'acceptanceChecks',
        'verificationCommands',
        'units',
        'workspaceDir',
      ]);
      pinnedWorkspace(body.workspaceDir, wsDir);
      const track = reqString(body, 'track', 40);
      if (!isValidDeliveryTrack(track)) {
        invalid("track must be 'express-fix', 'prototype', 'feature-bolt', or 'production-release'.");
      }
      const linkedThreadId = optString(body, 'linkedThreadId', 120);
      if (linkedThreadId) {
        const existingThread = deps.manager.getThread(linkedThreadId);
        if (!existingThread) {
          sendJson(res, { ok: false, code: WORKBENCH_ROUTE_ERROR_CODES.THREAD_NOT_FOUND, error: `Unknown thread "${linkedThreadId}".` }, 404, req);
          return true;
        }
        if (existingThread.projectDir && !samePath(existingThread.projectDir, wsDir)) {
          sendJson(res, { ok: false, code: 'WORKFLOW_WORKSPACE_MISMATCH', error: 'Linked thread belongs to a different workspace.' }, 403, req);
          return true;
        }
      }
      const title = reqString(body, 'title', 200);
      const repoCtx = await inspectDesktopRepoContext(wsDir);
      const brownfield = buildBrownfieldInception({
        title,
        track: track as DeliveryTrackId,
        repoName: repoCtx.repoName,
        branch: repoCtx.branch,
        repoPaths: repoCtx.paths,
        packageScripts: repoCtx.packageScripts,
        requestedPaths: body.affectedPaths !== undefined ? optStringArray(body, 'affectedPaths', 128) : undefined,
        requestedRisks: body.risks !== undefined ? optStringArray(body, 'risks', 64) : undefined,
        requestedChecks: body.acceptanceChecks !== undefined ? optStringArray(body, 'acceptanceChecks', 32) : undefined,
        requestedVerificationCommands: body.verificationCommands !== undefined ? optStringArray(body, 'verificationCommands', 32) : undefined,
      });
      const operatorIdentity = deps.getOperatorIdentity?.() ?? 'paired-desktop-operator';
      const created = wfStore.createWorkflow({
        workspaceScope: wsDir,
        repository: repoCtx.repoName,
        authorizationPlane: 'desktop',
        visibility: 'private',
        createdBy: operatorIdentity,
        title,
        track: track as DeliveryTrackId,
        linkedThreadId,
        linkedPhaseId: optString(body, 'linkedPhaseId', 120),
        repoSummary: optString(body, 'repoSummary', 2_000) || brownfield.repoSummary,
        affectedPaths: brownfield.affectedPaths,
        risks: brownfield.risks,
        acceptanceChecks: brownfield.acceptanceChecks,
        verificationCommands: brownfield.verificationCommands,
        mandatoryVerificationCommands: brownfield.mandatoryVerificationCommands,
        brownfieldGrounded: brownfield.brownfieldGrounded,
        repoFilesSampled: brownfield.repoFilesSampled,
        units: Array.isArray(body.units) && body.units.length > 0 ? (body.units as any[]) : brownfield.units,
      });
      sendJson(res, { ok: true, workflow: created, planApprovalTermsDigest: computeWorkflowPlanApprovalTermsDigest(created) }, 201, req);
    } catch (err) {
      if (err instanceof DeliveryWorkflowError) {
        sendJson(res, { ok: false, code: err.code, error: err.message }, 400, req);
        return true;
      }
      sendRouteError(ctx, err);
    }
    return true;
  }

  const wfDesktopActionMatch = matchRoute('/api/workbench/workflows/:id/:action', path);
  if (wfDesktopActionMatch && method === 'POST') {
    try {
      if (refuseWithoutOperator(ctx, deps.operator, `Mutating Desktop delivery workflow (${wfDesktopActionMatch.action})`)) return true;
      const wsDir = activeWorkspaceScope();
      const operatorIdentity = deps.getOperatorIdentity?.() ?? 'paired-desktop-operator';
      const wfStore = new DeliveryWorkflowStore({ stateFilePath: workflowStateFile() });
      const { id: wfId, action } = wfDesktopActionMatch;

      if (action === 'scope') {
        const body = await readStrictBody(ctx, [
          'title',
          'repoSummary',
          'affectedPaths',
          'risks',
          'acceptanceChecks',
          'verificationCommands',
          'addUnits',
          'reason',
          'expectedStateRevision',
        ]);
        const staleUnits: DeliveryWorkUnit[] = [];
        const updated = wfStore.updatePlanScope(wfId, {
          workspaceScope: wsDir,
          title: optString(body, 'title', 200),
          repoSummary: optString(body, 'repoSummary', 2_000),
          affectedPaths: body.affectedPaths !== undefined ? optStringArray(body, 'affectedPaths', 128) : undefined,
          risks: body.risks !== undefined ? optStringArray(body, 'risks', 64) : undefined,
          acceptanceChecks: body.acceptanceChecks !== undefined ? optStringArray(body, 'acceptanceChecks', 32) : undefined,
          verificationCommands: body.verificationCommands !== undefined ? optStringArray(body, 'verificationCommands', 32) : undefined,
          addUnits: Array.isArray(body.addUnits) ? (body.addUnits as any[]) : undefined,
          reason: optString(body, 'reason', 500),
          expectedStateRevision: typeof body.expectedStateRevision === 'number' ? body.expectedStateRevision : undefined,
          onScopeInvalidated: (_wf, stale) => staleUnits.push(...stale),
        });
        for (const su of staleUnits) {
          if (su.linkedSprintCardId) {
            const card = readDesktopSprintCard(su.linkedSprintCardId);
            if (card) {
              upsertDesktopSprintCard({ ...card, status: 'superseded', supersededAt: new Date().toISOString() });
            }
          }
        }
        sendJson(res, { ok: true, workflow: updated, planApprovalTermsDigest: computeWorkflowPlanApprovalTermsDigest(updated), supersededUnits: staleUnits.map((u) => u.unitId) }, 200, req);
        return true;
      }

      if (action === 'approve') {
        // Use readStrictBody so __body_too_large / __invalid_json / unknown fields are enforced,
        // while still emitting exact 400 POLICY_OVERRIDE_FORBIDDEN for trust/identity override fields!
        const rec = await readStrictBody(ctx, [
          'decisionReceipt',
          'decision_receipt',
          'receipt',
          'expectedStateRevision',
          'trustedPublicKeys',
          'trusted_public_keys',
          'allowUntrustedSelfSigned',
          'allow_untrusted_self_signed',
          'operatorId',
          'operator_id',
        ]);
        for (const forbidden of ['trustedPublicKeys', 'trusted_public_keys', 'allowUntrustedSelfSigned', 'allow_untrusted_self_signed', 'operatorId', 'operator_id']) {
          if (rec[forbidden] !== undefined) {
            sendJson(
              res,
              {
                ok: false,
                code: 'POLICY_OVERRIDE_FORBIDDEN',
                error: `Field "${forbidden}" is forbidden; trusted signers and operator identity are resolved strictly from Desktop authority.`,
              },
              400,
              req,
            );
            return true;
          }
        }
        const receipt = optReceipt(rec);
        if (!receipt) {
          sendJson(res, { ok: false, code: 'PLAN_APPROVAL_REQUIRED', error: 'A signed DecisionReceipt is required.' }, 409, req);
          return true;
        }
        const trustedKeys = resolveDesktopTrustedSignerKeys();
        const approved = await wfStore.approvePlan(wfId, {
          decisionReceipt: receipt,
          trustedPublicKeys: trustedKeys,
          authenticatedApproverId: operatorIdentity,
          expectedWorkspaceScope: wsDir,
          expectedAuthorizationPlane: 'desktop',
          nowMs: deps.nowMs?.(),
          expectedStateRevision: typeof rec.expectedStateRevision === 'number' ? rec.expectedStateRevision : undefined,
        });
        sendJson(res, { ok: true, workflow: approved }, 200, req);
        return true;
      }

      if (action === 'fanout') {
        const body = await readStrictBody(ctx, ['retryFailedUnits', 'expectedStateRevision']);
        const fan = await wfStore.fanOutConstructionUnits(wfId, {
          workspaceScope: wsDir,
          retryFailedUnits: optBoolean(body, 'retryFailedUnits') === true,
          expectedStateRevision: typeof body.expectedStateRevision === 'number' ? body.expectedStateRevision : undefined,
          reconciler: async (unit, entry) => {
            // Reconcile deterministically via saved sprint card ONLY when a real execution run (linkedRunId) was also started!
            const cardId = entry.linkedSprintCardId || `dcard_${wfId}_${unit.unitId}_r${entry.planRevision}`;
            const c = readDesktopSprintCard(cardId);
            const tid = entry.linkedThreadId || (typeof c?.linkedThreadId === 'string' ? c.linkedThreadId : undefined);
            const rid = entry.linkedRunId || (typeof c?.linkedRunId === 'string' ? c.linkedRunId : undefined);
            if (tid && rid && c && c.status !== 'failed') {
              const t = deps.manager.getThread(tid);
              const rs = deps.getWorkflowRunStatus?.(rid);
              if (t && rs && rs.status !== 'failed' && rs.workflowId === wfId && rs.unitId === unit.unitId && rs.planRevision === entry.planRevision) {
                return {
                  linkedThreadId: t.threadId,
                  linkedSprintCardId: cardId,
                  linkedRunId: rid,
                  executionState: rs.status,
                  executorId: rs.executorId,
                  executorWorkspacePath: rs.executorWorkspacePath,
                  worktreeBranch: t.branch ?? undefined,
                  worktreePath: t.worktreePath,
                };
              }
            }
            return null;
          },
          dispatcher: async (unit, dctx) => {
            if (!deps.dispatchWorkflowUnit) {
              throw new Error(
                `WORKFLOW_EXECUTION_DISPATCHER_REQUIRED: Desktop runtime dispatcher is not configured; cannot mark unit "${unit.unitId}" dispatched without starting real agent execution.`,
              );
            }
            const safeUnitSlug = `${wfId}-${unit.unitId}-r${dctx.workflow.planRevision}`.replace(/[^a-zA-Z0-9_-]/g, '-');
            let worktreeBranch: string | undefined;
            let worktreePath: string | undefined;
            let workspaceMode: WorkbenchWorkspaceMode = 'shared';
            // Create a genuine isolated git worktree when active workspace is a Git repository
            if (existsSync(join(wsDir, '.git'))) {
              const wt = await createTaskWorktree(
                wsDir,
                safeUnitSlug,
                dctx.workflow.track === 'prototype' ? 'prototype' : 'delivery',
              );
              worktreeBranch = wt.branch;
              worktreePath = wt.worktreePath;
              workspaceMode = 'dedicated';
            }
            const thread = deps.manager.createThread({
              title: `[${dctx.workflow.track}] ${unit.title}`,
              projectDir: wsDir,
              provider: unit.providerId || 'local-api',
              model: unit.modelId || 'default',
              workspaceMode,
              worktreePath: worktreePath ?? wsDir,
              branch: worktreeBranch ?? 'shared',
              permissionMode: 'supervised',
              bossMode: 'inherit',
            });
            const cardId = `dcard_${wfId}_${unit.unitId}_r${dctx.workflow.planRevision}`;
            upsertDesktopSprintCard({
              cardId,
              workflowId: wfId,
              unitId: unit.unitId,
              planRevision: dctx.workflow.planRevision,
              linkedThreadId: thread.threadId,
              worktreeBranch: thread.branch ?? undefined,
              worktreePath: thread.worktreePath,
              title: unit.title,
              scopeSummary: unit.scopeSummary,
              idempotencyKey: dctx.idempotencyKey,
              status: 'pending_dispatch',
              createdAt: new Date().toISOString(),
            });
            let linkedRunId = '';
            let executionState: WorkflowExecutionLifecycleState = 'queued';
            let executorId: string | undefined;
            let executorWorkspacePath: string | undefined;
            try {
              const r = await deps.dispatchWorkflowUnit({
                workflow: dctx.workflow,
                unit,
                idempotencyKey: dctx.idempotencyKey,
                linkedThreadId: thread.threadId,
                linkedSprintCardId: cardId,
                worktreeBranch: thread.branch ?? undefined,
                worktreePath: thread.worktreePath,
                permissionMode: thread.permissionMode,
              });
              linkedRunId = String(r?.linkedRunId ?? '').trim();
              if (r?.executionState) executionState = r.executionState;
              if (r?.executorId) executorId = r.executorId;
              if (r?.executorWorkspacePath) executorWorkspacePath = r.executorWorkspacePath;
              if (!linkedRunId) {
                throw new Error(
                  `WORKFLOW_EXECUTION_NOT_STARTED: Desktop dispatcher did not return a verified execution run ID (linkedRunId) for unit "${unit.unitId}".`,
                );
              }
              if (executionState === 'failed') {
                throw new Error(
                  `WORKFLOW_EXECUTION_FAILED: Desktop dispatcher reported failed execution state for unit "${unit.unitId}".`,
                );
              }
            } catch (dispatchErr) {
              const errMsg = dispatchErr instanceof Error ? dispatchErr.message : String(dispatchErr);
              upsertDesktopSprintCard({
                cardId,
                workflowId: wfId,
                unitId: unit.unitId,
                planRevision: dctx.workflow.planRevision,
                linkedThreadId: thread.threadId,
                worktreeBranch: thread.branch ?? undefined,
                worktreePath: thread.worktreePath,
                title: unit.title,
                scopeSummary: unit.scopeSummary,
                idempotencyKey: dctx.idempotencyKey,
                status: 'failed',
                executionState: 'failed',
                lastDispatchError: errMsg,
                createdAt: new Date().toISOString(),
              });
              throw dispatchErr;
            }
            upsertDesktopSprintCard({
              cardId,
              workflowId: wfId,
              unitId: unit.unitId,
              planRevision: dctx.workflow.planRevision,
              linkedThreadId: thread.threadId,
              linkedRunId,
              executionState,
              executorId,
              executorWorkspacePath,
              worktreeBranch: thread.branch ?? undefined,
              worktreePath: thread.worktreePath,
              title: unit.title,
              scopeSummary: unit.scopeSummary,
              idempotencyKey: dctx.idempotencyKey,
              status: 'dispatched',
              createdAt: new Date().toISOString(),
            });
            return {
              linkedThreadId: thread.threadId,
              linkedSprintCardId: cardId,
              linkedRunId,
              executionState,
              executorId,
              executorWorkspacePath,
              worktreeBranch: thread.branch ?? undefined,
              worktreePath: thread.worktreePath,
            };
          },
        });
        sendJson(res, { ok: true, ...fan }, 200, req);
        return true;
      }

      if (action === 'switch-provider') {
        const body = await readStrictBody(ctx, ['unitId', 'providerId', 'modelId', 'expectedStateRevision']);
        const updated = wfStore.transitionUnitProvider(
          wfId,
          reqString(body, 'unitId', 120),
          reqString(body, 'providerId', 120),
          optString(body, 'modelId', 120),
          {
            workspaceScope: wsDir,
            expectedStateRevision: typeof body.expectedStateRevision === 'number' ? body.expectedStateRevision : undefined,
          },
        );
        sendJson(res, { ok: true, workflow: updated }, 200, req);
        return true;
      }

      if (action === 'complete-unit') {
        const body = await readStrictBody(ctx, ['unitId', 'commitSha', 'summary', 'expectedStateRevision']);
        const unitId = reqString(body, 'unitId', 120);
        const wf = wfStore.getWorkflow(wfId, wsDir);
        if (!wf) {
          sendJson(res, { ok: false, code: 'WORKFLOW_NOT_FOUND', error: `Unknown workflow "${wfId}".` }, 404, req);
          return true;
        }
        const unit = wf.units.find((u) => u.unitId === unitId);
        if (!unit || !unit.linkedThreadId || !unit.linkedSprintCardId || !unit.linkedRunId) {
          sendJson(res, { ok: false, code: 'WORKFLOW_UNIT_EVIDENCE_REQUIRED', error: 'Unit must be dispatched to a real Thread, Sprint card, and started execution run (linkedRunId) before completion.' }, 409, req);
          return true;
        }
        if (!deps.getWorkflowRunStatus) {
          sendJson(res, { ok: false, code: 'WORKFLOW_UNIT_EVIDENCE_REQUIRED', error: 'Desktop run-status inspector is not configured; cannot verify linked execution completion.' }, 409, req);
          return true;
        }
        const runStatus = deps.getWorkflowRunStatus(unit.linkedRunId);
        if (!runStatus) {
          sendJson(res, { ok: false, code: 'WORKFLOW_UNIT_EVIDENCE_REQUIRED', error: `Linked execution run "${unit.linkedRunId}" was not found (missing or stale run); unit cannot be marked completed.` }, 409, req);
          return true;
        }
        if (
          runStatus.workflowId !== wfId ||
          runStatus.unitId !== unitId ||
          runStatus.planRevision !== wf.planRevision ||
          runStatus.linkedThreadId !== unit.linkedThreadId ||
          runStatus.linkedSprintCardId !== unit.linkedSprintCardId
        ) {
          sendJson(
            res,
            {
              ok: false,
              code: 'WORKFLOW_UNIT_EVIDENCE_REQUIRED',
              error: `Linked execution run "${unit.linkedRunId}" does not match workflow "${wfId}" unit "${unitId}" planRevision ${wf.planRevision} (stale or mismatched run).`,
            },
            409,
            req,
          );
          return true;
        }
        if (runStatus.status !== 'succeeded') {
          sendJson(
            res,
            {
              ok: false,
              code: 'WORKFLOW_UNIT_EVIDENCE_REQUIRED',
              error: `Linked execution run "${unit.linkedRunId}" is in state "${runStatus.status}"${runStatus.error ? ` (${runStatus.error})` : ''}; unit cannot be marked completed until execution reaches "succeeded".`,
            },
            409,
            req,
          );
          return true;
        }
        const thread = deps.manager.getThread(unit.linkedThreadId);
        const card = readDesktopSprintCard(unit.linkedSprintCardId);
        if (!thread || !card) {
          sendJson(res, { ok: false, code: 'WORKFLOW_UNIT_EVIDENCE_REQUIRED', error: 'Linked Desktop Thread or Sprint card not found on disk.' }, 409, req);
          return true;
        }
        if (card.status === 'superseded' || Number(card.planRevision) !== wf.planRevision || card.linkedRunId !== unit.linkedRunId) {
          sendJson(res, { ok: false, code: 'WORKFLOW_UNIT_EVIDENCE_REQUIRED', error: `Linked Sprint card "${unit.linkedSprintCardId}" is stale or superseded.` }, 409, req);
          return true;
        }
        const normalizeWsPath = (raw: string) => {
          const r = resolve(raw);
          let c = r;
          try { if (existsSync(r)) c = realpathSync(r); } catch { /* keep resolved */ }
          return process.platform === 'win32' ? c.toLowerCase() : c;
        };
        const expectedWorkDir = thread.workspaceMode === 'dedicated' ? thread.worktreePath : wsDir;
        if (!runStatus.executorWorkspacePath || normalizeWsPath(runStatus.executorWorkspacePath) !== normalizeWsPath(expectedWorkDir)) {
          sendJson(
            res,
            {
              ok: false,
              code: 'WORKFLOW_EXECUTOR_WORKSPACE_MISMATCH',
              error: `Linked execution run "${unit.linkedRunId}" executed in "${runStatus.executorWorkspacePath || '(unknown)'}" instead of required thread workspace "${expectedWorkDir}".`,
            },
            409,
            req,
          );
          return true;
        }
        if (!runStatus.executorPermissionVerified || String(thread.permissionMode ?? '').toLowerCase() === 'read-only') {
          sendJson(
            res,
            {
              ok: false,
              code: 'WORKFLOW_EXECUTOR_PERMISSION_DENIED',
              error: `Linked execution run "${unit.linkedRunId}" lacks verified workspace execution permissions.`,
            },
            409,
            req,
          );
          return true;
        }
        let verifiedSha = optString(body, 'commitSha', 64);
        const targetGitDir = thread.worktreePath || wsDir;
        if (existsSync(join(targetGitDir, '.git'))) {
          if (verifiedSha) {
            // Verify caller-supplied commitSha actually exists as a real commit in this git repository!
            try {
              const rev = await execFileAsync('git', ['-C', targetGitDir, 'rev-parse', '--verify', `${verifiedSha}^{commit}`], { timeout: 3000 });
              verifiedSha = rev.stdout.trim();
            } catch {
              sendJson(res, { ok: false, code: 'WORKFLOW_UNIT_EVIDENCE_REQUIRED', error: `Commit SHA "${verifiedSha}" does not exist in workspace git repository.` }, 409, req);
              return true;
            }
          } else {
            try {
              const head = await execFileAsync('git', ['-C', targetGitDir, 'rev-parse', 'HEAD'], { timeout: 3000 });
              if (/^[0-9a-f]{40}$/i.test(head.stdout.trim())) verifiedSha = head.stdout.trim();
            } catch {
              // optional
            }
          }
        }
        const evidence: UnitExecutionEvidence = {
          verifiedBy: 'desktop-worktree',
          verifiedAt: new Date(deps.nowMs?.() ?? Date.now()).toISOString(),
          executionState: 'succeeded',
          linkedThreadId: thread.threadId,
          linkedSprintCardId: unit.linkedSprintCardId,
          linkedRunId: unit.linkedRunId,
          ...(runStatus.executorId ? { executorId: runStatus.executorId } : {}),
          executorWorkspacePath: runStatus.executorWorkspacePath,
          executorPermissionVerified: true,
          ...(runStatus.outputDigest ? { artifactDigest: runStatus.outputDigest } : {}),
          ...(verifiedSha ? { commitSha: verifiedSha } : {}),
          summary: optString(body, 'summary', 500) || `Verified Desktop Thread ${thread.threadId} (${thread.branch}, run=${unit.linkedRunId}).`,
        };
        // Commit workflow transition FIRST so a CAS/approval failure NEVER leaves sprint card prematurely marked completed!
        const updated = wfStore.markUnitCompleted(wfId, unitId, evidence, {
          workspaceScope: wsDir,
          expectedStateRevision: typeof body.expectedStateRevision === 'number' ? body.expectedStateRevision : undefined,
        });
        upsertDesktopSprintCard({ ...card, status: 'completed', commitSha: verifiedSha, completedAt: new Date().toISOString() });
        sendJson(res, { ok: true, workflow: updated }, 200, req);
        return true;
      }

      if (action === 'operations') {
        const rec = await readStrictBody(ctx, [
          'commitSha',
          'prUrl',
          'prNumber',
          'retrospectiveDraft',
          'lessons',
          'expectedStateRevision',
          'testsPassed',
          'ciGreen',
          'prReady',
          'tests_passed',
          'ci_green',
          'pr_ready',
        ]);
        for (const forbidden of ['testsPassed', 'ciGreen', 'prReady', 'tests_passed', 'ci_green', 'pr_ready']) {
          if (rec[forbidden] !== undefined) {
            sendJson(
              res,
              {
                ok: false,
                code: 'CALLER_BOOLEANS_FORBIDDEN',
                error: `Caller boolean "${forbidden}" is forbidden; Desktop Operations Gate requires verified test/CI/PR evidence for commitSha.`,
              },
              400,
              req,
            );
            return true;
          }
        }
        const wf = wfStore.getWorkflow(wfId, wsDir);
        if (!wf) {
          sendJson(res, { ok: false, code: 'WORKFLOW_NOT_FOUND', error: `Unknown workflow "${wfId}".` }, 404, req);
          return true;
        }
        let targetCommitSha = typeof rec.commitSha === 'string' ? rec.commitSha.trim() : '';
        if (!targetCommitSha && existsSync(join(wsDir, '.git'))) {
          try {
            const head = await execFileAsync('git', ['-C', wsDir, 'rev-parse', 'HEAD'], { timeout: 3000 });
            targetCommitSha = head.stdout.trim();
          } catch {
            // fail closed in gate
          }
        }
        const prUrl = typeof rec.prUrl === 'string' && rec.prUrl.trim() ? rec.prUrl.trim() : undefined;
        let testRuns: VerifiedTestRunEvidence[] = [];
        let ciCheck: VerifiedCiCheckEvidence | null = null;
        let prStatus: VerifiedPrEvidence | null = null;

        if (deps.verifyDesktopOperationsEvidence) {
          const ev = await deps.verifyDesktopOperationsEvidence({
            workspaceDir: wsDir,
            workflow: wf,
            targetCommitSha,
            prUrl,
          });
          testRuns = ev.testRuns;
          ciCheck = ev.ciCheck;
          prStatus = ev.prStatus;
        } else {
          // Run actual local verification commands cleanly against active workspace ONLY when SHA matches HEAD AND working tree is clean!
          const headSha = existsSync(join(wsDir, '.git'))
            ? (await execFileAsync('git', ['-C', wsDir, 'rev-parse', 'HEAD'], { timeout: 3000 }).catch(() => ({ stdout: '' }))).stdout.trim().toLowerCase()
            : '';
          const dirtyStatus = existsSync(join(wsDir, '.git'))
            ? (await execFileAsync('git', ['-C', wsDir, 'status', '--porcelain'], { timeout: 3000 }).catch(() => ({ stdout: 'dirty' }))).stdout.trim()
            : '';
          if (headSha && targetCommitSha.toLowerCase() === headSha && dirtyStatus.length === 0) {
            for (const cmd of wf.inception.verificationCommands) {
              const trimmed = cmd.trim();
              let argsList: string[] = [];
              if (trimmed === 'npm test') {
                argsList = ['test'];
              } else if (trimmed.startsWith('npm run ')) {
                const script = trimmed.slice('npm run '.length).trim();
                if (/^[a-zA-Z0-9:_-]+$/.test(script)) {
                  argsList = ['run', script];
                }
              }
              if (argsList.length === 0) continue;
              const t0 = Date.now();
              try {
                // Safe Windows & POSIX npm invocation (Node >=20.12 refuses raw execFile('npm.cmd') with EINVAL without cmd.exe /c)
                const out =
                  process.platform === 'win32'
                    ? await execFileAsync('cmd.exe', ['/d', '/s', '/c', 'npm', ...argsList], { cwd: wsDir, timeout: 60_000, windowsHide: true })
                    : await execFileAsync('npm', argsList, { cwd: wsDir, timeout: 60_000, windowsHide: true });
                testRuns.push({
                  command: trimmed,
                  exitCode: 0,
                  commitSha: headSha,
                  executedAt: new Date().toISOString(),
                  verifiedBy: 'desktop-runner',
                  outputDigest: createHash('sha256').update(`${out.stdout}\n${out.stderr}`).digest('hex'),
                  durationMs: Date.now() - t0,
                });
              } catch (runErr) {
                const e = runErr as { code?: number; stdout?: string; stderr?: string };
                testRuns.push({
                  command: trimmed,
                  exitCode: typeof e.code === 'number' ? e.code : 1,
                  commitSha: headSha,
                  executedAt: new Date().toISOString(),
                  verifiedBy: 'desktop-runner',
                  outputDigest: createHash('sha256').update(`${e.stdout ?? ''}\n${e.stderr ?? ''}`).digest('hex'),
                  durationMs: Date.now() - t0,
                });
              }
            }
          }
        }

        const completed = wfStore.evaluateOperationsAndProposeRetrospective(
          wfId,
          {
            targetCommitSha,
            testRuns,
            ciCheck,
            prStatus,
            retrospectiveDraft: typeof rec.retrospectiveDraft === 'string' ? rec.retrospectiveDraft : undefined,
            lessons: Array.isArray(rec.lessons) ? rec.lessons.map(String) : undefined,
          },
          {
            workspaceScope: wsDir,
            expectedStateRevision: typeof rec.expectedStateRevision === 'number' ? rec.expectedStateRevision : undefined,
          },
        );
        sendJson(res, { ok: true, workflow: completed }, 200, req);
        return true;
      }

      if (action === 'accept-retrospective') {
        const body = await readStrictBody(ctx, ['expectedStateRevision']);
        const wfBefore = wfStore.getWorkflow(wfId, wsDir);
        if (!wfBefore) {
          sendJson(res, { ok: false, code: 'WORKFLOW_NOT_FOUND', error: `Unknown workflow "${wfId}".` }, 404, req);
          return true;
        }
        const outcome = wfStore.acceptRetrospectiveProposal(wfId, operatorIdentity, {
          workspaceScope: wsDir,
          expectedStateRevision: typeof body.expectedStateRevision === 'number' ? body.expectedStateRevision : undefined,
          persistMemory: deps.persistRetrospectiveMemory
            ? (proposal) => deps.persistRetrospectiveMemory!(wfBefore, proposal)
            : undefined,
        });
        sendJson(res, { ok: true, retrospective: outcome.proposal, alreadyAccepted: outcome.alreadyAccepted, memoryWritten: outcome.memoryWritten }, 200, req);
        return true;
      }

      if (action === 'reject-retrospective') {
        const body = await readStrictBody(ctx, ['reason', 'expectedStateRevision']);
        const rejected = wfStore.rejectRetrospectiveProposal(wfId, operatorIdentity, optString(body, 'reason', 500), {
          workspaceScope: wsDir,
          expectedStateRevision: typeof body.expectedStateRevision === 'number' ? body.expectedStateRevision : undefined,
        });
        sendJson(res, { ok: true, retrospective: rejected, savedToLivingMemory: false }, 200, req);
        return true;
      }

      invalid(`Unknown workflow action "${action}".`);
    } catch (err) {
      if (err instanceof DeliveryWorkflowError) {
        const status =
          err.code === 'WORKFLOW_NOT_FOUND'
            ? 404
            : err.code === 'WORKFLOW_AUTHORITY_REVOKED' ||
                err.code === 'WORKFLOW_APPROVER_MISMATCH' ||
                err.code === 'WORKFLOW_WORKSPACE_MISMATCH' ||
                err.code === 'NO_TRUSTED_SIGNERS_CONFIGURED' ||
                err.code === 'INVALID_DECISION_RECEIPT' ||
                err.code === 'WORKFLOW_RECEIPT_REPLAYED' ||
                err.code === 'WORKFLOW_RECEIPT_EXPIRED'
              ? 403
              : err.code === 'PLAN_APPROVAL_INVALIDATED_BY_SCOPE_CHANGE' ||
                  err.code === 'PLAN_APPROVAL_REQUIRED' ||
                  err.code === 'OPERATIONS_GATE_BLOCKED' ||
                  err.code === 'WORKFLOW_CONFLICT_CAS' ||
                  err.code === 'WORKFLOW_UNIT_EVIDENCE_REQUIRED' ||
                  err.code === 'WORKFLOW_PROTOTYPE_PRODUCTION_FORBIDDEN' ||
                  err.code === 'WORKFLOW_RETROSPECTIVE_REJECTED'
                ? 409
                : 400;
        sendJson(res, { ok: false, code: err.code, error: err.message }, status, req);
        return true;
      }
      sendRouteError(ctx, err);
    }
    return true;
  }

  // Phase 44 Sprint 44.0.2 — Per-Thread Sandbox Policy (GET/PUT /api/workbench/threads/:id/sandbox-policy)
  const sandboxPolicyMatch = matchRoute('/api/workbench/threads/:id/sandbox-policy', path);
  if (sandboxPolicyMatch && (method === 'GET' || method === 'PUT')) {
    const threadId = sandboxPolicyMatch.id;
    const isShared = threadId === 'active' || threadId === 'active-workspace';
    const activeWs = activeWorkspaceScope();
    const thread = isShared ? null : deps.manager.getThread(threadId);
    if (!isShared && !thread) {
      sendJson(res, { ok: false, error: `Unknown thread "${threadId}".`, code: WORKBENCH_ROUTE_ERROR_CODES.THREAD_NOT_FOUND }, 404, req);
      return true;
    }
    if (thread && thread.projectDir && !samePath(thread.projectDir, activeWs)) {
      sendJson(res, { ok: false, error: `Thread "${threadId}" belongs to a different workspace.`, code: 'SCOPE_MISMATCH' }, 403, req);
      return true;
    }
    const workspaceDir = isShared ? activeWs : (thread?.worktreePath || activeWs);
    const policyStoreKey = `${workspaceDir.toLowerCase()}::${threadId}`;
    const policyStoreFile = deps.mcpGatewayStateDir ? join(deps.mcpGatewayStateDir, 'thread-sandbox-policies.json') : null;
    const readStoredPolicies = (): Record<string, SandboxPolicySpec> => {
      if (!policyStoreFile || !existsSync(policyStoreFile)) return {};
      try {
        const parsed = JSON.parse(readFileSync(policyStoreFile, 'utf8'));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
      } catch {
        return {};
      }
    };
    const trustedParentProfile: CliSandboxProfile = process.platform === 'win32' ? 'strict' : 'workspace';
    const parentPolicy = loadSandboxPolicyFile({ workspaceDir, profile: trustedParentProfile }).policy;
    if (method === 'GET') {
      const stored = readStoredPolicies()[policyStoreKey];
      let effectivePolicy = buildDefaultSandboxPolicy('strict', workspaceDir);
      if (stored) {
        try {
          effectivePolicy = enforceMonotonicSandboxPolicy(parentPolicy, stored, workspaceDir);
        } catch {
          effectivePolicy = buildDefaultSandboxPolicy('strict', workspaceDir);
        }
      }
      const explain = explainSandboxExecution({
        workspaceDir,
        profile: effectivePolicy.profile,
        parentPolicy: effectivePolicy,
      });
      sendJson(res, { ok: true, threadId, policy: effectivePolicy, parentPolicy, explain }, 200, req);
      return true;
    }
    try {
      if (refuseWithoutOperator(ctx, deps.operator, 'Updating a thread sandbox policy')) return true;
      const body = await readStrictBody(ctx, [
        'profile',
        'writablePaths',
        'deniedReadPaths',
        'allowedNetworkDomains',
        'networkMode',
        'credentialProxyEnabled',
        'operatorExceptions',
      ]);
      const profileRaw = optString(body, 'profile', 40);
      if (profileRaw !== undefined && !isValidSandboxProfile(profileRaw)) {
        invalid("profile must be 'strict', 'workspace', or 'network-readonly'.");
      }
      if (body.networkMode !== undefined) {
        if (body.networkMode !== 'isolated' && body.networkMode !== 'proxy-loopback-only' && body.networkMode !== 'proxy-allowlist') {
          invalid("networkMode must be 'isolated', 'proxy-loopback-only', or 'proxy-allowlist'.");
        }
      }
      for (const arrField of ['writablePaths', 'deniedReadPaths', 'allowedNetworkDomains', 'operatorExceptions'] as const) {
        if (body[arrField] !== undefined && !Array.isArray(body[arrField])) {
          invalid(`${arrField} must be an array.`);
        }
      }
      if (body.credentialProxyEnabled !== undefined && typeof body.credentialProxyEnabled !== 'boolean') {
        invalid('credentialProxyEnabled must be a boolean.');
      }
      const baseForProfile = profileRaw ? buildDefaultSandboxPolicy(profileRaw as CliSandboxProfile, workspaceDir) : buildDefaultSandboxPolicy('strict', workspaceDir);
      const requested: Partial<SandboxPolicySpec> = {
        ...baseForProfile,
        ...(body.writablePaths !== undefined ? { writablePaths: optStringArray(body, 'writablePaths', 64) } : {}),
        ...(body.deniedReadPaths !== undefined ? { deniedReadPaths: optStringArray(body, 'deniedReadPaths', 64) } : {}),
        ...(body.allowedNetworkDomains !== undefined ? { allowedNetworkDomains: optStringArray(body, 'allowedNetworkDomains', 64) } : {}),
        ...(body.networkMode !== undefined ? { networkMode: body.networkMode as SandboxPolicySpec['networkMode'] } : {}),
        ...(body.credentialProxyEnabled !== undefined ? { credentialProxyEnabled: body.credentialProxyEnabled as boolean } : {}),
        ...(body.operatorExceptions !== undefined ? { operatorExceptions: body.operatorExceptions as SandboxOperatorException[] } : {}),
      };
      // Strictly anchor against the trusted workspace parent policy (NEVER allow self-widening!)
      const validated = enforceMonotonicSandboxPolicy(parentPolicy, requested, workspaceDir);
      const explain = explainSandboxExecution({ workspaceDir, profile: validated.profile, parentPolicy: validated });
      if (!explain.enforceable) {
        sendJson(
          res,
          {
            ok: false,
            code: explain.refusalCode ?? 'SANDBOX_UNAVAILABLE',
            error: `Requested sandbox scope is not enforceable on ${explain.platform}: ${explain.detail}`,
            explain,
          },
          409,
          req,
        );
        return true;
      }
      if (policyStoreFile && deps.mcpGatewayStateDir) {
        const all = readStoredPolicies();
        all[policyStoreKey] = validated;
        mkdirSync(deps.mcpGatewayStateDir, { recursive: true });
        writeFileSync(policyStoreFile, JSON.stringify(all, null, 2), 'utf8');
      }
      sendJson(res, { ok: true, threadId, policy: validated, explain }, 200, req);
    } catch (err) {
      if (err instanceof SandboxPolicyError) {
        sendJson(res, { ok: false, code: err.code, error: err.message }, 403, req);
        return true;
      }
      sendRouteError(ctx, err);
    }
    return true;
  }

  // Thread Detail Conversation Turns (GET/POST /api/workbench/threads/:id/turns)
  const threadTurnsMatch = matchRoute('/api/workbench/threads/:id/turns', path);
  if (threadTurnsMatch && (method === 'GET' || method === 'POST')) {
    const threadId = threadTurnsMatch.id;
    const isShared = threadId === 'active' || threadId === 'active-workspace';
    const thread = isShared ? null : deps.manager.getThread(threadId);
    if (!isShared && !thread) {
      sendJson(res, { ok: false, error: `Unknown thread ${threadId}.`, code: 'WORKBENCH_THREAD_NOT_FOUND' }, 404, req);
      return true;
    }
    const turnsFile = deps.mcpGatewayStateDir ? join(deps.mcpGatewayStateDir, 'thread-turns.json') : null;
    type ThreadTurn = {
      id: string;
      threadId: string;
      role: 'user' | 'assistant' | 'system';
      inlineMarkup?: ReturnType<typeof checkedThreadMarkup>;
      inputSource?: 'voice';
      content: string;
      provider?: string;
      model?: string;
      createdAt: string;
    };
    const readTurnsMap = (): Record<string, ThreadTurn[]> | null => {
      if (!turnsFile) return null;
      try {
        const parsed = JSON.parse(readFileSync(turnsFile, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) &&
            Object.values(parsed).every(Array.isArray)) return parsed;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
      }
      return null;
    };
    const unavailable = () => {
      sendJson(res, { ok: false, code: 'TURN_HISTORY_UNAVAILABLE', error: 'Cannot read the thread history. Existing notes were left unchanged.' }, 503, req);
      return true;
    };
    const page = (list: ThreadTurn[], end: number, limit: number) => {
      const start = Math.max(0, end - limit);
      return { turns: list.slice(start, end), nextBefore: start > 0 ? list[start].id : null };
    };
    if (method === 'GET') {
      const limit = url.searchParams.get('limit') ?? '100';
      const before = url.searchParams.get('before');
      const map = readTurnsMap();
      if (!map) return unavailable();
      const list = map[threadId] ?? [];
      const end = before === null ? list.length : list.findIndex(turn => turn.id === before);
      if (!/^(?:[1-9][0-9]?|100)$/.test(limit) || end < 0) {
        sendJson(res, { ok: false, code: 'INVALID_TURN_PAGE', error: 'Use limit 1–100 and a valid turn cursor.' }, 400, req);
        return true;
      }
      const selected = page(list, end, Number(limit));
      if (selected.turns.some(t => t.inlineMarkup || t.inputSource === 'voice')) {
        const paired = deps.operator?.hasOperatorSession?.(req)
          && ['', 'same-origin', 'none'].includes(String(req.headers['sec-fetch-site'] ?? ''));
        if (!paired && refuseWithoutOperator(ctx, deps.operator, 'Reading marked or dictated notes')) return true;
      }
      sendJson(res, { ok: true, threadId, ...selected }, 200, req);
      return true;
    }
    if (thread?.archived) {
      sendJson(res, { ok: false, code: 'THREAD_ARCHIVED', error: `Thread "${thread.title}" is archived and read-only.` }, 409, req);
      return true;
    }
    try {
      const body = await readStrictBody(ctx, ['prompt', 'content', 'inlineMarkup', 'inputSource']);
      if ((body.inlineMarkup || body.inputSource) && refuseWithoutOperator(ctx, deps.operator, 'Saving a marked or dictated note')) return true;
      let inlineMarkup;
      if (body.inlineMarkup !== undefined) {
        try { inlineMarkup = checkedThreadMarkup(threadId, body.inlineMarkup); }
        catch { invalid('Invalid or changed thread markup.'); }
      }
      if (body.inputSource !== undefined && body.inputSource !== 'voice') invalid('Invalid note source.');
      const text = String(body.prompt ?? body.content ?? '').trim();
      if (!text) invalid('prompt is required.');
      if (text.length > 16_000) invalid('prompt exceeds 16,000 characters.');
      const map = readTurnsMap();
      if (!map || !turnsFile || !deps.mcpGatewayStateDir) return unavailable();
      if (!isShared && deps.manager.getThread(threadId)?.archived) {
        sendJson(res, { ok: false, code: 'THREAD_ARCHIVED', error: 'Thread is archived and read-only.' }, 409, req);
        return true;
      }
      const existing = map[threadId] ?? [];
      const now = new Date().toISOString();
      const userTurn: ThreadTurn = {
        id: `turn-u-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        threadId,
        role: 'user',
        ...(inlineMarkup ? { inlineMarkup } : {}),
        ...(body.inputSource === 'voice' ? { inputSource: 'voice' as const } : {}),
        content: text,
        createdAt: now,
      };
      const acknowledgement: ThreadTurn = {
        id: 'turn-system-' + userTurn.id,
        threadId,
        role: 'system',
        content: 'Note saved to this thread. No model ran. Use Custom Jobs to run an agent or Terminal to execute commands.',
        createdAt: new Date().toISOString(),
      };
      // Bound responses, never the archive. Replace the journal atomically.
      const nextList = [...existing, userTurn, acknowledgement];
      map[threadId] = nextList;
      mkdirSync(deps.mcpGatewayStateDir, { recursive: true });
      const temp = turnsFile + '.' + randomUUID() + '.tmp';
      try {
        writeFileSync(temp, JSON.stringify(map), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        renameSync(temp, turnsFile);
      } finally {
        rmSync(temp, { force: true });
      }
      sendJson(res, { ok: true, threadId, ...page(nextList, nextList.length, 100), latest: acknowledgement }, 201, req);
    } catch (err) {
      sendRouteError(ctx, err);
    }
    return true;
  }

  return false;
}
