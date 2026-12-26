// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 34 / AO-34A — T3-Inspired Thread Workbench, Parallel Multi-Model Compare,
 * Unified Live Diff-to-PR, and 4 Governance-Bounded Permission Modes.
 *
 * Security invariant: Even in `full-access` mode, irreversible external or financial
 * operations (`git_pr`, `spend`, `destructive_delete`) remain permanently bound to
 * verified `DecisionReceipt` approval (`GOVERNANCE_RECEIPT_NON_REMOVABLE`).
 */

import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  isProjectThreadRole,
  isThreadBossMode,
  PROJECT_HARD_MAX_CHILD_DEPTH,
  type ProjectThreadProvenance,
  type ProjectThreadRole,
  type ThreadBossMode,
  type ThreadTeamPresetProvenance,
} from './lobby-protocol.js';

export type WorkbenchPermissionMode =
  | 'supervised'
  | 'auto-accept-edits'
  | 'policy-auto'
  | 'full-access';

export interface PermissionModeMeta {
  id: WorkbenchPermissionMode;
  label: string;
  shortLabel: string;
  description: string;
  autoApproveReads: boolean;
  autoApproveEdits: boolean;
  autoApproveSafeShell: boolean;
  requiresReceiptForGovernanceGates: true;
}

export const WORKBENCH_PERMISSION_MODES: Record<WorkbenchPermissionMode, PermissionModeMeta> = {
  supervised: {
    id: 'supervised',
    label: 'Supervised (Ask Before Edits & Commands)',
    shortLabel: 'Supervised',
    description: 'Agent proposes file edits and shell commands; you approve each step before execution.',
    autoApproveReads: true,
    autoApproveEdits: false,
    autoApproveSafeShell: false,
    requiresReceiptForGovernanceGates: true,
  },
  'auto-accept-edits': {
    id: 'auto-accept-edits',
    label: 'Auto-Accept Edits (Gate Shell & PRs)',
    shortLabel: 'Auto-Edits',
    description: 'Automatically applies workspace file edits inside the isolated worktree while gating shell commands and PRs.',
    autoApproveReads: true,
    autoApproveEdits: true,
    autoApproveSafeShell: false,
    requiresReceiptForGovernanceGates: true,
  },
  'policy-auto': {
    id: 'policy-auto',
    label: 'Policy-Auto (Verifier-Gated Autonomy)',
    shortLabel: 'Policy-Auto',
    description: 'Runs edits and allowlisted test/build commands inside the worktree automatically; gates PRs and spends via DecisionReceipts.',
    autoApproveReads: true,
    autoApproveEdits: true,
    autoApproveSafeShell: true,
    requiresReceiptForGovernanceGates: true,
  },
  'full-access': {
    id: 'full-access',
    label: 'Full Access (Worktree-Autonomous, Receipts Still Enforced)',
    shortLabel: 'Full Access',
    description: 'Full local worktree autonomy for rapid iteration; financial spends, PR pushes, and destructive actions still require a verified DecisionReceipt.',
    autoApproveReads: true,
    autoApproveEdits: true,
    autoApproveSafeShell: true,
    requiresReceiptForGovernanceGates: true,
  },
};

/**
 * Where a thread's edits live.
 * - `dedicated`: its own Git worktree and branch (`worktreePath` / `branch`).
 * - `shared`: the project directory itself, shared with the operator and every other shared
 *   thread. A shared thread owns no branch (`branch: null`); whatever is checked out applies.
 */
export type WorkbenchWorkspaceMode = 'dedicated' | 'shared';

export const WORKBENCH_ERROR_CODES = {
  THREAD_NOT_FOUND: 'THREAD_NOT_FOUND',
  THREAD_CONFLICTING_BRANCH: 'THREAD_CONFLICTING_BRANCH',
  THREAD_EMPTY_DIFF: 'THREAD_EMPTY_DIFF',
  GOVERNANCE_RECEIPT_NON_REMOVABLE: 'GOVERNANCE_RECEIPT_NON_REMOVABLE',
  PERMISSION_APPROVAL_REQUIRED: 'PERMISSION_APPROVAL_REQUIRED',
  INVALID_COMPARE_VARIANTS: 'INVALID_COMPARE_VARIANTS',
} as const;

export interface WorkbenchDiffFile {
  path: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  additions: number;
  deletions: number;
  patch: string;
}

export interface WorkbenchMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  provider: string;
  model: string;
  content: string;
  createdAt: string;
}

export interface WorkbenchThread {
  threadId: string;
  title: string;
  projectDir: string;
  provider: string;
  model: string;
  permissionMode: WorkbenchPermissionMode;
  workspaceMode: WorkbenchWorkspaceMode;
  /** Dedicated threads: the worktree branch. Shared threads own no branch (`null`). */
  branch: string | null;
  /** Dedicated threads: the worktree directory. Shared threads: the project directory. */
  worktreePath: string;
  compareGroupId?: string;
  /** Publication operations started from this thread (durable thread <-> operation binding). */
  publicationOperationIds?: string[];
  /** Phase 43 unified Thread team, preset provenance, and per-thread Boss fields. */
  assignedAgents?: string[];
  teamPreset?: ThreadTeamPresetProvenance | null;
  bossMode?: ThreadBossMode;
  bossAgentId?: string | null;
  lobbyRoomId?: string;
  linkedPhaseId?: string | null;
  linkedSprintId?: string | null;
  archived?: boolean;
  archivedAt?: string | null;
  /**
   * Phase 47 / Sprint 47.0.0 optional Project scope bindings.
   * INVARIANT: `projectDir` remains the filesystem path and is NEVER overloaded as `projectId`.
   */
  projectId?: string | null;
  parentThreadId?: string | null;
  threadRole?: ProjectThreadRole;
  threadDepth?: number;
  linkedTaskId?: string | null;
  linkedWorkUnitId?: string | null;
  contextRevision?: number | null;
  provenance?: ProjectThreadProvenance | null;
  revision?: number;
  status: 'idle' | 'running' | 'awaiting_approval' | 'completed';
  messages: WorkbenchMessage[];
  diffFiles: WorkbenchDiffFile[];
  diffSha256: string | null;
  handoffHistory: Array<{ fromProvider: string; fromModel: string; toProvider: string; toModel: string; at: string }>;
  createdAt: string;
  updatedAt: string;
}

export interface ThreadActionEvaluation {
  allowed: boolean;
  requiresApproval: boolean;
  code: string;
  reason: string;
  permissionMode: WorkbenchPermissionMode;
}

export interface OneClickPrPlan {
  ok: true;
  threadId: string;
  branch: string;
  baseBranch: string;
  commitMessage: string;
  prTitle: string;
  prBodySummary: string;
  filesChanged: number;
  additions: number;
  deletions: number;
  diffSha256: string;
  preparedAt: string;
}

function slugifyBranchSegment(raw: string): string {
  const s = String(raw || 'thread')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return s || 'thread';
}

function computeDiffDigest(files: WorkbenchDiffFile[]): string {
  const canonical = files
    .slice()
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((f) => ({ path: f.path, status: f.status, additions: f.additions, deletions: f.deletions, patch: f.patch }));
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

const THREAD_ID_RE = /^thr_[A-Za-z0-9_-]{4,64}$/;

export interface ThreadWorkbenchManagerOptions {
  /**
   * JSON file the threads persist to (atomic write: temp file + fsync + rename, mode 0600).
   * Omitted: threads live in memory only.
   */
  stateFile?: string;
}

function isWorkspaceMode(v: unknown): v is WorkbenchWorkspaceMode {
  return v === 'dedicated' || v === 'shared';
}

/** Accept only well-formed thread records from disk; older records without `workspaceMode` are dedicated. */
function normalizeLoadedThread(raw: unknown): WorkbenchThread | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.threadId !== 'string' || !THREAD_ID_RE.test(r.threadId)) return null;
  if (typeof r.projectDir !== 'string' || typeof r.worktreePath !== 'string') return null;
  const workspaceMode: WorkbenchWorkspaceMode = isWorkspaceMode(r.workspaceMode) ? r.workspaceMode : 'dedicated';
  const permissionMode = typeof r.permissionMode === 'string' && r.permissionMode in WORKBENCH_PERMISSION_MODES
    ? (r.permissionMode as WorkbenchPermissionMode)
    : 'supervised';
  const branch = workspaceMode === 'shared' ? null : typeof r.branch === 'string' && r.branch ? r.branch : null;
  if (workspaceMode === 'dedicated' && !branch) return null;
  const now = new Date().toISOString();
  return {
    threadId: r.threadId,
    title: typeof r.title === 'string' ? r.title : 'Untitled Thread',
    projectDir: r.projectDir,
    provider: typeof r.provider === 'string' ? r.provider : '',
    model: typeof r.model === 'string' ? r.model : '',
    permissionMode,
    workspaceMode,
    branch,
    worktreePath: workspaceMode === 'shared' ? r.projectDir : r.worktreePath,
    ...(typeof r.compareGroupId === 'string' ? { compareGroupId: r.compareGroupId } : {}),
    ...(Array.isArray(r.publicationOperationIds)
      ? { publicationOperationIds: r.publicationOperationIds.filter((x): x is string => typeof x === 'string').slice(-50) }
      : {}),
    ...(Array.isArray(r.assignedAgents)
      ? { assignedAgents: [...new Set(r.assignedAgents.filter((x): x is string => typeof x === 'string' && x.trim().length > 0))] }
      : {}),
    ...(r.teamPreset && typeof r.teamPreset === 'object' ? { teamPreset: r.teamPreset as ThreadTeamPresetProvenance } : {}),
    ...(isThreadBossMode(r.bossMode) ? { bossMode: r.bossMode } : {}),
    ...(typeof r.bossAgentId === 'string' || r.bossAgentId === null ? { bossAgentId: r.bossAgentId as string | null } : {}),
    ...(typeof r.lobbyRoomId === 'string' && r.lobbyRoomId.trim() ? { lobbyRoomId: r.lobbyRoomId.trim() } : {}),
    ...(typeof r.linkedPhaseId === 'string' || r.linkedPhaseId === null ? { linkedPhaseId: r.linkedPhaseId as string | null } : {}),
    ...(typeof r.linkedSprintId === 'string' || r.linkedSprintId === null ? { linkedSprintId: r.linkedSprintId as string | null } : {}),
    ...(typeof r.archived === 'boolean' ? { archived: r.archived } : {}),
    ...(typeof r.archivedAt === 'string' || r.archivedAt === null ? { archivedAt: r.archivedAt as string | null } : {}),
    projectId: typeof r.projectId === 'string' && r.projectId.trim() ? r.projectId.trim() : null,
    parentThreadId: typeof r.parentThreadId === 'string' && r.parentThreadId.trim() ? r.parentThreadId.trim() : null,
    threadRole: isProjectThreadRole(r.threadRole)
      ? r.threadRole
      : typeof r.projectId === 'string' && r.projectId.trim()
        ? (typeof r.parentThreadId === 'string' && r.parentThreadId.trim() ? 'project_child' : 'project_root')
        : 'standalone',
    threadDepth: typeof r.threadDepth === 'number' && Number.isFinite(r.threadDepth)
      ? Math.max(0, Math.min(PROJECT_HARD_MAX_CHILD_DEPTH, Math.floor(r.threadDepth)))
      : 0,
    ...(typeof r.linkedTaskId === 'string' || r.linkedTaskId === null ? { linkedTaskId: r.linkedTaskId as string | null } : {}),
    ...(typeof r.linkedWorkUnitId === 'string' || r.linkedWorkUnitId === null ? { linkedWorkUnitId: r.linkedWorkUnitId as string | null } : {}),
    ...(typeof r.contextRevision === 'number' || r.contextRevision === null ? { contextRevision: r.contextRevision as number | null } : {}),
    ...(r.provenance && typeof r.provenance === 'object' ? { provenance: r.provenance as ProjectThreadProvenance } : {}),
    revision: typeof r.revision === 'number' && Number.isInteger(r.revision) && r.revision >= 1 ? r.revision : 1,
    // A thread that was running when the Panel stopped is not running any more.
    status: r.status === 'completed' ? 'completed' : 'idle',
    messages: Array.isArray(r.messages) ? (r.messages as WorkbenchMessage[]) : [],
    diffFiles: Array.isArray(r.diffFiles) ? (r.diffFiles as WorkbenchDiffFile[]) : [],
    diffSha256: typeof r.diffSha256 === 'string' ? r.diffSha256 : null,
    handoffHistory: Array.isArray(r.handoffHistory) ? (r.handoffHistory as WorkbenchThread['handoffHistory']) : [],
    createdAt: typeof r.createdAt === 'string' ? r.createdAt : now,
    updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : now,
  };
}

export class ThreadWorkbenchManager {
  private readonly threads = new Map<string, WorkbenchThread>();
  private readonly stateFile: string | undefined;

  constructor(options: ThreadWorkbenchManagerOptions = {}) {
    this.stateFile = options.stateFile;
    if (this.stateFile) this.load(this.stateFile);
  }

  private load(file: string): void {
    if (!existsSync(file)) return;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as { threads?: unknown };
      const list = Array.isArray(parsed?.threads) ? parsed.threads : [];
      for (const raw of list) {
        const t = normalizeLoadedThread(raw);
        if (t) this.threads.set(t.threadId, t);
      }
    } catch (err) {
      // Never silently drop threads: keep the unreadable file next to the state for recovery.
      const quarantined = `${file}.corrupt-${Date.now()}`;
      try {
        renameSync(file, quarantined);
      } catch {
        // best effort
      }
      console.warn(
        `[thread-workbench] Thread state was unreadable (${err instanceof Error ? err.message : String(err)}); moved to ${quarantined}.`,
      );
    }
  }

  /** Atomically rewrite the state file (no-op for in-memory managers). */
  private persist(): void {
    if (!this.stateFile) return;
    mkdirSync(dirname(this.stateFile), { recursive: true });
    const tmp = `${this.stateFile}.${randomUUID()}.tmp`;
    const fd = openSync(tmp, 'w', 0o600);
    try {
      writeSync(fd, `${JSON.stringify({ version: 1, threads: Array.from(this.threads.values()) }, null, 2)}\n`, null, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.stateFile);
  }

  /** A fresh, unused thread id (lets callers create a worktree before the thread is recorded). */
  allocateThreadId(): string {
    for (;;) {
      const id = `thr_${randomUUID().slice(0, 8)}`;
      if (!this.threads.has(id)) return id;
    }
  }

  createThread(input: {
    title: string;
    projectDir: string;
    provider: string;
    model: string;
    permissionMode?: WorkbenchPermissionMode;
    branch?: string;
    compareGroupId?: string;
    /** Pre-allocated id (see `allocateThreadId`). */
    threadId?: string;
    /** Default `dedicated` (proposed `.agent-os/worktrees/<threadId>` path unless `worktreePath` is given). */
    workspaceMode?: WorkbenchWorkspaceMode;
    worktreePath?: string;
    assignedAgents?: string[];
    teamPreset?: ThreadTeamPresetProvenance | null;
    bossMode?: ThreadBossMode;
    bossAgentId?: string | null;
    lobbyRoomId?: string;
    linkedPhaseId?: string | null;
    linkedSprintId?: string | null;
    projectId?: string | null;
    parentThreadId?: string | null;
    threadRole?: ProjectThreadRole;
    threadDepth?: number;
    linkedTaskId?: string | null;
    linkedWorkUnitId?: string | null;
    contextRevision?: number | null;
    provenance?: ProjectThreadProvenance | null;
  }): WorkbenchThread {
    if (input.threadId !== undefined && (!THREAD_ID_RE.test(input.threadId) || this.threads.has(input.threadId))) {
      throw new Error(`${WORKBENCH_ERROR_CODES.THREAD_CONFLICTING_BRANCH}: Thread id "${input.threadId}" is invalid or already in use.`);
    }
    const threadId = input.threadId ?? this.allocateThreadId();
    const now = new Date().toISOString();
    const workspaceMode: WorkbenchWorkspaceMode = input.workspaceMode ?? 'dedicated';
    const branch = workspaceMode === 'shared'
      ? null
      : input.branch?.trim() || `agent-thread/${slugifyBranchSegment(input.title)}-${threadId.slice(4)}`;
    if (branch) {
      for (const existing of this.threads.values()) {
        if (existing.branch === branch && existing.status === 'running') {
          throw new Error(`${WORKBENCH_ERROR_CODES.THREAD_CONFLICTING_BRANCH}: Branch "${branch}" is actively locked by running thread ${existing.threadId}.`);
        }
      }
    }
    const mode: WorkbenchPermissionMode = input.permissionMode && WORKBENCH_PERMISSION_MODES[input.permissionMode]
      ? input.permissionMode
      : 'supervised';

    const thread: WorkbenchThread = {
      threadId,
      title: input.title.trim() || 'Untitled Thread',
      projectDir: input.projectDir,
      provider: input.provider,
      model: input.model,
      permissionMode: mode,
      workspaceMode,
      branch,
      worktreePath: workspaceMode === 'shared'
        ? input.projectDir
        : input.worktreePath ?? `${input.projectDir.replace(/[\\/]+$/, '')}/.agent-os/worktrees/${threadId}`,
      ...(input.compareGroupId ? { compareGroupId: input.compareGroupId } : {}),
      assignedAgents: Array.isArray(input.assignedAgents) ? [...new Set(input.assignedAgents.map(String).filter(Boolean))] : [],
      teamPreset: input.teamPreset ?? null,
      bossMode: isThreadBossMode(input.bossMode) ? input.bossMode : 'inherit',
      bossAgentId: input.bossMode === 'assigned' && input.bossAgentId ? input.bossAgentId : null,
      ...(input.lobbyRoomId ? { lobbyRoomId: input.lobbyRoomId } : {}),
      linkedPhaseId: input.linkedPhaseId ?? null,
      linkedSprintId: input.linkedSprintId ?? null,
      archived: false,
      archivedAt: null,
      projectId: typeof input.projectId === 'string' && input.projectId.trim() ? input.projectId.trim() : null,
      parentThreadId: typeof input.parentThreadId === 'string' && input.parentThreadId.trim() ? input.parentThreadId.trim() : null,
      threadRole: isProjectThreadRole(input.threadRole)
        ? input.threadRole
        : input.projectId
          ? (input.parentThreadId ? 'project_child' : 'project_root')
          : 'standalone',
      threadDepth:
        typeof input.threadDepth === 'number' && Number.isFinite(input.threadDepth)
          ? Math.max(0, Math.min(PROJECT_HARD_MAX_CHILD_DEPTH, Math.floor(input.threadDepth)))
          : input.parentThreadId
            ? 1
            : 0,
      linkedTaskId: input.linkedTaskId ?? null,
      linkedWorkUnitId: input.linkedWorkUnitId ?? null,
      contextRevision: input.contextRevision ?? null,
      provenance: input.provenance ?? null,
      revision: 1,
      status: 'idle',
      messages: [],
      diffFiles: [],
      diffSha256: null,
      handoffHistory: [],
      createdAt: now,
      updatedAt: now,
    };
    this.threads.set(threadId, thread);
    this.persist();
    return thread;
  }

  getThread(threadId: string): WorkbenchThread | undefined {
    return this.threads.get(threadId);
  }

  listThreads(): WorkbenchThread[] {
    return Array.from(this.threads.values()).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /** Remove a thread record (used to roll back a creation whose worktree could not be made). */
  removeThread(threadId: string): boolean {
    const removed = this.threads.delete(threadId);
    if (removed) this.persist();
    return removed;
  }

  /**
   * Bind an existing standalone thread to a Project (explicit two-step migration only).
   * Preserves `projectDir` (filesystem path) completely untouched and increments `revision`.
   */
  bindThreadToProject(
    threadId: string,
    binding: {
      projectId: string;
      parentThreadId: string;
      threadDepth: number;
      expectedRevision?: number;
      provenance?: ProjectThreadProvenance | null;
    },
  ): WorkbenchThread {
    const t = this.requireMutableThread(threadId);
    const currentRev = t.revision ?? 1;
    if (binding.expectedRevision !== undefined && currentRev !== binding.expectedRevision) {
      throw new Error(`THREAD_REVISION_CONFLICT: Expected thread revision ${binding.expectedRevision}, found ${currentRev}.`);
    }
    if (t.projectId && t.projectId !== binding.projectId) {
      throw new Error(`THREAD_ALREADY_IN_PROJECT: Thread "${threadId}" already belongs to project "${t.projectId}".`);
    }
    t.projectId = binding.projectId;
    t.parentThreadId = binding.parentThreadId;
    t.threadRole = 'project_child';
    t.threadDepth = Math.max(1, Math.min(PROJECT_HARD_MAX_CHILD_DEPTH, Math.floor(binding.threadDepth)));
    if (binding.provenance !== undefined) t.provenance = binding.provenance;
    t.revision = currentRev + 1;
    t.updatedAt = new Date().toISOString();
    this.persist();
    return t;
  }

  private requireMutableThread(threadId: string): WorkbenchThread {
    const t = this.requireThread(threadId);
    if (t.archived) {
      throw new Error('THREAD_ARCHIVED: Cannot modify an archived thread.');
    }
    return t;
  }

  /** Update Phase 43 team assignment, preset provenance, and per-thread Boss configuration. */
  updateThreadCoordination(
    threadId: string,
    patch: {
      title?: string;
      assignedAgents?: string[];
      teamPreset?: ThreadTeamPresetProvenance | null;
      bossMode?: ThreadBossMode;
      bossAgentId?: string | null;
      lobbyRoomId?: string;
      linkedPhaseId?: string | null;
      linkedSprintId?: string | null;
    },
  ): WorkbenchThread {
    const t = this.requireMutableThread(threadId);
    if (typeof patch.title === 'string' && patch.title.trim()) t.title = patch.title.trim();
    if (Array.isArray(patch.assignedAgents)) {
      t.assignedAgents = [...new Set(patch.assignedAgents.map((s) => String(s).trim()).filter(Boolean))];
    }
    if (patch.teamPreset !== undefined) t.teamPreset = patch.teamPreset;
    if (isThreadBossMode(patch.bossMode)) {
      t.bossMode = patch.bossMode;
      if (patch.bossMode !== 'assigned') t.bossAgentId = null;
    }
    if (patch.bossAgentId !== undefined) {
      t.bossAgentId = (t.bossMode ?? 'inherit') === 'assigned' && patch.bossAgentId ? patch.bossAgentId : null;
    }
    if (typeof patch.lobbyRoomId === 'string' && patch.lobbyRoomId.trim()) t.lobbyRoomId = patch.lobbyRoomId.trim();
    if (patch.linkedPhaseId !== undefined) t.linkedPhaseId = patch.linkedPhaseId;
    if (patch.linkedSprintId !== undefined) t.linkedSprintId = patch.linkedSprintId;
    t.updatedAt = new Date().toISOString();
    this.persist();
    return t;
  }

  /** Non-destructively archive a Desktop thread while preserving all messages and diff audit history. */
  archiveThread(threadId: string): WorkbenchThread {
    const t = this.requireThread(threadId);
    const now = new Date().toISOString();
    t.archived = true;
    t.archivedAt = t.archivedAt ?? now;
    t.status = 'completed';
    t.updatedAt = now;
    this.persist();
    return t;
  }

  /**
   * Re-point a thread's workspace: after recreating its dedicated worktree, or after the operator
   * explicitly converts it to the shared project directory.
   */
  setWorkspace(
    threadId: string,
    next: { workspaceMode: 'dedicated'; branch: string; worktreePath: string } | { workspaceMode: 'shared' },
  ): WorkbenchThread {
    const t = this.requireMutableThread(threadId);
    if (next.workspaceMode === 'shared') {
      t.workspaceMode = 'shared';
      t.branch = null;
      t.worktreePath = t.projectDir;
    } else {
      if (!next.branch.trim() || !next.worktreePath.trim()) {
        throw new Error('Dedicated workspaces need a branch and a worktree path.');
      }
      t.workspaceMode = 'dedicated';
      t.branch = next.branch;
      t.worktreePath = next.worktreePath;
    }
    t.updatedAt = new Date().toISOString();
    this.persist();
    return t;
  }

  /** Durably bind a publication operation to its thread (idempotent). */
  bindPublicationOperation(threadId: string, operationId: string): void {
    const t = this.threads.get(threadId);
    if (!t) return;
    const ids = t.publicationOperationIds ?? [];
    if (ids.includes(operationId)) return;
    t.publicationOperationIds = [...ids, operationId].slice(-50);
    this.persist();
  }

  setPermissionMode(threadId: string, mode: WorkbenchPermissionMode): WorkbenchThread {
    const t = this.requireMutableThread(threadId);
    t.permissionMode = WORKBENCH_PERMISSION_MODES[mode] ? mode : 'supervised';
    t.updatedAt = new Date().toISOString();
    this.persist();
    return t;
  }

  switchThreadModel(threadId: string, next: { provider: string; model: string }): WorkbenchThread {
    const t = this.requireMutableThread(threadId);
    const now = new Date().toISOString();
    t.handoffHistory.push({
      fromProvider: t.provider,
      fromModel: t.model,
      toProvider: next.provider,
      toModel: next.model,
      at: now,
    });
    t.provider = next.provider;
    t.model = next.model;
    t.updatedAt = now;
    this.persist();
    return t;
  }

  appendMessage(threadId: string, role: 'user' | 'assistant' | 'system', content: string): WorkbenchMessage {
    const t = this.requireMutableThread(threadId);
    const msg: WorkbenchMessage = {
      id: `msg_${randomUUID().slice(0, 8)}`,
      role,
      provider: t.provider,
      model: t.model,
      content,
      createdAt: new Date().toISOString(),
    };
    t.messages.push(msg);
    t.updatedAt = msg.createdAt;
    this.persist();
    return msg;
  }

  spawnParallelModelCompare(input: {
    prompt: string;
    projectDir: string;
    titlePrefix?: string;
    permissionMode?: WorkbenchPermissionMode;
    variants: Array<{ provider: string; model: string }>;
  }): { compareGroupId: string; threads: WorkbenchThread[] } {
    if (!Array.isArray(input.variants) || input.variants.length < 2 || input.variants.length > 4) {
      throw new Error(`${WORKBENCH_ERROR_CODES.INVALID_COMPARE_VARIANTS}: Parallel compare requires 2 to 4 model variants.`);
    }
    const compareGroupId = `cmp_${randomUUID().slice(0, 8)}`;
    const threads: WorkbenchThread[] = [];
    for (const v of input.variants) {
      const t = this.createThread({
        title: `${input.titlePrefix || 'Compare'} (${v.provider}/${v.model})`,
        projectDir: input.projectDir,
        provider: v.provider,
        model: v.model,
        permissionMode: input.permissionMode ?? 'auto-accept-edits',
        compareGroupId,
      });
      this.appendMessage(t.threadId, 'user', input.prompt);
      threads.push(t);
    }
    return { compareGroupId, threads };
  }

  recordWorktreeDiff(threadId: string, files: WorkbenchDiffFile[]): { diffSha256: string; additions: number; deletions: number } {
    const t = this.requireMutableThread(threadId);
    t.diffFiles = files.map((f) => ({ ...f }));
    t.diffSha256 = files.length > 0 ? computeDiffDigest(t.diffFiles) : null;
    t.updatedAt = new Date().toISOString();
    this.persist();
    const additions = t.diffFiles.reduce((acc, f) => acc + Math.max(0, f.additions), 0);
    const deletions = t.diffFiles.reduce((acc, f) => acc + Math.max(0, f.deletions), 0);
    return { diffSha256: t.diffSha256 ?? '', additions, deletions };
  }

  evaluateThreadAction(
    threadId: string,
    action: {
      kind: 'read' | 'file_edit' | 'shell_exec' | 'git_pr' | 'spend' | 'destructive_delete';
      receiptVerified?: boolean;
    },
  ): ThreadActionEvaluation {
    const t = this.requireThread(threadId);
    const meta = WORKBENCH_PERMISSION_MODES[t.permissionMode];

    // Non-removable governance gate: irreversible external / financial / destructive actions ALWAYS require a receipt
    if (action.kind === 'git_pr' || action.kind === 'spend' || action.kind === 'destructive_delete') {
      if (action.receiptVerified) {
        return {
          allowed: true,
          requiresApproval: false,
          code: 'APPROVED_WITH_RECEIPT',
          reason: `Action "${action.kind}" authorized by verified DecisionReceipt.`,
          permissionMode: t.permissionMode,
        };
      }
      return {
        allowed: false,
        requiresApproval: true,
        code: WORKBENCH_ERROR_CODES.GOVERNANCE_RECEIPT_NON_REMOVABLE,
        reason: `Action "${action.kind}" requires a verified human DecisionReceipt even in "${t.permissionMode}" mode.`,
        permissionMode: t.permissionMode,
      };
    }

    if (action.kind === 'read') {
      return {
        allowed: true,
        requiresApproval: false,
        code: 'ALLOW_READ',
        reason: 'Read-only inspection allowed in all modes.',
        permissionMode: t.permissionMode,
      };
    }

    if (action.kind === 'file_edit') {
      if (meta.autoApproveEdits || action.receiptVerified) {
        return {
          allowed: true,
          requiresApproval: false,
          code: 'ALLOW_EDIT',
          reason: t.workspaceMode === 'shared'
            ? `File edits in the shared project directory permitted under "${t.permissionMode}".`
            : `File edits inside isolated worktree ${t.branch} permitted under "${t.permissionMode}".`,
          permissionMode: t.permissionMode,
        };
      }
      return {
        allowed: false,
        requiresApproval: true,
        code: WORKBENCH_ERROR_CODES.PERMISSION_APPROVAL_REQUIRED,
        reason: 'Supervised mode requires approval before modifying workspace files.',
        permissionMode: t.permissionMode,
      };
    }

    // shell_exec
    if (meta.autoApproveSafeShell || action.receiptVerified) {
      return {
        allowed: true,
        requiresApproval: false,
        code: 'ALLOW_SHELL',
        reason: `Allowlisted worktree shell execution permitted under "${t.permissionMode}".`,
        permissionMode: t.permissionMode,
      };
    }
    return {
      allowed: false,
      requiresApproval: true,
      code: WORKBENCH_ERROR_CODES.PERMISSION_APPROVAL_REQUIRED,
      reason: `Mode "${t.permissionMode}" requires approval before running shell commands.`,
      permissionMode: t.permissionMode,
    };
  }

  prepareOneClickPr(
    threadId: string,
    input: { baseBranch?: string; title?: string; decisionReceiptVerified: boolean },
  ): OneClickPrPlan {
    const t = this.requireThread(threadId);
    const gate = this.evaluateThreadAction(threadId, {
      kind: 'git_pr',
      receiptVerified: input.decisionReceiptVerified,
    });
    if (!gate.allowed) {
      throw new Error(`${gate.code}: ${gate.reason}`);
    }
    if (!t.branch) {
      throw new Error(`${WORKBENCH_ERROR_CODES.THREAD_CONFLICTING_BRANCH}: Thread ${threadId} uses the shared workspace and owns no branch; publish its changes from the exact-tree review instead.`);
    }
    if (t.diffFiles.length === 0 || !t.diffSha256) {
      throw new Error(`${WORKBENCH_ERROR_CODES.THREAD_EMPTY_DIFF}: Thread ${threadId} has no staged worktree changes to open a PR.`);
    }
    const additions = t.diffFiles.reduce((acc, f) => acc + Math.max(0, f.additions), 0);
    const deletions = t.diffFiles.reduce((acc, f) => acc + Math.max(0, f.deletions), 0);
    const prTitle = input.title?.trim() || `${t.title}`;
    return {
      ok: true,
      threadId: t.threadId,
      branch: t.branch,
      baseBranch: input.baseBranch?.trim() || 'main',
      commitMessage: `feat(thread): ${prTitle}`,
      prTitle,
      prBodySummary: `Automated 1-Click Worktree PR from thread ${t.threadId} (${t.provider}/${t.model}): ${t.diffFiles.length} file(s), +${additions}/-${deletions}, diffSha256=${t.diffSha256}.`,
      filesChanged: t.diffFiles.length,
      additions,
      deletions,
      diffSha256: t.diffSha256,
      preparedAt: new Date().toISOString(),
    };
  }

  private requireThread(threadId: string): WorkbenchThread {
    const t = this.threads.get(threadId);
    if (!t) throw new Error(`${WORKBENCH_ERROR_CODES.THREAD_NOT_FOUND}: Unknown thread "${threadId}".`);
    return t;
  }

  /** Compensating rollback for a failed cross-store atomic project create/child creation. */
  removeUncommittedThread(threadId: string): boolean {
    if (!this.threads.delete(threadId)) return false;
    this.persist();
    return true;
  }

  /** Compensating rollback reverting a thread back to standalone if project persistence fails. */
  rollbackProjectBinding(threadId: string, previousRevision?: number): WorkbenchThread | undefined {
    const t = this.threads.get(threadId);
    if (!t) return undefined;
    t.projectId = null;
    t.parentThreadId = null;
    t.threadRole = 'standalone';
    t.threadDepth = 0;
    if (previousRevision !== undefined) t.revision = previousRevision;
    t.updatedAt = new Date().toISOString();
    this.persist();
    return t;
  }
}
