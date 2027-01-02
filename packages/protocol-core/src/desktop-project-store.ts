// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 47 / Sprint 47.0.0 (WP-A) — Lockfile-Fenced CAS DesktopProjectStore.
 *
 * Persists Desktop Projects independently of `WorkbenchThread.projectDir` (filesystem path),
 * enforcing workspace isolation, monotonic per-project CAS revision fencing, durable idempotency
 * keys, atomic Root Thread creation, validated child Thread hierarchy (depth/cycle/cap),
 * two-step authorized standalone Thread migration (refusing `#general`), secret-free invariants,
 * and automatic pre-migration backup with verified rollback.
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  assertNoSecretMaterial,
  clampProjectConcurrencyLimits,
  DEFAULT_ROOM_ID,
  isProjectMemberRole,
  isProjectStatus,
  isProjectVisibility,
  PROJECT_HARD_MAX_CHILD_DEPTH,
  resolveProjectEffectiveBoss,
  validateProjectRepositoryScope,
  type ProjectConcurrencyLimits,
  type ProjectMember,
  type ProjectMemberRole,
  type ProjectRecord,
  type ProjectRepositoryScope,
  type ProjectScheduleConstraints,
  type ProjectStatus,
  type ProjectVisibility,
  type ThreadBossMode,
  type ThreadTeamPresetProvenance,
} from './lobby-protocol.js';
import { verifyDecisionReceiptEd25519, type DecisionReceipt } from './decision-receipts.js';
import {
  buildDeliveryRecord,
  verifyDeliveryRecordIntegrity,
  type ProjectDeliveryRecord,
} from './delivery-record.js';
import {
  VALID_DELIVERABLE_KINDS,
  VALID_OUTBOX_CONTROL_ACTIONS,
  VALID_OUTBOX_REPORT_STATUSES,
  VALID_PROJECT_DECISIONS,
  VALID_REVIEW_VERDICTS,
  assertNoSilentBillingSwitch,
  computeDraftPrApprovalTermsDigest,
  computeProjectApprovalTermsDigest,
  canAdvanceProjectDependency,
  evaluateProjectCompletionReadiness,
  hasAuthoritativeTestVerification,
  isHumanOnlyProjectCategory,
  normalizeLegacyOutboxRecord,
  pathsOverlapPrefix,
  projectActivationBlock,
  projectReviewMismatch,
  validateProjectDispatchBilling,
  redactOutboxForBoard,
  validateProjectPlanDag,
  verifyProjectScopedDecisionReceipt,
  type ProjectExecutionMode,
  type ProjectOutboxRecord,
  type ProjectPlanNode,
  type ProjectPlanSpec,
  type ProjectWorkUnitEvidence,
  type ProjectWorkUnitStatus,
  type VerificationProvenance,
} from './project-orchestration.js';
import type { VerificationVerdict } from './task-verifiers.js';
import { buildProjectDispatchContext, type ProjectContextItem } from './project-context.js';
import type { ThreadWorkbenchManager, WorkbenchThread } from './thread-workbench.js';
import {
  isClarificationCategory,
  type ProjectClarificationReplyRecord,
} from './process-flow-graph.js';

export const DESKTOP_PROJECT_STORE_SCHEMA_VERSION = 3 as const;

export class DesktopProjectError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(`${code}: ${message}`);
    this.name = 'DesktopProjectError';
    this.code = code;
    this.status = status;
  }
}

export interface DesktopProjectRequestRecord {
  request_id: string;
  project_id: string;
  lobby_id: string;
  root_thread_id: string;
  child_thread_id?: string | null;
  task_id?: string;
  operation_id?: string;
  operation_digest?: string;
  project_revision?: number;
  agent_id: string;
  category: string;
  title: string;
  description: string;
  status: 'pending' | 'approved' | 'rejected' | 'deferred' | 'answered';
  terms_digest: string;
  decided_by?: string;
  decided_at?: string;
  decision_notes?: string;
  reply_id?: string;
  answered_by?: string;
  answered_at?: string;
  decision_receipt?: DecisionReceipt | null;
  created_at: string;
  updated_at: string;
}

export interface DesktopProjectStoreFile {
  v9_upgrade?: { sourceVersion: '8.0.0' | '8.6.0'; targetVersion: '8.6.0' | '9.0.0'; recoveryEpoch: number; backupSha256: string };
  v8_upgrade?: { sourceVersion: string; version: number };
  schemaVersion: number;
  projects: ProjectRecord[];
  idempotencyKeys: Record<string, { projectId: string; createdAt: string }>;
  plans?: ProjectPlanSpec[];
  outbox?: ProjectOutboxRecord[];
  requests?: DesktopProjectRequestRecord[];
  clarificationReplies?: ProjectClarificationReplyRecord[];
  consumedReceiptDigests?: string[];
  contextItems?: ProjectContextItem[];
  forgeState?: Record<string, unknown> | null;
  deliveryRecords?: Record<string, ProjectDeliveryRecord>;
}

export interface CreateDesktopProjectInput {
  workspaceDir: string;
  name: string;
  goal: string;
  description?: string;
  ownerId: string;
  visibility?: ProjectVisibility;
  governingPolicyRef?: string;
  repositoryScope?: ProjectRepositoryScope | null;
  selectedRosterIds?: string[];
  teamPreset?: ThreadTeamPresetProvenance | null;
  bossAgentId?: string | null;
  limits?: Partial<ProjectConcurrencyLimits> | null;
  credentialProfileRefs?: string[];
  scheduleConstraints?: ProjectScheduleConstraints;
  idempotencyKey?: string;
  provider?: string;
  model?: string;
}

export interface UpdateDesktopProjectInput {
  expectedRevision: number;
  name?: string;
  goal?: string;
  description?: string;
  visibility?: ProjectVisibility;
  governingPolicyRef?: string;
  repositoryScope?: ProjectRepositoryScope | null;
  selectedRosterIds?: string[];
  teamPreset?: ThreadTeamPresetProvenance | null;
  bossAgentId?: string | null;
  limits?: Partial<ProjectConcurrencyLimits> | null;
  credentialProfileRefs?: string[];
  scheduleConstraints?: ProjectScheduleConstraints;
}

export interface AttachThreadPreviewResult {
  projectId: string;
  threadId: string;
  projectRevision: number;
  threadRevision: number;
  currentScope: 'standalone';
  targetParentThreadId: string;
  targetDepth: number;
  visibilityDelta: string;
  hasActiveWork: boolean;
  previewDigest: string;
}

function normalizeWorkspaceScope(workspaceDir: string): string {
  const trimmed = String(workspaceDir ?? '').trim();
  if (!trimmed) throw new DesktopProjectError('WORKSPACE_REQUIRED', 'workspaceDir is required.', 400);
  return resolve(trimmed);
}

function canonicalWorkspaceLobbyId(workspaceDir: string): string {
  const norm = normalizeWorkspaceScope(workspaceDir);
  const hash = createHash('sha256').update(norm.toLowerCase()).digest('hex').slice(0, 16);
  return `desktop:${hash}`;
}

export class DesktopProjectStore {
  private readonly stateFile: string | undefined;
  private readonly lockFile: string | undefined;
  private projects = new Map<string, ProjectRecord>();
  private idempotencyKeys = new Map<string, { projectId: string; createdAt: string }>();
  private plans = new Map<string, ProjectPlanSpec>();
  private outbox = new Map<string, ProjectOutboxRecord>();
  private requests = new Map<string, DesktopProjectRequestRecord>();
  private clarificationReplies = new Map<string, ProjectClarificationReplyRecord>();
  private consumedReceiptDigests = new Set<string>();
  private contextItems = new Map<string, ProjectContextItem>();
  private forgeState: Record<string, unknown> | null = null;
  private deliveryRecords = new Map<string, ProjectDeliveryRecord>();
  private lastBackupPath: string | null = null;

  constructor(options: { stateFile?: string } = {}) {
    this.stateFile = options.stateFile;
    this.lockFile = options.stateFile ? `${options.stateFile}.lock` : undefined;
    if (this.stateFile) {
      this.withLock(() => this.loadAndMigrateFromDisk());
    }
  }

  getLastPreMigrationBackupPath(): string | null {
    return this.lastBackupPath;
  }

  /** Exclusive lockfile acquisition with stale-lock recovery (prevents concurrent write races). */
  private withLock<T>(fn: () => T): T {
    if (!this.lockFile) return fn();
    mkdirSync(dirname(this.lockFile), { recursive: true });
    const lockToken = `${process.pid}:${randomUUID()}`;
    const deadline = Date.now() + 5000;
    let acquired = false;
    while (!acquired) {
      try {
        const fd = openSync(this.lockFile, 'wx', 0o600);
        try {
          writeSync(fd, `${lockToken}\n`, null, 'utf8');
        } finally {
          closeSync(fd);
        }
        acquired = true;
      } catch (err: any) {
        if (err?.code !== 'EEXIST') throw err;
        try {
          const st = statSync(this.lockFile);
          if (Date.now() - st.mtimeMs > 15_000) {
            try {
              unlinkSync(this.lockFile);
              continue;
            } catch {
              // another process cleaned it up
            }
          }
        } catch {
          continue;
        }
        if (Date.now() > deadline) {
          throw new DesktopProjectError('STORE_LOCK_TIMEOUT', 'Timed out waiting for DesktopProjectStore lock.', 503);
        }
        // Brief synchronous wait using Atomics.wait on a private SharedArrayBuffer (zero busy-spin)
        const sab = new SharedArrayBuffer(4);
        Atomics.wait(new Int32Array(sab), 0, 0, 15);
      }
    }
    try {
      return fn();
    } finally {
      try {
        const held = readFileSync(this.lockFile, 'utf8').trim();
        if (held === lockToken) {
          unlinkSync(this.lockFile);
        }
      } catch {
        // ignore unlock race
      }
    }
  }

  private v9UpgradeInfo?: DesktopProjectStoreFile['v9_upgrade'];
  private upgradeInfo?: DesktopProjectStoreFile['v8_upgrade'];

  private loadFromDiskNoLock(): void {
    if (!this.stateFile || !existsSync(this.stateFile)) return;
    const raw = readFileSync(this.stateFile, 'utf8').trim();
    if (!raw) return;
    const parsed = JSON.parse(raw) as Partial<DesktopProjectStoreFile>;
    this.upgradeInfo = parsed.v8_upgrade;
    this.v9UpgradeInfo = parsed.v9_upgrade;
    this.projects.clear();
    this.idempotencyKeys.clear();
    if (Array.isArray(parsed.projects)) {
      for (const p of parsed.projects) {
        if (p && typeof p === 'object' && typeof p.project_id === 'string') {
          this.projects.set(p.project_id, structuredClone(p));
        }
      }
    }
    if (parsed.idempotencyKeys && typeof parsed.idempotencyKeys === 'object') {
      for (const [k, v] of Object.entries(parsed.idempotencyKeys)) {
        if (v && typeof v.projectId === 'string') {
          this.idempotencyKeys.set(k, { projectId: v.projectId, createdAt: String(v.createdAt ?? '') });
        }
      }
    }
    this.plans.clear();
    if (Array.isArray(parsed.plans)) {
      for (const p of parsed.plans) {
        if (p && typeof p.project_id === 'string') this.plans.set(p.project_id, structuredClone(p));
      }
    }
    this.outbox.clear();
    if (Array.isArray(parsed.outbox)) {
      for (const o of parsed.outbox) {
        if (o && typeof o.operation_id === 'string') {
          this.outbox.set(o.operation_id, normalizeLegacyOutboxRecord(o));
        }
      }
    }
    this.requests.clear();
    if (Array.isArray(parsed.requests)) {
      for (const r of parsed.requests) {
        if (r && typeof r.request_id === 'string') this.requests.set(r.request_id, structuredClone(r));
      }
    }
    this.clarificationReplies.clear();
    if (Array.isArray(parsed.clarificationReplies)) {
      for (const rep of parsed.clarificationReplies) {
        if (
          rep &&
          typeof rep.scopeId === 'string' &&
          typeof rep.projectId === 'string' &&
          typeof rep.requestId === 'string' &&
          typeof rep.clientRequestId === 'string'
        ) {
          this.clarificationReplies.set(
            this.clarificationReplyKey(rep.scopeId, rep.projectId, rep.requestId, rep.clientRequestId),
            structuredClone(rep),
          );
        }
      }
    }
    this.consumedReceiptDigests.clear();
    if (Array.isArray(parsed.consumedReceiptDigests)) {
      for (const d of parsed.consumedReceiptDigests) {
        if (typeof d === 'string' && d) this.consumedReceiptDigests.add(d);
      }
    }
    this.contextItems.clear();
    if (Array.isArray(parsed.contextItems)) {
      for (const ci of parsed.contextItems) {
        if (ci && typeof ci.item_id === 'string' && typeof ci.project_id === 'string') {
          this.contextItems.set(`${ci.lobby_id}::${ci.project_id}::${ci.item_id}`, structuredClone(ci));
        }
      }
    }
    this.forgeState = parsed.forgeState && typeof parsed.forgeState === 'object'
      ? structuredClone(parsed.forgeState)
      : null;
    this.deliveryRecords.clear();
    if (parsed.deliveryRecords && typeof parsed.deliveryRecords === 'object') {
      for (const [k, rec] of Object.entries(parsed.deliveryRecords)) {
        if (rec && typeof rec.delivery_record_id === 'string') {
          this.deliveryRecords.set(k, structuredClone(rec));
        }
      }
    }
  }

  private loadAndMigrateFromDisk(): void {
    if (!this.stateFile || !existsSync(this.stateFile)) return;
    const raw = readFileSync(this.stateFile, 'utf8').trim();
    if (!raw) return;
    const parsed = JSON.parse(raw) as Partial<DesktopProjectStoreFile>;
    const version = typeof parsed.schemaVersion === 'number' ? parsed.schemaVersion : 1;
    if (version < DESKTOP_PROJECT_STORE_SCHEMA_VERSION) {
      const backupPath = `${this.stateFile}.pre-v3-${Date.now()}.bak`;
      copyFileSync(this.stateFile, backupPath);
      this.lastBackupPath = backupPath;
      this.loadFromDiskNoLock();
      this.persistNoLock();
      return;
    }
    this.loadFromDiskNoLock();
  }

  private persistNoLock(): void {
    if (!this.stateFile) return;
    mkdirSync(dirname(this.stateFile), { recursive: true });
    const payload: DesktopProjectStoreFile = {
      schemaVersion: DESKTOP_PROJECT_STORE_SCHEMA_VERSION,
      ...(this.v9UpgradeInfo ? { v9_upgrade: this.v9UpgradeInfo } : {}),
      ...(this.upgradeInfo ? { v8_upgrade: this.upgradeInfo } : {}),
      projects: [...this.projects.values()],
      idempotencyKeys: Object.fromEntries(this.idempotencyKeys.entries()),
      plans: [...this.plans.values()],
      outbox: [...this.outbox.values()],
      requests: [...this.requests.values()],
      clarificationReplies: [...this.clarificationReplies.values()],
      consumedReceiptDigests: [...this.consumedReceiptDigests],
      contextItems: [...this.contextItems.values()],
      forgeState: this.forgeState,
      deliveryRecords: Object.fromEntries(this.deliveryRecords.entries()),
    };
    const tmp = `${this.stateFile}.${randomUUID()}.tmp`;
    const fd = openSync(tmp, 'w', 0o600);
    try {
      writeSync(fd, `${JSON.stringify(payload, null, 2)}\n`, null, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.stateFile);
  }

  /** Verified atomic rollback to a pre-migration backup snapshot. */
  restorePreMigrationBackup(backupPath?: string): boolean {
    const targetBackup = backupPath ?? this.lastBackupPath;
    if (!this.stateFile || !targetBackup || !existsSync(targetBackup)) return false;
    return this.withLock(() => {
      const raw = readFileSync(targetBackup, 'utf8');
      JSON.parse(raw); // validate JSON integrity before restoring
      const tmp = `${this.stateFile}.${randomUUID()}.rollback.tmp`;
      const fd = openSync(tmp, 'w', 0o600);
      try {
        writeSync(fd, raw, null, 'utf8');
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, this.stateFile!);
      this.loadFromDiskNoLock();
      return true;
    });
  }

  private reloadIfBacked(): void {
    if (this.stateFile) this.loadFromDiskNoLock();
  }

  /**
   * Atomically creates a Desktop Project + its single immutable `project_root` Thread.
   * Preserves `WorkbenchThread.projectDir` strictly as the workspace filesystem path.
   */
  createProject(
    input: CreateDesktopProjectInput,
    threadManager: ThreadWorkbenchManager,
  ): { project: ProjectRecord; rootThread: WorkbenchThread; replayed: boolean } {
    return this.withLock(() => {
      this.reloadIfBacked();
      const wsDir = normalizeWorkspaceScope(input.workspaceDir);
      const lobbyId = canonicalWorkspaceLobbyId(wsDir);
      const name = String(input.name ?? '').trim();
      const goal = String(input.goal ?? '').trim();
      const ownerId = String(input.ownerId ?? '').trim() || 'desktop-operator';
      if (!name) throw new DesktopProjectError('INVALID_PROJECT_NAME', 'Project name is required.', 400);
      if (!goal) throw new DesktopProjectError('INVALID_PROJECT_GOAL', 'Project goal is required.', 400);

      try {
        assertNoSecretMaterial(input, 'project');
      } catch (err) {
        throw new DesktopProjectError('SECRET_MATERIAL_FORBIDDEN', err instanceof Error ? err.message : String(err), 400);
      }

      const idemKey = input.idempotencyKey?.trim();
      const scopedIdemKey = idemKey ? `${lobbyId}::create::${idemKey}` : null;
      if (scopedIdemKey) {
        const prev = this.idempotencyKeys.get(scopedIdemKey);
        if (prev) {
          const existing = this.projects.get(prev.projectId);
          const existingRoot = existing ? threadManager.getThread(existing.root_thread_id) : undefined;
          if (existing && existingRoot) {
            return { project: structuredClone(existing), rootThread: structuredClone(existingRoot), replayed: true };
          }
        }
      }

      const repoCheck = validateProjectRepositoryScope(input.repositoryScope);
      if (!repoCheck.ok) {
        throw new DesktopProjectError(repoCheck.code, repoCheck.error, 400);
      }

      const visibility: ProjectVisibility = isProjectVisibility(input.visibility) ? input.visibility : 'private';
      const selectedRosterIds = [
        ...new Set((Array.isArray(input.selectedRosterIds) ? input.selectedRosterIds : []).map((x) => String(x).trim()).filter(Boolean)),
      ];
      const bossAgentId = typeof input.bossAgentId === 'string' && input.bossAgentId.trim() ? input.bossAgentId.trim() : null;
      if (bossAgentId && !selectedRosterIds.includes(bossAgentId)) {
        throw new DesktopProjectError(
          'PROJECT_BOSS_INELIGIBLE',
          `Project Boss "${bossAgentId}" must be listed in selected_roster_ids.`,
          400,
        );
      }

      const credentialProfileRefs = [
        ...new Set((Array.isArray(input.credentialProfileRefs) ? input.credentialProfileRefs : []).map((x) => String(x).trim()).filter(Boolean)),
      ];
      const limits = clampProjectConcurrencyLimits(input.limits);
      const now = new Date().toISOString();
      const projectId = `proj_${randomUUID().replace(/-/g, '').slice(0, 16)}`;

      const rootThread = threadManager.createThread({
        title: `${name} — Root`,
        projectDir: wsDir,
        provider: input.provider ?? '',
        model: input.model ?? '',
        workspaceMode: 'shared',
        assignedAgents: selectedRosterIds,
        teamPreset: input.teamPreset ?? null,
        bossMode: bossAgentId ? 'inherit' : 'none',
        bossAgentId: null,
        projectId,
        parentThreadId: null,
        threadRole: 'project_root',
        threadDepth: 0,
        provenance: { createdBy: ownerId, createdVia: 'human' },
      });

      const project: ProjectRecord = {
        schemaVersion: 'phase47.project.v1',
        project_id: projectId,
        lobby_id: lobbyId,
        name,
        goal,
        ...(typeof input.description === 'string' && input.description.trim() ? { description: input.description.trim() } : {}),
        owner_id: ownerId,
        members: [
          {
            principalId: ownerId,
            role: 'project_manager',
            lobbyRoleSnapshot: 'owner',
            addedAt: now,
            addedBy: ownerId,
            status: 'active',
          },
        ],
        visibility,
        status: 'active',
        revision: 1,
        created_at: now,
        updated_at: now,
        archived_at: null,
        archived_by: null,
        governing_policy_ref: input.governingPolicyRef?.trim() || `workspace-policy:${lobbyId}`,
        repository_scope: repoCheck.scope,
        selected_roster_ids: selectedRosterIds,
        team_preset: input.teamPreset ?? null,
        boss_agent_id: bossAgentId,
        root_thread_id: rootThread.threadId,
        context_index_ref: `project:${projectId}`,
        limits,
        credential_profile_refs: credentialProfileRefs,
        schedule_constraints: {
          allowScheduledTasks: Boolean(input.scheduleConstraints?.allowScheduledTasks === true),
          ...(typeof input.scheduleConstraints?.maxRunsPerHour === 'number'
            ? { maxRunsPerHour: Math.max(1, Math.min(60, Math.floor(input.scheduleConstraints.maxRunsPerHour))) }
            : {}),
        },
      };

      try {
        this.projects.set(projectId, project);
        if (scopedIdemKey) {
          this.idempotencyKeys.set(scopedIdemKey, { projectId, createdAt: now });
        }
        this.persistNoLock();
      } catch (err) {
        // Roll back root thread if project persistence failed (no orphan graph!).
        this.projects.delete(projectId);
        if (scopedIdemKey) this.idempotencyKeys.delete(scopedIdemKey);
        threadManager.removeThread(rootThread.threadId);
        throw err;
      }

      return { project: structuredClone(project), rootThread: structuredClone(rootThread), replayed: false };
    });
  }

  getProject(workspaceDir: string, projectId: string): ProjectRecord | undefined {
    return this.withLock(() => {
      this.reloadIfBacked();
      const lobbyId = canonicalWorkspaceLobbyId(workspaceDir);
      const p = this.projects.get(projectId);
      if (!p || p.lobby_id !== lobbyId) return undefined;
      return structuredClone(p);
    });
  }

  /** Coordinator scope, including local work and terminal evidence. Server internal only. */
  coordinatorOperations(workspaceDir: string, ownerId: string): ProjectOutboxRecord[] {
    return this.withLock(() => {
      this.reloadIfBacked();
      const lobby = canonicalWorkspaceLobbyId(workspaceDir);
      return [...this.outbox.values()].filter(op => {
        const p = this.projects.get(op.project_id);
        return op.lobby_id === lobby && p?.lobby_id === lobby && p.owner_id === ownerId && p.status === 'active';
      }).map(op => structuredClone(op));
    });
  }

  /** Internal server view only. Never serialize project leases to a browser or relay. */
  pairedOperations(workspaceDir: string, ownerId: string): ProjectOutboxRecord[] {
    return this.withLock(() => {
      this.reloadIfBacked();
      const lobby = canonicalWorkspaceLobbyId(workspaceDir);
      return [...this.outbox.values()].filter(op => {
        const project = this.projects.get(op.project_id);
        return op.lobby_id === lobby && project?.lobby_id === lobby && project.owner_id === ownerId
          && project.status === 'active' && op.status === 'active' && op.local_only === false
          && !op.blocked_by_request_id && !op.blocked_reason && !op.runtime_session_id
          && op.disposition === 'active' && !!op.repo_sha && (!op.requires_worktree || !!op.worktree_path);
      }).map(op => structuredClone(op));
    });
  }

  listProjects(
    workspaceDir: string,
    opts: { limit?: number; cursor?: number; status?: ProjectStatus | 'all'; q?: string } = {},
  ): { projects: ProjectRecord[]; total: number; nextCursor: number | null } {
    return this.withLock(() => {
      this.reloadIfBacked();
      const lobbyId = canonicalWorkspaceLobbyId(workspaceDir);
      const limit = Math.max(1, Math.min(100, Math.floor(opts.limit ?? 50)));
      const offset = Math.max(0, Math.floor(opts.cursor ?? 0));
      const q = opts.q?.trim().toLowerCase() ?? '';
      let rows = [...this.projects.values()].filter((p) => p.lobby_id === lobbyId);
      if (opts.status && opts.status !== 'all' && isProjectStatus(opts.status)) {
        rows = rows.filter((p) => p.status === opts.status);
      }
      if (q) {
        rows = rows.filter(
          (p) =>
            p.name.toLowerCase().includes(q) ||
            p.goal.toLowerCase().includes(q) ||
            (p.description ?? '').toLowerCase().includes(q) ||
            p.project_id.toLowerCase().includes(q),
        );
      }
      rows.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
      const total = rows.length;
      const page = rows.slice(offset, offset + limit).map((p) => structuredClone(p));
      const nextCursor = offset + page.length < total ? offset + page.length : null;
      return { projects: page, total, nextCursor };
    });
  }

  updateProject(workspaceDir: string, projectId: string, input: UpdateDesktopProjectInput): ProjectRecord {
    return this.withLock(() => {
      this.reloadIfBacked();
      const lobbyId = canonicalWorkspaceLobbyId(workspaceDir);
      const existing = this.projects.get(projectId);
      if (!existing || existing.lobby_id !== lobbyId) {
        throw new DesktopProjectError('PROJECT_NOT_FOUND', `Project "${projectId}" not found in active workspace.`, 404);
      }
      if (existing.status === 'archived') {
        throw new DesktopProjectError('PROJECT_ARCHIVED', `Project "${projectId}" is archived and read-only.`, 409);
      }
      if (existing.revision !== input.expectedRevision) {
        throw new DesktopProjectError(
          'PROJECT_CONFLICT_CAS',
          `Stale revision ${input.expectedRevision}; current revision is ${existing.revision}.`,
          409,
        );
      }
      try {
        assertNoSecretMaterial(input, 'project_patch');
      } catch (err) {
        throw new DesktopProjectError('SECRET_MATERIAL_FORBIDDEN', err instanceof Error ? err.message : String(err), 400);
      }

      const nextRoster =
        input.selectedRosterIds !== undefined
          ? [...new Set(input.selectedRosterIds.map((x) => String(x).trim()).filter(Boolean))]
          : existing.selected_roster_ids;
      const nextBoss =
        input.bossAgentId !== undefined
          ? (input.bossAgentId && input.bossAgentId.trim() ? input.bossAgentId.trim() : null)
          : existing.boss_agent_id ?? null;
      if (nextBoss && !nextRoster.includes(nextBoss)) {
        throw new DesktopProjectError('PROJECT_BOSS_INELIGIBLE', `Project Boss "${nextBoss}" is not in selected_roster_ids.`, 400);
      }

      let nextRepoScope = existing.repository_scope ?? null;
      if (input.repositoryScope !== undefined) {
        const repoCheck = validateProjectRepositoryScope(input.repositoryScope);
        if (!repoCheck.ok) throw new DesktopProjectError(repoCheck.code, repoCheck.error, 400);
        nextRepoScope = repoCheck.scope;
      }

      const updated: ProjectRecord = {
        ...existing,
        ...(typeof input.name === 'string' && input.name.trim() ? { name: input.name.trim() } : {}),
        ...(typeof input.goal === 'string' && input.goal.trim() ? { goal: input.goal.trim() } : {}),
        ...(input.description !== undefined ? { description: input.description.trim() || undefined } : {}),
        ...(input.visibility && isProjectVisibility(input.visibility) ? { visibility: input.visibility } : {}),
        ...(typeof input.governingPolicyRef === 'string' && input.governingPolicyRef.trim()
          ? { governing_policy_ref: input.governingPolicyRef.trim() }
          : {}),
        repository_scope: nextRepoScope,
        selected_roster_ids: nextRoster,
        ...(input.teamPreset !== undefined ? { team_preset: input.teamPreset } : {}),
        boss_agent_id: nextBoss,
        ...(input.limits ? { limits: clampProjectConcurrencyLimits(input.limits) } : {}),
        ...(input.credentialProfileRefs !== undefined
          ? { credential_profile_refs: [...new Set(input.credentialProfileRefs.map((x) => String(x).trim()).filter(Boolean))] }
          : {}),
        ...(input.scheduleConstraints !== undefined
          ? {
              schedule_constraints: {
                allowScheduledTasks: Boolean(input.scheduleConstraints.allowScheduledTasks === true),
                ...(typeof input.scheduleConstraints.maxRunsPerHour === 'number'
                  ? { maxRunsPerHour: Math.max(1, Math.min(60, Math.floor(input.scheduleConstraints.maxRunsPerHour))) }
                  : {}),
              },
            }
          : {}),
        revision: existing.revision + 1,
        updated_at: new Date().toISOString(),
      };
      this.projects.set(projectId, updated);
      this.persistNoLock();
      return structuredClone(updated);
    });
  }

  transitionLifecycle(
    workspaceDir: string,
    projectId: string,
    action: 'pause' | 'resume' | 'complete' | 'archive',
    expectedRevision: number,
    actorId: string,
    threadManager?: ThreadWorkbenchManager,
  ): ProjectRecord {
    return this.withLock(() => {
      this.reloadIfBacked();
      const lobbyId = canonicalWorkspaceLobbyId(workspaceDir);
      const existing = this.projects.get(projectId);
      if (!existing || existing.lobby_id !== lobbyId) {
        throw new DesktopProjectError('PROJECT_NOT_FOUND', `Project "${projectId}" not found.`, 404);
      }
      if (existing.revision !== expectedRevision) {
        throw new DesktopProjectError(
          'PROJECT_CONFLICT_CAS',
          `Stale revision ${expectedRevision}; current revision is ${existing.revision}.`,
          409,
        );
      }
      if (existing.status === 'archived' && action !== 'archive') {
        throw new DesktopProjectError('PROJECT_ARCHIVED', `Archived project "${projectId}" cannot transition via "${action}".`, 409);
      }
      if (action === 'complete') {
        const projOutbox = [...this.outbox.values()].filter((o) => o.project_id === projectId && o.lobby_id === lobbyId);
        const pendingReqs = [...this.requests.values()]
          .filter((r) => r.project_id === projectId && r.lobby_id === lobbyId && (r.status === 'pending' || r.status === 'deferred'))
          .map((r) => r.request_id);
        const readiness = evaluateProjectCompletionReadiness({
          outboxRecords: projOutbox,
          pendingRequestIds: pendingReqs,
          planNodes: this.plans.get(projectId)?.nodes ?? null,
        });
        if (!readiness.ready) {
          throw new DesktopProjectError(
            'PROJECT_COMPLETION_BLOCKED',
            readiness.reason ?? 'Project has incomplete/unverified work units or pending requests.',
            409,
          );
        }
      }
      // A project pause must fence the old attempt even if the operator immediately resumes.
      if (action !== 'resume') {
        for (const op of this.outbox.values()) {
          if (op.project_id !== projectId || op.lobby_id !== lobbyId || !op.runtime_session_id || op.status !== 'active') continue;
          this.outbox.set(op.operation_id, {
            ...op, status: 'blocked', blocked_reason: 'project_not_active', runtime_session_id: null,
            assignment_revision: op.assignment_revision + 1, lease_token: `dlease_${randomUUID()}`,
            updated_at: new Date().toISOString(),
          });
        }
      }
      const nextStatus: ProjectStatus =
        action === 'pause' ? 'paused' : action === 'resume' ? 'active' : action === 'complete' ? 'completed' : 'archived';
      const now = new Date().toISOString();
      const updated: ProjectRecord = {
        ...existing,
        status: nextStatus,
        archived_at: nextStatus === 'archived' ? (existing.archived_at ?? now) : existing.archived_at ?? null,
        archived_by: nextStatus === 'archived' ? actorId : existing.archived_by ?? null,
        revision: existing.revision + 1,
        updated_at: now,
      };
      this.projects.set(projectId, updated);
      this.persistNoLock();
      // When archiving a project, archive all non-archived project threads to stop writes.
      if (nextStatus === 'archived' && threadManager) {
        for (const t of threadManager.listThreads()) {
          if (t.projectId === projectId && !t.archived) {
            try {
              threadManager.archiveThread(t.threadId);
            } catch {
              // best effort
            }
          }
        }
      }
      return structuredClone(updated);
    });
  }

  upsertMember(
    workspaceDir: string,
    projectId: string,
    input: { principalId: string; role: ProjectMemberRole; actorId: string; expectedRevision: number },
  ): ProjectRecord {
    return this.withLock(() => {
      this.reloadIfBacked();
      const lobbyId = canonicalWorkspaceLobbyId(workspaceDir);
      const existing = this.projects.get(projectId);
      if (!existing || existing.lobby_id !== lobbyId) {
        throw new DesktopProjectError('PROJECT_NOT_FOUND', `Project "${projectId}" not found.`, 404);
      }
      if (existing.status === 'archived') {
        throw new DesktopProjectError('PROJECT_ARCHIVED', 'Cannot modify members of an archived project.', 409);
      }
      if (existing.revision !== input.expectedRevision) {
        throw new DesktopProjectError('PROJECT_CONFLICT_CAS', `Stale revision ${input.expectedRevision}.`, 409);
      }
      const principalId = String(input.principalId ?? '').trim();
      if (!principalId) throw new DesktopProjectError('INVALID_MEMBER', 'principalId is required.', 400);
      if (!isProjectMemberRole(input.role)) throw new DesktopProjectError('INVALID_ROLE', 'Invalid project member role.', 400);

      const now = new Date().toISOString();
      const members: ProjectMember[] = existing.members.filter((m) => m.principalId !== principalId);
      members.push({
        principalId,
        role: input.role,
        lobbyRoleSnapshot: 'member',
        addedAt: now,
        addedBy: input.actorId,
        status: 'active',
        revokedAt: null,
        revokedBy: null,
      });
      const updated: ProjectRecord = { ...existing, members, revision: existing.revision + 1, updated_at: now };
      this.projects.set(projectId, updated);
      this.persistNoLock();
      return structuredClone(updated);
    });
  }

  revokeMember(
    workspaceDir: string,
    projectId: string,
    principalId: string,
    actorId: string,
    expectedRevision: number,
  ): ProjectRecord {
    return this.withLock(() => {
      this.reloadIfBacked();
      const lobbyId = canonicalWorkspaceLobbyId(workspaceDir);
      const existing = this.projects.get(projectId);
      if (!existing || existing.lobby_id !== lobbyId) {
        throw new DesktopProjectError('PROJECT_NOT_FOUND', `Project "${projectId}" not found.`, 404);
      }
      if (existing.revision !== expectedRevision) {
        throw new DesktopProjectError('PROJECT_CONFLICT_CAS', `Stale revision ${expectedRevision}.`, 409);
      }
      if (principalId === existing.owner_id) {
        throw new DesktopProjectError('CANNOT_REVOKE_OWNER', 'Cannot revoke the project owner.', 400);
      }
      const now = new Date().toISOString();
      const members = existing.members.map((m) =>
        m.principalId === principalId
          ? { ...m, status: 'revoked' as const, revokedAt: now, revokedBy: actorId }
          : m,
      );
      const updated: ProjectRecord = { ...existing, members, revision: existing.revision + 1, updated_at: now };
      this.projects.set(projectId, updated);
      this.persistNoLock();
      return structuredClone(updated);
    });
  }

  createChildThread(
    workspaceDir: string,
    projectId: string,
    threadManager: ThreadWorkbenchManager,
    input: {
      title: string;
      parentThreadId?: string;
      assignedAgents?: string[];
      bossMode?: ThreadBossMode;
      bossAgentId?: string | null;
      provider?: string;
      model?: string;
      workspaceMode?: 'dedicated' | 'shared';
      branch?: string;
      worktreePath?: string;
      linkedTaskId?: string | null;
      linkedWorkUnitId?: string | null;
      expectedProjectRevision?: number;
      createdBy?: string;
      createdVia?: 'human' | 'boss_delegation';
      planRevision?: number;
    },
  ): WorkbenchThread {
    return this.withLock(() => {
      this.reloadIfBacked();
      try {
        assertNoSecretMaterial(input, 'project_thread');
      } catch (err) {
        throw new DesktopProjectError('SECRET_MATERIAL_FORBIDDEN', err instanceof Error ? err.message : String(err), 400);
      }
      const wsDir = normalizeWorkspaceScope(workspaceDir);
      const lobbyId = canonicalWorkspaceLobbyId(wsDir);
      const project = this.projects.get(projectId);
      if (!project || project.lobby_id !== lobbyId) {
        throw new DesktopProjectError('PROJECT_NOT_FOUND', `Project "${projectId}" not found.`, 404);
      }
      if (project.status === 'archived') {
        throw new DesktopProjectError('PROJECT_ARCHIVED', `Project "${projectId}" is archived.`, 409);
      }
      if (input.expectedProjectRevision !== undefined && project.revision !== input.expectedProjectRevision) {
        throw new DesktopProjectError(
          'PROJECT_CONFLICT_CAS',
          `Stale project revision ${input.expectedProjectRevision}; current revision is ${project.revision}.`,
          409,
        );
      }
      const parentId = input.parentThreadId?.trim() || project.root_thread_id;
      const parent = threadManager.getThread(parentId);
      if (!parent || parent.projectId !== projectId) {
        throw new DesktopProjectError(
          'INVALID_PARENT_THREAD',
          `Parent thread "${parentId}" does not belong to project "${projectId}".`,
          400,
        );
      }
      if (parent.archived) {
        throw new DesktopProjectError('THREAD_ARCHIVED', `Parent thread "${parentId}" is archived.`, 409);
      }
      const nextDepth = (parent.threadDepth ?? 0) + 1;
      const maxDepth = Math.min(PROJECT_HARD_MAX_CHILD_DEPTH, project.limits.maxChildThreadDepth);
      if (nextDepth > maxDepth) {
        throw new DesktopProjectError(
          'PROJECT_CHILD_DEPTH_EXCEEDED',
          `Child thread depth ${nextDepth} exceeds project limit ${maxDepth}.`,
          400,
        );
      }
      const existingChildren = threadManager
        .listThreads()
        .filter((t) => t.projectId === projectId && t.threadRole === 'project_child');
      if (existingChildren.length >= project.limits.maxChildThreads) {
        throw new DesktopProjectError(
          'PROJECT_CHILD_LIMIT_EXCEEDED',
          `Project "${projectId}" reached maxChildThreads (${project.limits.maxChildThreads}).`,
          409,
        );
      }

      const assigned = [...new Set((input.assignedAgents ?? []).map((x) => String(x).trim()).filter(Boolean))];
      const roster = new Set(project.selected_roster_ids);
      for (const a of assigned) {
        if (!roster.has(a)) {
          throw new DesktopProjectError(
            'AGENT_NOT_IN_PROJECT_ROSTER',
            `Assigned agent "${a}" is not in project "${projectId}" selected_roster_ids.`,
            403,
          );
        }
      }
      const bossMode: ThreadBossMode = input.bossMode ?? 'inherit';
      const bossRes = resolveProjectEffectiveBoss(
        { boss_mode: bossMode, boss_agent_id: input.bossAgentId ?? null, project_id: projectId },
        project,
      );
      if (!bossRes.ok && bossMode === 'assigned') {
        throw new DesktopProjectError(bossRes.code ?? 'PROJECT_BOSS_INELIGIBLE', bossRes.reason ?? 'Ineligible thread Boss.', 409);
      }

      const created = threadManager.createThread({
        title: input.title,
        projectDir: wsDir,
        provider: input.provider ?? '',
        model: input.model ?? '',
        workspaceMode: input.workspaceMode ?? 'shared',
        branch: input.branch,
        worktreePath: input.worktreePath,
        assignedAgents: assigned,
        bossMode,
        bossAgentId: bossMode === 'assigned' ? (input.bossAgentId ?? null) : null,
        projectId,
        parentThreadId: parentId,
        threadRole: 'project_child',
        threadDepth: nextDepth,
        linkedTaskId: input.linkedTaskId ?? null,
        linkedWorkUnitId: input.linkedWorkUnitId ?? null,
        provenance: {
          createdBy: input.createdBy ?? 'desktop-operator',
          createdVia: input.createdVia ?? 'human',
          ...(input.planRevision !== undefined ? { planRevision: input.planRevision } : {}),
        },
      });
      const updatedProject: ProjectRecord = {
        ...project,
        revision: project.revision + 1,
        updated_at: new Date().toISOString(),
      };
      this.projects.set(projectId, updatedProject);
      try {
        this.persistNoLock();
      } catch (err) {
        this.projects.set(projectId, project);
        try { threadManager.removeUncommittedThread(created.threadId); } catch { /* best effort */ }
        throw err;
      }
      return created;
    });
  }

  private previewAttachThreadNoLock(
    workspaceDir: string,
    projectId: string,
    threadId: string,
    threadManager: ThreadWorkbenchManager,
  ): AttachThreadPreviewResult {
    this.reloadIfBacked();
    const wsDir = normalizeWorkspaceScope(workspaceDir);
    const lobbyId = canonicalWorkspaceLobbyId(wsDir);
    const project = this.projects.get(projectId);
    if (!project || project.lobby_id !== lobbyId) {
      throw new DesktopProjectError('PROJECT_NOT_FOUND', `Project "${projectId}" not found.`, 404);
    }
    if (project.status === 'archived') {
      throw new DesktopProjectError('PROJECT_ARCHIVED', `Project "${projectId}" is archived.`, 409);
    }
    if (threadId === DEFAULT_ROOM_ID) {
      throw new DesktopProjectError('CANNOT_MIGRATE_GENERAL', '#general can never be attached or migrated into a Project.', 400);
    }
    const thread = threadManager.getThread(threadId);
    if (!thread) {
      throw new DesktopProjectError('THREAD_NOT_FOUND', `Thread "${threadId}" not found.`, 404);
    }
    if (resolve(thread.projectDir) !== wsDir) {
      throw new DesktopProjectError('CROSS_WORKSPACE_FORBIDDEN', 'Cannot attach a thread from another workspace.', 403);
    }
    if (thread.lobbyRoomId === DEFAULT_ROOM_ID) {
      throw new DesktopProjectError('CANNOT_MIGRATE_GENERAL', '#general can never be attached or migrated into a Project.', 400);
    }
    if (thread.archived) {
      throw new DesktopProjectError('THREAD_ARCHIVED', 'Cannot attach an archived thread.', 409);
    }
    if (thread.projectId) {
      throw new DesktopProjectError('THREAD_ALREADY_IN_PROJECT', `Thread "${threadId}" is already attached to project "${thread.projectId}".`, 409);
    }
    const threadRevision = thread.revision ?? 1;
    const digestInput = JSON.stringify({
      projectId,
      threadId,
      projectRevision: project.revision,
      threadRevision,
      targetParentThreadId: project.root_thread_id,
    });
    const previewDigest = createHash('sha256').update(digestInput).digest('hex');
    return {
      projectId,
      threadId,
      projectRevision: project.revision,
      threadRevision,
      currentScope: 'standalone',
      targetParentThreadId: project.root_thread_id,
      targetDepth: 1,
      visibilityDelta: `standalone -> project:${projectId} (${project.visibility}; messages stay scoped, never auto-published)`,
      hasActiveWork: thread.status === 'running' || thread.status === 'awaiting_approval',
      previewDigest,
    };
  }

  /** Step 1 of two-step standalone Thread migration (refuses `#general` and cross-workspace threads). */
  previewAttachThread(
    workspaceDir: string,
    projectId: string,
    threadId: string,
    threadManager: ThreadWorkbenchManager,
  ): AttachThreadPreviewResult {
    return this.withLock(() => this.previewAttachThreadNoLock(workspaceDir, projectId, threadId, threadManager));
  }

  /** Step 2 of two-step standalone Thread migration enforcing exact preview digest & CAS revisions. */
  confirmAttachThread(
    workspaceDir: string,
    projectId: string,
    threadId: string,
    input: {
      expectedProjectRevision: number;
      expectedThreadRevision: number;
      previewDigest: string;
      actorId: string;
    },
    threadManager: ThreadWorkbenchManager,
  ): { project: ProjectRecord; thread: WorkbenchThread } {
    return this.withLock(() => {
      const preview = this.previewAttachThreadNoLock(workspaceDir, projectId, threadId, threadManager);
      if (preview.projectRevision !== input.expectedProjectRevision) {
        throw new DesktopProjectError('PROJECT_CONFLICT_CAS', `Project revision mismatch (expected ${input.expectedProjectRevision}, found ${preview.projectRevision}).`, 409);
      }
      if (preview.threadRevision !== input.expectedThreadRevision) {
        throw new DesktopProjectError('THREAD_REVISION_CONFLICT', `Thread revision mismatch (expected ${input.expectedThreadRevision}, found ${preview.threadRevision}).`, 409);
      }
      if (preview.previewDigest !== input.previewDigest) {
        throw new DesktopProjectError('PREVIEW_DIGEST_MISMATCH', 'Attach preview digest does not match current state; re-run preview first.', 409);
      }
      const project = this.projects.get(projectId)!;
      const existingChildren = threadManager
        .listThreads()
        .filter((t) => t.projectId === projectId && t.threadRole === 'project_child');
      if (existingChildren.length >= project.limits.maxChildThreads) {
        throw new DesktopProjectError('PROJECT_CHILD_LIMIT_EXCEEDED', `Project "${projectId}" reached maxChildThreads.`, 409);
      }

      const boundThread = threadManager.bindThreadToProject(threadId, {
        projectId,
        parentThreadId: project.root_thread_id,
        threadDepth: 1,
        expectedRevision: input.expectedThreadRevision,
        provenance: { createdBy: input.actorId, createdVia: 'migration' },
      });
      const updatedProject: ProjectRecord = {
        ...project,
        revision: project.revision + 1,
        updated_at: new Date().toISOString(),
      };
      this.projects.set(projectId, updatedProject);
      try {
        this.persistNoLock();
      } catch (err) {
        this.projects.set(projectId, project);
        // Best-effort compensating rollback on threadManager if project persistence fails
        try {
          threadManager.rollbackProjectBinding(threadId, input.expectedThreadRevision);
        } catch {
          // ignore secondary rollback failure
        }
        throw err;
      }
      return { project: structuredClone(updatedProject), thread: structuredClone(boundThread) };
    });
  }

  // ── Phase 47 WP-B: Desktop Orchestration Plans, Durable Outbox, Fencing & Scoped Receipts ──

  savePlan(
    workspaceDir: string,
    projectId: string,
    input: {
      actorId: string;
      goal?: string;
      deliveryWorkflowTrack?: ProjectPlanSpec['delivery_workflow_track'];
      nodes: ProjectPlanNode[];
      projectLocalOnly?: boolean;
      maxBudgetUsd?: number;
    },
  ): { plan: ProjectPlanSpec; topologicalOrder: string[] } {
    return this.withLock(() => {
      this.reloadIfBacked();
      const lobbyId = canonicalWorkspaceLobbyId(workspaceDir);
      const project = this.projects.get(projectId);
      if (!project || project.lobby_id !== lobbyId) {
        throw new DesktopProjectError('PROJECT_NOT_FOUND', `Project "${projectId}" not found.`, 404);
      }
      if (project.status === 'archived') {
        throw new DesktopProjectError('PROJECT_ARCHIVED', `Project "${projectId}" is archived.`, 409);
      }
      const val = validateProjectPlanDag(project, input.nodes, {
        projectLocalOnly: input.projectLocalOnly,
        maxBudgetUsd: input.maxBudgetUsd,
      });
      if (!val.ok) {
        const st =
          val.code === 'AGENT_NOT_IN_PROJECT_ROSTER' || val.code === 'SELF_REVIEW_FORBIDDEN' || val.code === 'LOCAL_ONLY_VIOLATION' || val.code === 'BUDGET_CAP_EXCEEDED'
            ? 403
            : val.code === 'PROJECT_CHILD_LIMIT_EXCEEDED'
              ? 409
              : 400;
        throw new DesktopProjectError(val.code ?? 'INVALID_PLAN', val.error ?? 'Invalid project plan.', st);
      }
      const prev = this.plans.get(projectId);
      const plan: ProjectPlanSpec = {
        plan_id: prev?.plan_id ?? `dplan_${randomUUID().slice(0, 10)}`,
        project_id: projectId,
        lobby_id: lobbyId,
        plan_revision: (prev?.plan_revision ?? 0) + 1,
        goal: (input.goal ?? project.goal).trim(),
        created_by: input.actorId,
        created_at: new Date().toISOString(),
        delivery_workflow_track: input.deliveryWorkflowTrack ?? null,
        nodes: structuredClone(input.nodes),
      };
      this.plans.set(projectId, plan);
      this.persistNoLock();
      return { plan: structuredClone(plan), topologicalOrder: val.topological_order ?? [] };
    });
  }

  /** Pre-validates dispatch invariants before side effects such as git worktree creation (M1.4). */
  checkDispatchPreconditions(
    workspaceDir: string,
    projectId: string,
    input: { idempotencyKey: string; node: ProjectPlanNode },
  ): { canCreateWorktree: boolean; replayed: boolean } {
    return this.withLock(() => {
      this.reloadIfBacked();
      const wsDir = normalizeWorkspaceScope(workspaceDir);
      const lobbyId = canonicalWorkspaceLobbyId(wsDir);
      const project = this.projects.get(projectId);
      if (!project || project.lobby_id !== lobbyId) {
        throw new DesktopProjectError('PROJECT_NOT_FOUND', `Project "${projectId}" not found.`, 404);
      }
      if (project.status !== 'active') {
        throw new DesktopProjectError(`PROJECT_${project.status.toUpperCase()}`, `Project "${projectId}" is ${project.status}.`, 409);
      }
      const idem = String(input.idempotencyKey ?? '').trim();
      if (!idem) throw new DesktopProjectError('IDEMPOTENCY_KEY_REQUIRED', 'idempotencyKey is required.', 400);
      const { node } = input;
      if (!node || typeof node.work_unit_id !== 'string' || typeof node.title !== 'string'
          || [node.depends_on, node.target_paths, node.acceptance_checks].some((list) =>
            list != null && (!Array.isArray(list) || list.some((v) => typeof v !== 'string' || !v.trim())))) {
        throw new DesktopProjectError('INVALID_WORK_UNIT', 'A work unit needs a title, ID and valid lists of dependencies, paths and checks.', 400);
      }
      if (node.requires_human_approval && !isHumanOnlyProjectCategory(node.approval_category || 'scope_change')) {
        throw new DesktopProjectError('INVALID_APPROVAL_CATEGORY', 'Human approval requires a human-only category.', 400);
      }
      const wid = String(node.work_unit_id ?? '').trim();
      if (!wid || wid !== node.work_unit_id || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(wid)) {
        throw new DesktopProjectError('INVALID_WORK_UNIT_ID', `Invalid work_unit_id "${String(node.work_unit_id)}".`, 400);
      }
      if (!String(node.title ?? '').trim()) {
        throw new DesktopProjectError('INVALID_WORK_UNIT', 'Work unit requires a non-empty title.', 400);
      }
      if (!VALID_DELIVERABLE_KINDS.has(node.deliverable_kind)) {
        throw new DesktopProjectError('INVALID_DELIVERABLE_KIND', `Invalid deliverable_kind "${String(node.deliverable_kind)}".`, 400);
      }
      if (node.deliverable_kind === 'code_repo' && (!Array.isArray(node.acceptance_checks) || node.acceptance_checks.length === 0)) {
        throw new DesktopProjectError('ACCEPTANCE_CHECKS_REQUIRED', 'code_repo work unit requires at least one acceptance check.', 400);
      }
      if (typeof node.estimated_cost_usd === 'number' && (!Number.isFinite(node.estimated_cost_usd) || node.estimated_cost_usd < 0)) {
        throw new DesktopProjectError('INVALID_COST_ESTIMATE', 'estimated_cost_usd must be a non-negative finite number.', 400);
      }
      try {
        assertNoSecretMaterial(node, 'desktop_dispatch');
      } catch (err) {
        throw new DesktopProjectError('SECRET_MATERIAL_FORBIDDEN', err instanceof Error ? err.message : String(err), 400);
      }
      if (!project.selected_roster_ids.includes(node.assignee_agent_id)) {
        throw new DesktopProjectError('AGENT_NOT_IN_PROJECT_ROSTER', `Assignee "${node.assignee_agent_id}" not in project roster.`, 403);
      }
      if (node.reviewer_agent_id) {
        if (!project.selected_roster_ids.includes(node.reviewer_agent_id)) {
          throw new DesktopProjectError('AGENT_NOT_IN_PROJECT_ROSTER', `Reviewer "${node.reviewer_agent_id}" not in project roster.`, 403);
        }
        if (node.reviewer_agent_id === node.assignee_agent_id) {
          throw new DesktopProjectError('SELF_REVIEW_FORBIDDEN', 'Independent reviewer cannot equal assignee.', 403);
        }
      }
      const effBilling = node.billing_mode ?? 'free_local';
      if (node.local_only && effBilling !== 'free_local') {
        throw new DesktopProjectError('LOCAL_ONLY_VIOLATION', `localOnly work unit cannot use "${effBilling}" billing.`, 403);
      }
      const billingIssue = validateProjectDispatchBilling(node);
      if (billingIssue) {
        throw new DesktopProjectError(billingIssue, 'Use a valid billing mode and require financial approval for metered work.', 400);
      }
      const projectOutbox = [...this.outbox.values()].filter((o) => o.project_id === projectId && o.lobby_id === lobbyId);
      if (projectOutbox.some((o) => o.idempotency_key === idem)) {
        return { canCreateWorktree: false, replayed: true };
      }
      if (projectOutbox.some((o) => o.work_unit_id === wid)) {
        throw new DesktopProjectError('DUPLICATE_WORK_UNIT_ID', `Work unit "${wid}" already dispatched.`, 409);
      }
      const activeWorktrees = projectOutbox.filter((o) => o.requires_worktree && (o.status === 'active' || o.status === 'in_review'));
      const canCreateWorktree =
        node.deliverable_kind === 'code_repo'
        && !node.requires_human_approval
        && (node.depends_on ?? []).every((d) => projectOutbox.find((o) => o.work_unit_id === d)?.status === 'completed')
        && activeWorktrees.length < project.limits.maxConcurrentWorktrees;
      return { canCreateWorktree, replayed: false };
    });
  }

  dispatchWorkUnit(
    workspaceDir: string,
    projectId: string,
    threadManager: ThreadWorkbenchManager,
    input: {
      actorId: string;
      idempotencyKey: string;
      node: ProjectPlanNode;
      repoSha?: string | null;
      worktree?: { branch: string; worktreePath: string; repoSha?: string } | null;
      contextSnapshotDigest?: string | null;
      contextRevision?: number | null;
    },
  ): {
    outbox: ProjectOutboxRecord;
    childThread: WorkbenchThread;
    replayed: boolean;
    blockingRequest?: DesktopProjectRequestRecord;
  } {
    return this.withLock(() => {
      this.reloadIfBacked();
      const wsDir = normalizeWorkspaceScope(workspaceDir);
      const lobbyId = canonicalWorkspaceLobbyId(wsDir);
      const project = this.projects.get(projectId);
      if (!project || project.lobby_id !== lobbyId) {
        throw new DesktopProjectError('PROJECT_NOT_FOUND', `Project "${projectId}" not found.`, 404);
      }
      if (project.status !== 'active') {
        throw new DesktopProjectError(`PROJECT_${project.status.toUpperCase()}`, `Project "${projectId}" is ${project.status}.`, 409);
      }
      const idem = String(input.idempotencyKey ?? '').trim();
      if (!idem) throw new DesktopProjectError('IDEMPOTENCY_KEY_REQUIRED', 'idempotencyKey is required.', 400);
      const { node } = input;
      if (!node || typeof node.work_unit_id !== 'string' || typeof node.title !== 'string'
          || [node.depends_on, node.target_paths, node.acceptance_checks].some((list) =>
            list != null && (!Array.isArray(list) || list.some((v) => typeof v !== 'string' || !v.trim())))) {
        throw new DesktopProjectError('INVALID_WORK_UNIT', 'A work unit needs a title, ID and valid lists of dependencies, paths and checks.', 400);
      }
      if (node.requires_human_approval && !isHumanOnlyProjectCategory(node.approval_category || 'scope_change')) {
        throw new DesktopProjectError('INVALID_APPROVAL_CATEGORY', 'Human approval requires a human-only category.', 400);
      }
      const wid = String(node.work_unit_id ?? '').trim();
      if (!wid || wid !== node.work_unit_id || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(wid)) {
        throw new DesktopProjectError('INVALID_WORK_UNIT_ID', `Invalid work_unit_id "${String(node.work_unit_id)}".`, 400);
      }
      if (!String(node.title ?? '').trim()) {
        throw new DesktopProjectError('INVALID_WORK_UNIT', 'Work unit requires a non-empty title.', 400);
      }
      if (!VALID_DELIVERABLE_KINDS.has(node.deliverable_kind)) {
        throw new DesktopProjectError('INVALID_DELIVERABLE_KIND', `Invalid deliverable_kind "${String(node.deliverable_kind)}".`, 400);
      }
      if (node.deliverable_kind === 'code_repo' && (!Array.isArray(node.acceptance_checks) || node.acceptance_checks.length === 0)) {
        throw new DesktopProjectError('ACCEPTANCE_CHECKS_REQUIRED', 'code_repo work unit requires at least one acceptance check.', 400);
      }
      if (typeof node.estimated_cost_usd === 'number' && (!Number.isFinite(node.estimated_cost_usd) || node.estimated_cost_usd < 0)) {
        throw new DesktopProjectError('INVALID_COST_ESTIMATE', 'estimated_cost_usd must be a non-negative finite number.', 400);
      }
      try {
        assertNoSecretMaterial(node, 'desktop_dispatch');
      } catch (err) {
        throw new DesktopProjectError('SECRET_MATERIAL_FORBIDDEN', err instanceof Error ? err.message : String(err), 400);
      }
      if (!project.selected_roster_ids.includes(node.assignee_agent_id)) {
        throw new DesktopProjectError('AGENT_NOT_IN_PROJECT_ROSTER', `Assignee "${node.assignee_agent_id}" not in project roster.`, 403);
      }
      if (node.reviewer_agent_id) {
        if (!project.selected_roster_ids.includes(node.reviewer_agent_id)) {
          throw new DesktopProjectError('AGENT_NOT_IN_PROJECT_ROSTER', `Reviewer "${node.reviewer_agent_id}" not in project roster.`, 403);
        }
        if (node.reviewer_agent_id === node.assignee_agent_id) {
          throw new DesktopProjectError('SELF_REVIEW_FORBIDDEN', 'Independent reviewer cannot equal assignee.', 403);
        }
      }
      const effBilling = node.billing_mode ?? 'free_local';
      if (node.local_only && effBilling !== 'free_local') {
        throw new DesktopProjectError('LOCAL_ONLY_VIOLATION', `localOnly work unit cannot use "${effBilling}" billing.`, 403);
      }

      const billingIssue = validateProjectDispatchBilling(node);
      if (billingIssue) {
        throw new DesktopProjectError(billingIssue, 'Use a valid billing mode and require financial approval for metered work.', 400);
      }
      const projectOutbox = [...this.outbox.values()].filter((o) => o.project_id === projectId && o.lobby_id === lobbyId);
      const dup = projectOutbox.find((o) => o.idempotency_key === idem);
      if (dup) {
        if (dup.work_unit_id !== wid) throw new DesktopProjectError('IDEMPOTENCY_CONFLICT', 'Dispatch key belongs to another work unit.', 409);
        const existingThread = threadManager.getThread(dup.child_thread_id);
        if (existingThread) {
          return { outbox: structuredClone(dup), childThread: structuredClone(existingThread), replayed: true };
        }
      }
      const byUnit = new Map(projectOutbox.map((o) => [o.work_unit_id, o]));
      if (byUnit.has(node.work_unit_id)) {
        throw new DesktopProjectError('DUPLICATE_WORK_UNIT_ID', `Work unit "${node.work_unit_id}" already dispatched.`, 409);
      }

      let depsOk = true;
      let depFailed = false;
      const depDigests: Record<string, string> = {};
      for (const dep of node.depends_on ?? []) {
        if (dep === node.work_unit_id) throw new DesktopProjectError('TASK_DAG_CYCLE', 'Self-dependency cycle.', 400);
        const rec = byUnit.get(dep);
        if (!rec) throw new DesktopProjectError('UNKNOWN_DEPENDENCY', `Unknown dependency "${dep}".`, 400);
        if (rec.evidence?.output_digest) depDigests[dep] = rec.evidence.output_digest;
        if (rec.status === 'failed' || rec.status === 'cancelled') depFailed = true;
        if (rec.status !== 'completed') depsOk = false;
      }

      const requiresWorktree = node.deliverable_kind === 'code_repo';
      const targetPaths = (node.target_paths ?? []).map((p) => String(p).trim()).filter(Boolean);
      const activeWorkers = projectOutbox.filter((o) => o.status === 'active' || o.status === 'in_review');
      const activeWorktrees = projectOutbox.filter((o) => o.requires_worktree && (o.status === 'active' || o.status === 'in_review'));
      const pathConflict = activeWorkers.find((o) => pathsOverlapPrefix(o.target_paths, targetPaths));
      const atCap = activeWorkers.length >= project.limits.maxActiveWorkers;
      const atWtCap = requiresWorktree && activeWorktrees.length >= project.limits.maxConcurrentWorktrees;

      const now = new Date().toISOString();
      const opId = `dop_${randomUUID().slice(0, 12)}`;
      const taskId = `dtask_${randomUUID().slice(0, 12)}`;
      const leaseToken = `dlease_${randomUUID().replace(/-/g, '')}`;

      if (threadManager.listThreads().filter((t) => t.projectId === projectId && t.threadRole === 'project_child').length >= project.limits.maxChildThreads) {
        throw new DesktopProjectError('MAX_CHILD_THREADS_REACHED', 'Project has reached its child thread limit.', 409);
      }
      // Resolve optional nested parent work unit / child thread (explicitly distinct from `depends_on`).
      let resolvedParentThreadId = project.root_thread_id;
      let resolvedThreadDepth = 1;
      let resolvedParentWorkUnitId: string | null = null;
      const requestedParentUnit = typeof node.parent_work_unit_id === 'string' && node.parent_work_unit_id.trim()
        ? node.parent_work_unit_id.trim()
        : null;
      const requestedParentThread = typeof node.parent_thread_id === 'string' && node.parent_thread_id.trim()
        ? node.parent_thread_id.trim()
        : null;
      if (requestedParentUnit || requestedParentThread) {
        let parentOp: ProjectOutboxRecord | undefined;
        if (requestedParentUnit) {
          parentOp = [...this.outbox.values()].find(
            (o) => o.lobby_id === lobbyId && o.project_id === projectId && o.work_unit_id === requestedParentUnit,
          );
          if (!parentOp) {
            throw new DesktopProjectError(
              'PARENT_WORK_UNIT_NOT_FOUND',
              `Parent work unit "${requestedParentUnit}" not found in project "${projectId}".`,
              400,
            );
          }
          resolvedParentWorkUnitId = parentOp.work_unit_id;
          resolvedParentThreadId = parentOp.child_thread_id;
        }
        if (requestedParentThread) {
          if (parentOp && parentOp.child_thread_id !== requestedParentThread) {
            throw new DesktopProjectError(
              'PARENT_SCOPE_MISMATCH',
              `parent_thread_id "${requestedParentThread}" does not match parent work unit "${requestedParentUnit}".`,
              400,
            );
          }
          resolvedParentThreadId = requestedParentThread;
        }
        if (resolvedParentThreadId !== project.root_thread_id) {
          const parentTh = threadManager.getThread(resolvedParentThreadId);
          if (!parentTh || parentTh.projectId !== projectId || resolve(parentTh.projectDir) !== resolve(wsDir)) {
            throw new DesktopProjectError(
              'PARENT_THREAD_NOT_FOUND',
              `Parent thread "${resolvedParentThreadId}" does not belong to project "${projectId}".`,
              400,
            );
          }
          const nextDepth = (parentTh.threadDepth ?? 1) + 1;
          if (nextDepth > PROJECT_HARD_MAX_CHILD_DEPTH) {
            throw new DesktopProjectError(
              'PROJECT_THREAD_DEPTH_EXCEEDED',
              `Nested work unit depth ${nextDepth} exceeds maximum depth ${PROJECT_HARD_MAX_CHILD_DEPTH}.`,
              400,
            );
          }
          resolvedThreadDepth = nextDepth;
          if (!resolvedParentWorkUnitId && parentTh.linkedWorkUnitId) {
            resolvedParentWorkUnitId = parentTh.linkedWorkUnitId;
          }
        }
      }
      // Pure docs_text/review work units NEVER create or bind git worktrees!
      const useDedicatedWt = Boolean(requiresWorktree && input.worktree);
      const snapshot = buildProjectDispatchContext(project, [...this.contextItems.values()], node, (id) => {
        const thread = threadManager.getThread(id);
        return !!thread && thread.projectId === projectId && resolve(thread.projectDir) === resolve(wsDir)
          && (!thread.assignedAgents?.length || thread.assignedAgents.includes(node.assignee_agent_id));
      });
      const childThread = threadManager.createThread({
        title: node.title.slice(0, 120),
        projectDir: wsDir,
        provider: node.provider_profile ?? '',
        model: '',
        workspaceMode: useDedicatedWt ? 'dedicated' : 'shared',
        branch: useDedicatedWt ? input.worktree!.branch : undefined,
        worktreePath: useDedicatedWt ? input.worktree!.worktreePath : undefined,
        assignedAgents: [node.assignee_agent_id, ...(node.reviewer_agent_id ? [node.reviewer_agent_id] : [])],
        bossMode: project.boss_agent_id ? 'inherit' : 'none',
        bossAgentId: null,
        projectId,
        parentThreadId: resolvedParentThreadId,
        threadRole: 'project_child',
        threadDepth: resolvedThreadDepth,
        linkedTaskId: taskId,
        linkedWorkUnitId: node.work_unit_id,
        contextRevision: snapshot.context_revision,
        provenance: { createdBy: input.actorId, createdVia: 'boss_delegation' },
      });

      let status: ProjectWorkUnitStatus = 'active';
      let blockedReason: string | null = null;
      let blockingReq: DesktopProjectRequestRecord | undefined;

      if (depFailed) {
        status = 'blocked';
        blockedReason = 'upstream_dependency_failed';
      } else if (!depsOk) {
        status = 'queued';
        blockedReason = 'waiting_on_dependencies';
      } else if (node.requires_human_approval) {
        status = 'blocked';
        blockedReason = `awaiting_human_approval:${node.approval_category || 'scope_change'}`;
      } else if (pathConflict) {
        status = 'queued';
        blockedReason = `file_lease_busy:${pathConflict.operation_id}`;
      } else if (atCap || atWtCap) {
        status = 'queued';
        blockedReason = atWtCap ? 'max_concurrent_worktrees_reached' : 'max_active_workers_reached';
      }

      if (node.requires_human_approval && depsOk && !depFailed) {
        const reqId = `dreq_${randomUUID().slice(0, 10)}`;
        const category = node.approval_category || 'scope_change';
        const opDigest = createHash('sha256')
          .update(JSON.stringify({ op: opId, workUnit: node.work_unit_id, paths: targetPaths, cost: node.estimated_cost_usd ?? 0 }))
          .digest('hex');
        const termsDigest = computeProjectApprovalTermsDigest({
          lobby_id: lobbyId,
          project_id: projectId,
          thread_id: childThread.threadId,
          task_id: taskId,
          request_id: reqId,
          category,
          project_revision: project.revision,
          operation_digest: opDigest,
        });
        blockingReq = {
          request_id: reqId,
          project_id: projectId,
          lobby_id: lobbyId,
          root_thread_id: project.root_thread_id,
          child_thread_id: childThread.threadId,
          task_id: taskId,
          operation_id: opId,
          operation_digest: opDigest,
          project_revision: project.revision,
          agent_id: node.assignee_agent_id,
          category,
          title: `Approval required: ${node.title}`,
          description: node.description,
          status: 'pending',
          terms_digest: termsDigest,
          created_at: now,
          updated_at: now,
        };
        this.requests.set(reqId, blockingReq);
      }

      const outboxRec: ProjectOutboxRecord = {
        operation_id: opId,
        idempotency_key: idem,
        project_id: projectId,
        lobby_id: lobbyId,
        task_id: taskId,
        work_unit_id: node.work_unit_id,
        ...(resolvedParentWorkUnitId ? { parent_work_unit_id: resolvedParentWorkUnitId } : {}),
        child_thread_id: childThread.threadId,
        attempt_id: `datt_${randomUUID().slice(0, 8)}`,
        assignment_revision: 1,
        lease_token: leaseToken,
        runtime_session_id: null, // Assignment is not proof that a runtime has started.
        instruction: String(node.description ?? '').slice(0, 8000),
        repo_sha: (useDedicatedWt ? input.worktree!.repoSha : null) ?? input.repoSha ?? null,
        dependency_digests: depDigests,
        deliverable_kind: node.deliverable_kind,
        assignee_agent_id: node.assignee_agent_id,
        reviewer_agent_id: node.reviewer_agent_id ?? null,
        depends_on: [...(node.depends_on ?? [])],
        target_paths: targetPaths,
        acceptance_checks: [...(node.acceptance_checks ?? [])],
        requires_worktree: requiresWorktree,
        worktree_branch: useDedicatedWt ? input.worktree!.branch : null,
        worktree_path: useDedicatedWt ? input.worktree!.worktreePath : null,
        status,
        continuation_boundary: 'desktop_local_stops_on_sleep',
        provider_profile: node.provider_profile ?? 'local-roster',
        billing_mode: node.billing_mode ?? 'free_local',
        local_only: node.local_only === true,
        estimated_cost_usd: typeof node.estimated_cost_usd === 'number' ? node.estimated_cost_usd : 0,
        blocked_by_request_id: blockingReq?.request_id ?? null,
        blocked_reason: status === 'active' && requiresWorktree && !useDedicatedWt ? 'preparing_isolated_worktree' : blockedReason,
        requires_human_approval: node.requires_human_approval === true,
        approval_category: node.approval_category ?? null,
        required: node.required !== false,
        disposition: 'active',
        context_snapshot_digest: snapshot.context_snapshot_digest,
        context_refs: snapshot.included_refs,
        context_revision: snapshot.context_revision,
        evidence: null,
        seen_result_ids: [],
        last_error: null,
        created_at: now,
        updated_at: now,
        completed_at: null,
      };
      this.outbox.set(opId, outboxRec);
      try {
        this.persistNoLock();
      } catch (err) {
        this.outbox.delete(opId);
        if (blockingReq) this.requests.delete(blockingReq.request_id);
        try { threadManager.removeUncommittedThread(childThread.threadId); } catch { /* ignore */ }
        throw err;
      }
      return {
        outbox: structuredClone(outboxRec),
        childThread: structuredClone(childThread),
        replayed: false,
        ...(blockingReq ? { blockingRequest: structuredClone(blockingReq) } : {}),
      };
    });
  }

  /** Fetch only a ready operation. Its durable lease fences the later Git callback. */
  pendingProjectWorktree(workspaceDir: string, projectId: string, operationId: string): ProjectOutboxRecord | null {
    return this.withLock(() => {
      this.reloadIfBacked();
      const op = this.outbox.get(operationId);
      const project = this.projects.get(projectId);
      if (!op || !project || project.status !== 'active' || op.project_id !== projectId
          || op.lobby_id !== canonicalWorkspaceLobbyId(workspaceDir) || op.status !== 'active'
          || !op.requires_worktree || op.worktree_path || op.blocked_by_request_id) return null;
      return structuredClone(op);
    });
  }

  settleProjectWorktree(
    intent: ProjectOutboxRecord, manager: ThreadWorkbenchManager,
    worktree: { branch: string; worktreePath: string; repoSha?: string } | null,
  ): ProjectOutboxRecord {
    return this.withLock(() => {
      this.reloadIfBacked();
      const op = this.outbox.get(intent.operation_id);
      const project = this.projects.get(intent.project_id);
      if (!project || !op || op.project_id !== intent.project_id || op.lobby_id !== intent.lobby_id
          || op.assignment_revision !== intent.assignment_revision || op.lease_token !== intent.lease_token
          || op.status !== 'active' || op.worktree_path || op.blocked_by_request_id || !op.requires_worktree) {
        throw new DesktopProjectError('WORK_UNIT_FENCED', 'The worktree reservation is no longer current.', 409);
      }
      if (worktree) manager.setWorkspace(op.child_thread_id, { workspaceMode: 'dedicated', ...worktree });
      const updated: ProjectOutboxRecord = {
        ...op,
        repo_sha: worktree?.repoSha ?? op.repo_sha,
        worktree_branch: worktree?.branch ?? null,
        worktree_path: worktree?.worktreePath ?? null,
        status: worktree && project.status === 'active' ? 'active' : 'blocked',
        blocked_reason: !worktree ? 'worktree_create_failed' : project.status === 'active' ? null : 'project_not_active',
        updated_at: new Date().toISOString(),
      };
      this.outbox.set(op.operation_id, updated);
      this.persistNoLock();
      return structuredClone(updated);
    });
  }

  private draftTaskDigest(op: ProjectOutboxRecord, title: string): string {
    return createHash('sha256').update(JSON.stringify([
      op.project_id, op.task_id, op.child_thread_id, op.work_unit_id, title, op.instruction,
      op.acceptance_checks, op.target_paths, op.assignee_agent_id, op.reviewer_agent_id,
    ])).digest('hex');
  }

  private pinnedDraftContext(project: ProjectRecord, op: ProjectOutboxRecord, manager: ThreadWorkbenchManager): string {
    const pinned = buildProjectDispatchContext(project, [...this.contextItems.values()], op, (threadId) => {
      const thread = manager.getThread(threadId);
      return !!thread && thread.projectId === project.project_id && canonicalWorkspaceLobbyId(thread.projectDir) === op.lobby_id
        && (!thread.assignedAgents?.length || thread.assignedAgents.includes(op.assignee_agent_id));
    }, op.context_refs ?? []);
    if (!op.context_snapshot_digest || pinned.context_snapshot_digest !== op.context_snapshot_digest) {
      throw new DesktopProjectError('PROJECT_CONTEXT_STALE', 'The pinned project context changed. Replan before starting another draft.', 409);
    }
    return pinned.enveloped_block;
  }

  /** Pair a single durable attempt with the local model revision before starting inference. */
  claimLocalDraft(
    workspaceDir: string, projectId: string, operationId: string, expectedRevision: number,
    manager: ThreadWorkbenchManager,
    resolveBinding: (agentId: string) => { model: string; revision: string },
  ) {
    return this.withLock(() => {
      this.reloadIfBacked();
      const project = this.projects.get(projectId);
      const op = this.outbox.get(operationId);
      if (!project || !op || project.lobby_id !== canonicalWorkspaceLobbyId(workspaceDir)
          || op.project_id !== projectId || op.lobby_id !== project.lobby_id) {
        throw new DesktopProjectError('OUTBOX_NOT_FOUND', 'Assignment not found in this project.', 404);
      }
      if (op.assignment_revision !== expectedRevision || op.runtime_session_id || op.status !== 'active'
          || op.blocked_by_request_id || op.blocked_reason || (op.requires_worktree && !op.worktree_path)) {
        throw new DesktopProjectError('WORK_UNIT_FENCED', 'Refresh the board and select an available assignment.', 409);
      }
      const siblings = [...this.outbox.values()].filter((o) => o.project_id === projectId && o.lobby_id === project.lobby_id);
      const reason = projectActivationBlock(project, op, siblings);
      if (reason) throw new DesktopProjectError('WORK_UNIT_BLOCKED', reason, 409);
      if (!op.local_only || op.billing_mode !== 'free_local' || op.estimated_cost_usd !== 0) {
        throw new DesktopProjectError('LOCAL_ONLY_REQUIRED', 'Local drafts require an explicitly local, zero-cost assignment.', 409);
      }
      const child = manager.getThread(op.child_thread_id);
      if (!child || child.projectId !== projectId || child.linkedTaskId !== op.task_id
          || canonicalWorkspaceLobbyId(child.projectDir) !== project.lobby_id || child.archived
          || (op.requires_worktree && (child.workspaceMode !== 'dedicated' || child.worktreePath !== op.worktree_path))) {
        throw new DesktopProjectError('PROJECT_THREAD_MISMATCH', 'Check the assigned child thread and workspace.', 409);
      }
      const pinned = this.pinnedDraftContext(project, op, manager);
      const profile = resolveBinding(op.assignee_agent_id);
      if (op.provider_profile !== 'local-roster' && op.provider_profile !== profile.model) {
        throw new DesktopProjectError('PROJECT_PROVIDER_MISMATCH', 'The bound model differs from the selected project profile.', 409);
      }
      const prompt = [
        op.requires_worktree ? 'Draft a proposed code change for review. No access to files. Do not claim edits or tests.' : 'Draft the requested text for review.',
        child.title, op.instruction, 'Acceptance checks: ' + JSON.stringify(op.acceptance_checks),
        op.target_paths.length ? 'Declared paths: ' + JSON.stringify(op.target_paths) : '', pinned,
      ].filter(Boolean).join('\n');
      const runId = `project-draft-${randomUUID()}`;
      const claimed: ProjectOutboxRecord = {
        ...op, execution_mode: 'draft_proposal', runtime_session_id: runId, runtime_model: profile.model, runtime_model_revision: profile.revision,
        task_input_digest: this.draftTaskDigest(op, child.title),
        assignment_revision: op.assignment_revision + 1, lease_token: `dlease_${randomUUID()}`,
        updated_at: new Date().toISOString(),
      };
      this.outbox.set(operationId, claimed);
      this.persistNoLock();
      return { op: structuredClone(claimed), runId, revision: profile.revision, prompt };
    });
  }

  /**
   * Phase 48 / Sprint 48.0.2 — Claims an explicit `isolated_worktree` file-editing attempt on a
   * dedicated Git worktree, fencing concurrent starts and enforcing local-only & budget caps.
   */
  claimWorktreeExecution(
    workspaceDir: string,
    projectId: string,
    operationId: string,
    expectedRevision: number,
    manager: ThreadWorkbenchManager,
    profile: { profileId: string; modelId: string; localOnlyCapable: boolean; estimatedCostUsd?: number },
  ): { op: ProjectOutboxRecord; runId: string; worktreePath: string } {
    return this.withLock(() => {
      this.reloadIfBacked();
      const project = this.projects.get(projectId);
      const op = this.outbox.get(operationId);
      if (!project || !op || project.lobby_id !== canonicalWorkspaceLobbyId(workspaceDir)
          || op.project_id !== projectId || op.lobby_id !== project.lobby_id) {
        throw new DesktopProjectError('OUTBOX_NOT_FOUND', 'Assignment not found in this project.', 404);
      }
      if (!op.requires_worktree || !op.worktree_path) {
        throw new DesktopProjectError('WORKTREE_REQUIRED', 'Isolated worktree execution requires a provisioned dedicated Git worktree.', 409);
      }
      if (op.assignment_revision !== expectedRevision || op.runtime_session_id || op.status !== 'active'
          || op.reconciliation_required || op.blocked_by_request_id || op.blocked_reason) {
        throw new DesktopProjectError('WORK_UNIT_FENCED', 'Refresh the board and select an available worktree assignment.', 409);
      }
      const siblings = [...this.outbox.values()].filter((o) => o.project_id === projectId && o.lobby_id === project.lobby_id);
      const reason = projectActivationBlock(project, op, siblings);
      if (reason) throw new DesktopProjectError('WORK_UNIT_BLOCKED', reason, 409);
      if (op.local_only && !profile.localOnlyCapable) {
        throw new DesktopProjectError('LOCAL_ONLY_VIOLATION', 'Local-only work unit refuses cloud/non-local editing runtime.', 403);
      }
      const requestedCost = Number(profile.estimatedCostUsd ?? 0);
      if (!Number.isFinite(requestedCost) || requestedCost < 0 || requestedCost > Math.max(0, Number(op.estimated_cost_usd ?? 0))) {
        throw new DesktopProjectError(
          'SPEND_CAP_EXCEEDED',
          `Editing profile estimated cost $${requestedCost.toFixed(4)} exceeds approved unit cap $${Number(op.estimated_cost_usd ?? 0).toFixed(4)}.`,
          403,
        );
      }
      const child = manager.getThread(op.child_thread_id);
      if (!child || child.projectId !== projectId || child.linkedTaskId !== op.task_id
          || canonicalWorkspaceLobbyId(child.projectDir) !== project.lobby_id || child.archived
          || child.workspaceMode !== 'dedicated' || child.worktreePath !== op.worktree_path) {
        throw new DesktopProjectError('PROJECT_THREAD_MISMATCH', 'Check the assigned dedicated worktree child thread.', 409);
      }
      const runId = `project-worktree-${randomUUID()}`;
      const claimed: ProjectOutboxRecord = {
        ...op,
        execution_mode: 'isolated_worktree',
        runtime_session_id: runId,
        runtime_model: profile.modelId,
        runtime_model_revision: profile.profileId,
        assignment_revision: op.assignment_revision + 1,
        lease_token: `wlease_${randomUUID()}`,
        last_error: null,
        updated_at: new Date().toISOString(),
      };
      this.outbox.set(operationId, claimed);
      this.persistNoLock();
      return { op: structuredClone(claimed), runId, worktreePath: op.worktree_path };
    });
  }

  /**
   * Records an independent AOS `task-verifiers.ts` result (`provenance: 'aos_verified'`) against
   * the exact `tested_tree_sha256` for an isolated worktree execution attempt.
   */
  recordAosWorktreeVerification(
    workspaceDir: string,
    projectId: string,
    threadManager: ThreadWorkbenchManager,
    input: {
      operationId: string;
      expectedAssignmentRevision: number;
      leaseToken: string;
      runId: string;
      passed: boolean;
      testedTreeSha256: string;
      verdicts: VerificationVerdict[];
      summary: string;
      commitSha?: string;
    },
  ): { outbox: ProjectOutboxRecord } {
    return this.withLock(() => {
      this.reloadIfBacked();
      const lobbyId = canonicalWorkspaceLobbyId(workspaceDir);
      const project = this.projects.get(projectId);
      const cur = this.outbox.get(input.operationId);
      if (!project || !cur || cur.project_id !== projectId || cur.lobby_id !== lobbyId) {
        throw new DesktopProjectError('OUTBOX_NOT_FOUND', `Outbox "${input.operationId}" not found.`, 404);
      }
      if (cur.assignment_revision !== input.expectedAssignmentRevision || cur.lease_token !== input.leaseToken) {
        throw new DesktopProjectError('WORK_UNIT_FENCED', 'Stale worktree execution attempt rejected (fenced).', 409);
      }
      if (project.status !== 'active') {
        throw new DesktopProjectError('PROJECT_NOT_ACTIVE', 'Resume the project before recording verification.', 409);
      }
      if (cur.status !== 'active' || cur.execution_mode !== 'isolated_worktree' || cur.runtime_session_id !== input.runId) {
        throw new DesktopProjectError('WORK_UNIT_FENCED', 'Only the current worktree run can report once.', 409);
      }
      const now = new Date().toISOString();
      const ev: ProjectWorkUnitEvidence = {
        result_id: input.runId,
        summary: input.summary.slice(0, 1000),
        output_digest: input.testedTreeSha256,
        verified_tests_passed: input.passed,
        verification_provenance: 'aos_verified',
        tested_tree_sha256: input.testedTreeSha256,
        verification_verdicts: structuredClone(input.verdicts),
        test_command: input.verdicts.map((v) => v.verifierId).join(', '),
        commit_sha: input.commitSha ?? cur.evidence?.commit_sha,
        pr_url: cur.pr_url ?? cur.evidence?.pr_url,
        reported_at: now,
      };
      if (input.passed && (!hasAuthoritativeTestVerification(ev, input.testedTreeSha256)
          || input.verdicts.some(v => v.taskId !== cur.task_id))) {
        throw new DesktopProjectError('VERIFICATION_REQUIRED', 'Verifier results must match the task and tree.', 409);
      }
      const updated: ProjectOutboxRecord = {
        ...cur,
        runtime_session_id: null,
        execution_mode: 'isolated_worktree',
        tested_tree_sha256: input.testedTreeSha256,
        status: input.passed ? 'in_review' : 'failed',
        evidence: ev,
        seen_result_ids: [...cur.seen_result_ids, input.runId].slice(-1000),
        last_error: input.passed ? null : input.summary.slice(0, 500),
        updated_at: now,
      };
      this.outbox.set(cur.operation_id, updated);
      this.persistNoLock();
      try {
        threadManager.appendMessage(
          project.root_thread_id,
          'assistant',
          `[AOS VERIFIER · ${updated.work_unit_id} · ${input.passed ? 'aos_verified:PASS' : 'aos_verified:FAIL'}] ${ev.summary} (tree=${input.testedTreeSha256.slice(0, 12)})`,
        );
      } catch { /* root thread optional */ }
      return { outbox: structuredClone(updated) };
    });
  }

  /** Read the referenced assistant message, never the last message or a client-supplied copy. */
  private currentDraft(project: ProjectRecord, op: ProjectOutboxRecord, digest: string, manager: ThreadWorkbenchManager) {
    const child = manager.getThread(op.child_thread_id);
    const ref = op.evidence?.artifact_refs?.[0];
    const matches = child?.messages.filter((m) => ref === `thread:${op.child_thread_id}#${m.id}`);
    const draft = matches?.length === 1 ? matches[0] : undefined;
    const isUnderProjectRoot = (start: WorkbenchThread | undefined): boolean => {
      let cur = start;
      const seen = new Set<string>();
      while (cur && !seen.has(cur.threadId)) {
        seen.add(cur.threadId);
        if (cur.parentThreadId === project.root_thread_id) return true;
        if (!cur.parentThreadId) return false;
        const parent = manager.getThread(cur.parentThreadId);
        if (!parent || parent.projectId !== project.project_id || canonicalWorkspaceLobbyId(parent.projectDir) !== project.lobby_id || parent.archived) {
          return false;
        }
        cur = parent;
      }
      return false;
    };
    if (project.status !== 'active' || !op.local_only || op.billing_mode !== 'free_local' || op.estimated_cost_usd !== 0
        || op.blocked_reason || op.blocked_by_request_id || op.requires_worktree || op.deliverable_kind === 'code_repo'
        || !child || child.projectId !== project.project_id || child.linkedTaskId !== op.task_id
        || child.linkedWorkUnitId !== op.work_unit_id || !isUnderProjectRoot(child)
        || canonicalWorkspaceLobbyId(child.projectDir) !== project.lobby_id || child.archived
        || !project.selected_roster_ids.includes(op.assignee_agent_id) || !child.assignedAgents?.includes(op.assignee_agent_id)
        || (op.task_input_digest && op.task_input_digest !== this.draftTaskDigest(op, child.title))
        || !draft || draft.role !== 'assistant' || !digest || op.evidence?.output_digest !== digest
        || createHash('sha256').update(draft.content).digest('hex') !== digest) {
      throw new DesktopProjectError('DRAFT_NOT_ACCEPTABLE', 'Refresh the project and check the original draft and assignment.', 409);
    }
    this.pinnedDraftContext(project, op, manager);
    const reviewer = op.reviewer_agent_id;
    if (reviewer && (reviewer === op.assignee_agent_id || !project.selected_roster_ids.includes(reviewer)
        || !child.assignedAgents.includes(reviewer))) {
      throw new DesktopProjectError('REVIEWER_MISMATCH', 'A separate eligible reviewer must still be assigned to this thread.', 409);
    }
    // Context visible to the author is not necessarily visible to the reviewer.
    const context = reviewer ? this.pinnedDraftContext(project, { ...op, assignee_agent_id: reviewer }, manager) : '';
    return { text: draft.content, title: child.title, context };
  }

  claimLocalReview(
    workspaceDir: string, projectId: string, operationId: string, expectedRevision: number, digest: string,
    manager: ThreadWorkbenchManager, profile: (id: string) => { model: string; revision: string },
  ) {
    return this.withLock(() => {
      this.reloadIfBacked();
      const project = this.projects.get(projectId);
      const op = this.outbox.get(operationId);
      if (!project || !op || op.project_id !== projectId || op.lobby_id !== canonicalWorkspaceLobbyId(workspaceDir)
          || project.lobby_id !== op.lobby_id || op.assignment_revision !== expectedRevision
          || op.status !== 'in_review' || !op.reviewer_agent_id || !op.runtime_session_id?.startsWith('project-draft-')
          || op.evidence?.result_id !== op.runtime_session_id) {
        throw new DesktopProjectError('WORK_UNIT_FENCED', 'Select a current local draft assigned to an independent reviewer.', 409);
      }
      const original = this.currentDraft(project, op, digest, manager);
      const reviewer = op.reviewer_agent_id;
      const writer = profile(op.assignee_agent_id);
      const bound = profile(reviewer);
      if (writer.revision !== op.runtime_model_revision || writer.revision === bound.revision) {
        throw new DesktopProjectError('LOCAL_PROFILE_CHANGED', 'Check the author and independent reviewer profiles.', 409);
      }
      const siblings = [...this.outbox.values()].filter((o) => o.project_id === projectId && o.lobby_id === project.lobby_id);
      const reason = projectActivationBlock(project, op, siblings);
      if (reason) throw new DesktopProjectError('WORK_UNIT_BLOCKED', reason, 409);
      const runId = 'project-review-' + randomUUID();
      const claimed: ProjectOutboxRecord = {
        ...op, status: 'active', runtime_session_id: runId,
        runtime_model: bound.model, runtime_model_revision: bound.revision,
        assignment_revision: expectedRevision + 1, lease_token: 'dlease_' + randomUUID(), last_error: null,
        updated_at: new Date().toISOString(),
      };
      this.outbox.set(operationId, claimed);
      this.persistNoLock();
      return {
        op: structuredClone(claimed), runId, reviewer, digest,
        writer, originalRunId: op.runtime_session_id, original,
      };
    });
  }

  finishLocalReview(
    workspaceDir: string, projectId: string, manager: ThreadWorkbenchManager,
    claim: ReturnType<DesktopProjectStore['claimLocalReview']>,
    verdict: 'approved' | 'changes_requested' | undefined,
  ) {
    return this.withLock(() => {
      this.reloadIfBacked();
      const { op, reviewer, digest, runId } = claim;
      const project = this.projects.get(projectId);
      const live = this.outbox.get(op.operation_id);
      if (!project || !live || live.project_id !== projectId || live.lobby_id !== canonicalWorkspaceLobbyId(workspaceDir)
          || project.lobby_id !== live.lobby_id || live.status !== 'active' || live.runtime_session_id !== runId
          || live.assignment_revision !== op.assignment_revision || live.lease_token !== op.lease_token
          || live.assignee_agent_id !== op.assignee_agent_id || live.reviewer_agent_id !== reviewer
          || live.runtime_model_revision !== op.runtime_model_revision || !live.evidence
          || live.evidence.result_id !== claim.originalRunId || live.evidence.output_digest !== digest) {
        throw new DesktopProjectError('WORK_UNIT_FENCED', 'This review was cancelled or replaced.', 409);
      }
      // A refusal or interruption may only release this claim. No stale review decision is persisted.
      if (verdict) {
        const fresh = this.currentDraft(project, live, digest, manager);
        if (fresh.title !== claim.original.title || fresh.context !== claim.original.context
            || live.evidence.artifact_refs?.[0] !== op.evidence?.artifact_refs?.[0]) {
          throw new DesktopProjectError('DRAFT_NOT_ACCEPTABLE', 'Draft or pinned context changed during review.', 409);
        }
      }
      const now = new Date().toISOString();
      const approved = verdict === 'approved';
      const summary = approved ? 'Independent local reviewer approved the exact draft.'
        : verdict ? 'Independent local reviewer requested changes. Revise the draft before acceptance.'
        : 'Review interrupted or response invalid. Check the assignment and retry.';
      const updated: ProjectOutboxRecord = {
        ...live, status: approved ? 'completed' : 'in_review',
        runtime_session_id: approved ? runId : claim.originalRunId,
        runtime_model: approved ? live.runtime_model : claim.writer.model,
        runtime_model_revision: approved ? live.runtime_model_revision : claim.writer.revision,
        evidence: {
          ...live.evidence, summary, review_verdict: verdict, reviewer_agent_id: verdict ? reviewer : undefined,
          reported_at: now,
        },
        seen_result_ids: [...live.seen_result_ids, runId].slice(-1000),
        last_error: verdict ? null : summary, completed_at: approved ? now : null, updated_at: now,
      };
      this.outbox.set(op.operation_id, updated);
      const promoted = approved ? this.promoteReadyNoLock(project, now) : [];
      this.persistNoLock();
      try {
        manager.appendMessage(project.root_thread_id, 'assistant', `[PROJECT REVIEW · ${live.work_unit_id}] ${summary} (digest=${digest.slice(0, 12)})`);
      } catch { /* the durable verdict is authoritative */ }
      return { outbox: structuredClone(updated), promotedOperationIds: promoted };
    });
  }

  /** A paired operator can accept a local text draft, never waive independent review or tests. */
  acceptLocalDraft(
    workspaceDir: string, projectId: string, operationId: string, expectedRevision: number,
    digest: string, manager: ThreadWorkbenchManager,
  ) {
    const op = this.withLock(() => {
      this.reloadIfBacked();
      const rec = this.outbox.get(operationId);
      if (!rec || rec.project_id !== projectId || rec.lobby_id !== canonicalWorkspaceLobbyId(workspaceDir)
          || rec.assignment_revision !== expectedRevision || rec.status !== 'in_review' || !rec.runtime_session_id
          || rec.reviewer_agent_id || rec.requires_worktree || !digest || rec.evidence?.output_digest !== digest
          || rec.evidence.result_id !== rec.runtime_session_id) {
        throw new DesktopProjectError('DRAFT_NOT_ACCEPTABLE', 'This draft changed or requires separate review or tests.', 409);
      }
      return structuredClone(rec);
    });
    return this.reportOutboxResult(workspaceDir, projectId, manager, {
      operationId, expectedAssignmentRevision: expectedRevision, leaseToken: op.lease_token,
      actorAgentId: op.assignee_agent_id, resultId: `accepted-${op.runtime_session_id}`,
      status: 'completed', outputDigest: digest, summary: 'Operator accepted the local draft in the child thread.',
      acceptedDraftDigest: digest,
    });
  }

  reportOutboxResult(
    workspaceDir: string,
    projectId: string,
    threadManager: ThreadWorkbenchManager,
    input: {
      operationId: string;
      expectedAssignmentRevision: number;
      leaseToken: string;
      actorAgentId: string;
      status: 'active' | 'in_review' | 'completed' | 'failed';
      resultId: string;
      summary: string;
      /** Internal only. HTTP reports cannot set these fields. */
      localDraft?: { runId: string; content?: string };
      acceptedDraftDigest?: string;
      outputDigest?: string;
      verifiedTestsPassed?: boolean;
      testCommand?: string;
      commitSha?: string;
      prUrl?: string;
      reviewVerdict?: 'approved' | 'changes_requested';
      errorMessage?: string;
    },
  ): { outbox: ProjectOutboxRecord; deduplicated: boolean; promotedOperationIds: string[] } {
    return this.withLock(() => {
      this.reloadIfBacked();
      const lobbyId = canonicalWorkspaceLobbyId(workspaceDir);
      const project = this.projects.get(projectId);
      if (!project || project.lobby_id !== lobbyId) {
        throw new DesktopProjectError('PROJECT_NOT_FOUND', `Project "${projectId}" not found.`, 404);
      }
      if (project.status === 'archived') {
        throw new DesktopProjectError('PROJECT_ARCHIVED', `Project "${projectId}" is archived.`, 409);
      }
      const cur = this.outbox.get(input.operationId);
      if (!cur || cur.project_id !== projectId || cur.lobby_id !== lobbyId) {
        throw new DesktopProjectError('OUTBOX_NOT_FOUND', `Outbox "${input.operationId}" not found.`, 404);
      }
      if (cur.assignment_revision !== input.expectedAssignmentRevision || cur.lease_token !== input.leaseToken) {
        throw new DesktopProjectError('WORK_UNIT_FENCED', 'Stale worker revision or lease_token rejected.', 409);
      }
      if (cur.reconciliation_required && cur.blocked_reason === 'reconciliation_required') {
        throw new DesktopProjectError('RECONCILIATION_REQUIRED', 'Reconcile restored work and reserved cost first.', 409);
      }
      if (!VALID_OUTBOX_REPORT_STATUSES.has(input.status)) {
        throw new DesktopProjectError('INVALID_OUTBOX_STATUS', `Invalid outbox report status "${String(input.status)}".`, 400);
      }
      if (input.reviewVerdict !== undefined && !VALID_REVIEW_VERDICTS.has(input.reviewVerdict)) {
        throw new DesktopProjectError('INVALID_REVIEW_VERDICT', `Invalid review_verdict "${String(input.reviewVerdict)}".`, 400);
      }
      const rid = String(input.resultId ?? '').trim();
      if (!rid) throw new DesktopProjectError('RESULT_ID_REQUIRED', 'resultId is required.', 400);
      if (input.reviewVerdict !== undefined) {
        if (input.actorAgentId === cur.assignee_agent_id) {
          throw new DesktopProjectError('SELF_REVIEW_FORBIDDEN', 'Implementer cannot review own work unit.', 403);
        }
        if (!cur.reviewer_agent_id || input.actorAgentId !== cur.reviewer_agent_id) {
          throw new DesktopProjectError('REVIEWER_MISMATCH', `Expected reviewer "${cur.reviewer_agent_id}".`, 403);
        }
      } else if (input.actorAgentId !== cur.assignee_agent_id) {
        throw new DesktopProjectError(
          'ASSIGNEE_MISMATCH',
          `Execution reports must come from assigned worker "${cur.assignee_agent_id}", not "${input.actorAgentId}".`,
          403,
        );
      }
      if (cur.seen_result_ids.includes(rid)) {
        return { outbox: structuredClone(cur), deduplicated: true, promotedOperationIds: [] };
      }
      if (cur.blocked_by_request_id) {
        throw new DesktopProjectError(
          'WORK_UNIT_BLOCKED',
          `Work unit "${cur.work_unit_id}" is blocked awaiting request "${cur.blocked_by_request_id}" and cannot be reported complete/active.`,
          409,
        );
      }
      if (cur.status !== 'active' && cur.status !== 'in_review') {
        throw new DesktopProjectError(
          'WORK_UNIT_NOT_REPORTABLE',
          `Work unit "${cur.work_unit_id}" is "${cur.status}" and cannot accept execution reports.`,
          409,
        );
      }
      if (project.status !== 'active') {
        throw new DesktopProjectError('PROJECT_NOT_ACTIVE', 'Resume the project before submitting a result.', 409);
      }
      if (input.localDraft && (cur.runtime_session_id !== input.localDraft.runId || cur.status !== 'active')) {
        throw new DesktopProjectError('WORK_UNIT_FENCED', 'This run has been superseded.', 409);
      }
      if (cur.runtime_session_id && !cur.requires_worktree && !input.localDraft && !input.acceptedDraftDigest) {
        throw new DesktopProjectError('LOCAL_DRAFT_RESERVED', 'Use the local draft acceptance or independent review action.', 409);
      }
      if (cur.status === 'active' && cur.runtime_session_id && !input.localDraft) {
        throw new DesktopProjectError('WORK_UNIT_FENCED', 'A local run already holds this assignment.', 409);
      }
      if (input.acceptedDraftDigest && (cur.evidence?.output_digest !== input.acceptedDraftDigest
          || cur.evidence?.result_id !== cur.runtime_session_id)) {
        throw new DesktopProjectError('DRAFT_NOT_ACCEPTABLE', 'This draft changed. Review the current output.', 409);
      }
      if (input.acceptedDraftDigest) this.currentDraft(project, cur, input.acceptedDraftDigest, threadManager);
      if (input.localDraft?.content) this.pinnedDraftContext(project, cur, threadManager);
      if (cur.requires_worktree && !cur.worktree_path) {
        throw new DesktopProjectError('WORKTREE_REQUIRED', 'Wait for an isolated worktree before reporting results.', 409);
      }
      if (input.reviewVerdict && projectReviewMismatch(cur, input)) {
        throw new DesktopProjectError('REVIEW_EVIDENCE_MISMATCH', 'Review the submitted evidence for the current assignment.', 409);
      }
      // A new implementation or artifact must not inherit an earlier approval or tests.
      const prior = (input.outputDigest !== undefined && input.outputDigest !== cur.evidence?.output_digest)
        || (input.commitSha !== undefined && input.commitSha !== cur.evidence?.commit_sha) ? null : cur.evidence;
      if (cur.execution_mode === 'isolated_worktree') {
        throw new DesktopProjectError('VERIFICATION_REQUIRED', 'Use worktree verification and selection review for this assignment.', 409);
      }
      let nextStatus: ProjectWorkUnitStatus = input.status;
      if (nextStatus === 'completed') {
        const digest = String(input.outputDigest ?? prior?.output_digest ?? '').trim();
        if (!digest || !String(input.summary ?? '').trim()) {
          throw new DesktopProjectError('EVIDENCE_REQUIRED', 'Verified summary and outputDigest required.', 409);
        }
        if (cur.deliverable_kind === 'code_repo' && (input.verifiedTestsPassed ?? prior?.verified_tests_passed) !== true) {
          throw new DesktopProjectError('VERIFIED_TESTS_REQUIRED', 'verifiedTestsPassed=true required for code_repo unit.', 409);
        }
        if (cur.reviewer_agent_id && (input.reviewVerdict) !== 'approved') {
          nextStatus = 'in_review';
        }
      }
      const now = new Date().toISOString();
      // Caller-supplied booleans are strictly tagged `worker_reported` and NEVER promoted to `aos_verified`.
      const provenance: VerificationProvenance | null = input.verifiedTestsPassed !== undefined
        ? 'worker_reported' : null;
      const ev: ProjectWorkUnitEvidence = {
        result_id: rid,
        summary: String(input.summary ?? prior?.summary ?? '').slice(0, 1000),
        output_digest: String(input.outputDigest ?? prior?.output_digest ?? createHash('sha256').update(input.summary).digest('hex')),
        verified_tests_passed: input.verifiedTestsPassed ?? prior?.verified_tests_passed,
        verification_provenance: provenance,
        tested_tree_sha256: null,
        verification_verdicts: undefined,
        test_command: input.testCommand ?? prior?.test_command,
        commit_sha: input.commitSha ?? prior?.commit_sha,
        pr_url: input.prUrl ?? prior?.pr_url,
        pr_state: input.prUrl ? 'open' : prior?.pr_state,
        reviewer_agent_id: input.reviewVerdict ? input.actorAgentId : undefined,
        review_verdict: input.reviewVerdict,
        artifact_refs: prior?.artifact_refs,
        reported_at: now,
      };
      const updated: ProjectOutboxRecord = {
        ...cur,
        status: nextStatus,
        evidence: ev,
        seen_result_ids: [...cur.seen_result_ids, rid].slice(-1000),
        last_error: nextStatus === 'failed' ? (input.errorMessage ?? input.summary) : null,
        completed_at: nextStatus === 'completed' ? now : cur.completed_at,
        updated_at: now,
      };
      if (input.localDraft?.content) {
        const child = threadManager.getThread(cur.child_thread_id);
        if (!child || child.projectId !== projectId || child.linkedTaskId !== cur.task_id) {
          throw new DesktopProjectError('PROJECT_THREAD_MISMATCH', 'The child thread is no longer available.', 409);
        }
        const message = threadManager.appendMessage(cur.child_thread_id, 'assistant', input.localDraft.content);
        ev.artifact_refs = [`thread:${cur.child_thread_id}#${message.id}`];
      }
      this.outbox.set(cur.operation_id, updated);

      // Deliver concise structured handoff envelope to Root Thread
      try {
        threadManager.appendMessage(
          project.root_thread_id,
          'assistant',
          `[PROJECT HANDOFF · ${updated.work_unit_id} · ${updated.status}] ${ev.summary} (digest=${ev.output_digest.slice(0, 12)})`,
        );
      } catch { /* root thread optional if archived */ }

      const promoted = updated.status === 'completed' || updated.status === 'failed'
        ? this.promoteReadyNoLock(project, now) : [];
      this.persistNoLock();
      return { outbox: structuredClone(updated), deduplicated: false, promotedOperationIds: promoted };
    });
  }

  /** Called inside the durable outbox mutation that released worker capacity. */
  private promoteReadyNoLock(project: ProjectRecord, now: string): string[] {
    if (project.status !== 'active') return [];
    const { project_id: projectId, lobby_id: lobbyId } = project;
    const promoted: string[] = [];
    const allProj = [...this.outbox.values()].filter((o) => o.project_id === projectId && o.lobby_id === lobbyId);
    const byUnit = new Map(allProj.map((o) => [o.work_unit_id, o]));
    for (const cand of allProj) {
      if (cand.status !== 'queued' || cand.blocked_by_request_id) continue;
      if (!cand.depends_on.every((d) => canAdvanceProjectDependency(byUnit.get(d)))) continue;
      // C2 Path B: Never silently activate a dependent unit that requires human approval!
      if (cand.requires_human_approval) {
        const reqId = `dreq_${randomUUID().slice(0, 10)}`;
        const category = cand.approval_category || 'scope_change';
        const opDigest = createHash('sha256')
          .update(JSON.stringify({ op: cand.operation_id, workUnit: cand.work_unit_id, paths: cand.target_paths, cost: cand.estimated_cost_usd }))
          .digest('hex');
        const termsDigest = computeProjectApprovalTermsDigest({
          lobby_id: lobbyId,
          project_id: projectId,
          thread_id: cand.child_thread_id,
          task_id: cand.task_id,
          request_id: reqId,
          category,
          project_revision: project.revision,
          operation_digest: opDigest,
        });
        const blockingReq: DesktopProjectRequestRecord = {
          request_id: reqId,
          project_id: projectId,
          lobby_id: lobbyId,
          root_thread_id: project.root_thread_id,
          child_thread_id: cand.child_thread_id,
          task_id: cand.task_id,
          operation_id: cand.operation_id,
          operation_digest: opDigest,
          project_revision: project.revision,
          agent_id: cand.assignee_agent_id,
          category,
          title: `Approval required: ${cand.work_unit_id}`,
          description: `Deferred human approval gate for dependent work unit "${cand.work_unit_id}".`,
          status: 'pending',
          terms_digest: termsDigest,
          created_at: now,
          updated_at: now,
        };
        this.requests.set(reqId, blockingReq);
        this.outbox.set(cand.operation_id, {
          ...cand,
          status: 'blocked',
          blocked_by_request_id: reqId,
          blocked_reason: `awaiting_human_approval:${category}`,
          updated_at: now,
        });
        continue;
      }
      if (projectActivationBlock(project, cand, [...byUnit.values()])) continue;
      const nextCand: ProjectOutboxRecord = {
        ...cand,
        dependency_digests: Object.fromEntries(cand.depends_on.map((id) => [id, byUnit.get(id)?.evidence?.output_digest ?? ''])),
        status: 'active',
        blocked_reason: cand.requires_worktree && !cand.worktree_path ? 'preparing_isolated_worktree' : null,
        updated_at: now,
      };
      this.outbox.set(cand.operation_id, nextCand);
      byUnit.set(cand.work_unit_id, nextCand);
      promoted.push(cand.operation_id);
    }
    return promoted;
  }

  controlOutboxUnit(
    workspaceDir: string,
    projectId: string,
    input: {
      operationId: string;
      action: 'reassign' | 'cancel' | 'pause' | 'resume' | 'quota_exhausted' | 'skip_disposition';
      expectedAssignmentRevision: number;
      threadManager?: ThreadWorkbenchManager;
      promotedOperationIds?: string[];
      nextAssigneeAgentId?: string;
      approvedHandoff?: NonNullable<ProjectOutboxRecord['worker_handoff']> & { runtime: string };
      nextBillingMode?: 'free_local' | 'included_plan' | 'metered_api';
      explicitBillingSwitchApproved?: boolean;
      reason?: string;
    },
  ): ProjectOutboxRecord {
    return this.withLock(() => {
      this.reloadIfBacked();
      const lobbyId = canonicalWorkspaceLobbyId(workspaceDir);
      const project = this.projects.get(projectId);
      if (!project || project.lobby_id !== lobbyId) {
        throw new DesktopProjectError('PROJECT_NOT_FOUND', `Project "${projectId}" not found.`, 404);
      }
      if (project.status === 'archived') {
        throw new DesktopProjectError('PROJECT_ARCHIVED', `Project "${projectId}" is archived.`, 409);
      }
      if (!VALID_OUTBOX_CONTROL_ACTIONS.has(input.action)) {
        throw new DesktopProjectError('INVALID_CONTROL_ACTION', `Unknown outbox control action "${String(input.action)}".`, 400);
      }
      const cur = this.outbox.get(input.operationId);
      if (!cur || cur.project_id !== projectId || cur.lobby_id !== lobbyId) {
        throw new DesktopProjectError('OUTBOX_NOT_FOUND', `Outbox "${input.operationId}" not found.`, 404);
      }
      if (cur.assignment_revision !== input.expectedAssignmentRevision) {
        throw new DesktopProjectError('WORK_UNIT_FENCED', 'Stale assignment_revision.', 409);
      }
      if (cur.reconciliation_required) {
        throw new DesktopProjectError('RECONCILIATION_REQUIRED', 'Reconcile the previous external action before changing this attempt.', 409);
      }
      if (cur.status === 'completed' || (cur.status === 'cancelled' && input.action !== 'skip_disposition')) {
        throw new DesktopProjectError('WORK_UNIT_TERMINAL', `Cannot ${input.action} terminal work unit "${cur.work_unit_id}" (${cur.status}).`, 409);
      }
      if ((input.action === 'resume' || input.action === 'reassign') && project.status !== 'active') {
        throw new DesktopProjectError('PROJECT_NOT_ACTIVE', 'Resume the project before restarting a work unit.', 409);
      }
      const handoff = input.approvedHandoff;
      if (handoff?.reviewerRuntime) {
        // Routing a review cannot transfer authorship, grant acceptance or discard the tested tree.
        const reviewer = input.nextAssigneeAgentId?.trim();
        if (!reviewer || reviewer === cur.assignee_agent_id || !project.selected_roster_ids.includes(reviewer)
            || cur.status !== 'in_review' || cur.requires_human_approval || cur.blocked_by_request_id
            || cur.evidence?.reviewer_agent_id || cur.reviewed_selection_digest || cur.workbench_publish_op_id) {
          throw new DesktopProjectError('REVIEW_ROUTE_FORBIDDEN', 'An independent reviewer and an unreviewed result are required.', 409);
        }
        const routed: ProjectOutboxRecord = {
          ...cur, reviewer_agent_id: reviewer, assignment_revision: cur.assignment_revision + 1,
          lease_token: 'dlease_' + randomUUID().replace(/-/g, ''), updated_at: new Date().toISOString(),
        };
        input.threadManager?.updateThreadCoordination(cur.child_thread_id, { assignedAgents: [cur.assignee_agent_id, reviewer] });
        this.outbox.set(cur.operation_id, routed);
        this.persistNoLock();
        return structuredClone(routed);
      }
      if (input.action === 'reassign') {
        const nextAgent = String(input.nextAssigneeAgentId ?? '').trim();
        if (cur.requires_human_approval && (nextAgent !== cur.assignee_agent_id
            || (input.nextBillingMode ?? cur.billing_mode) !== cur.billing_mode)) {
          throw new DesktopProjectError('APPROVAL_SCOPE_CHANGED', 'Cancel and resubmit this operation for approval of the new scope.', 409);
        }
        if (!nextAgent || !project.selected_roster_ids.includes(nextAgent)) {
          throw new DesktopProjectError('AGENT_NOT_IN_PROJECT_ROSTER', `Agent "${nextAgent}" not in project roster.`, 403);
        }
        if (cur.reviewer_agent_id && cur.reviewer_agent_id === nextAgent) {
          throw new DesktopProjectError('SELF_REVIEW_FORBIDDEN', `Cannot reassign work unit to its own independent reviewer "${nextAgent}".`, 403);
        }
        const bill = assertNoSilentBillingSwitch({
          previousBillingMode: cur.billing_mode,
          nextBillingMode: input.nextBillingMode ?? cur.billing_mode,
          localOnly: cur.local_only,
          explicitBillingSwitchApproved: input.explicitBillingSwitchApproved,
        });
        if (!bill.ok) throw new DesktopProjectError(bill.code, bill.error, 403);
      }
      const allProj = [...this.outbox.values()].filter((o) => o.project_id === projectId && o.lobby_id === lobbyId);
      const cancelling = input.action === 'cancel' || input.action === 'skip_disposition';
      const retrying = input.action === 'resume' || input.action === 'reassign';
      const candidate = input.action === 'reassign' ? { ...cur, assignee_agent_id: input.nextAssigneeAgentId!.trim() } : cur;
      const waitReason = projectActivationBlock(project, candidate, allProj);
      if (retrying && cur.requires_human_approval && !cur.blocked_by_request_id && !waitReason) {
        throw new DesktopProjectError('FRESH_APPROVAL_REQUIRED', 'Submit a new operation to obtain fresh approval for another attempt.', 409);
      }
      const preservedReason = cur.blocked_by_request_id ? `awaiting_human_approval:${cur.approval_category || 'scope_change'}`
        : waitReason ?? (cur.requires_worktree && !cur.worktree_path ? 'preparing_isolated_worktree' : null);
      const preservedStatus: ProjectWorkUnitStatus = cur.blocked_by_request_id ? 'blocked' : waitReason ? 'queued' : 'active';
      const nextLease = `dlease_${randomUUID().replace(/-/g, '')}`;
      const now = new Date().toISOString();
      const updated: ProjectOutboxRecord = {
        ...cur,
        assignment_revision: cur.assignment_revision + 1,
        lease_token: nextLease,
        updated_at: now,
        runtime_session_id: null,
        runtime_model: undefined,
        runtime_model_revision: undefined,
        ...(retrying ? { evidence: null, tested_tree_sha256: null, reviewed_selection_digest: null, completed_at: null, last_error: null, task_input_digest: undefined, attempt_id: `datt_${randomUUID().slice(0, 8)}` } : {}),
        ...(cancelling ? { blocked_by_request_id: null } : {}),
        ...(input.action === 'reassign' ? {
          worker_handoff: handoff ? { id: handoff.id, digest: handoff.digest, brief: handoff.brief,
            excerpts: handoff.excerpts, editorBinding: handoff.editorBinding, worktreeDigest: handoff.worktreeDigest } : undefined,
          ...(handoff ? { provider_profile: handoff.runtime, estimated_cost_usd: 0 } : {}),
        } : {}),
        ...(input.action === 'reassign'
          ? { assignee_agent_id: input.nextAssigneeAgentId!.trim(), billing_mode: input.nextBillingMode ?? cur.billing_mode, status: preservedStatus, blocked_reason: preservedReason }
          : input.action === 'cancel'
            ? { status: 'cancelled' as const, blocked_reason: input.reason ?? 'cancelled' }
            : input.action === 'skip_disposition'
              ? { disposition: 'explicitly_skipped' as const, status: 'cancelled' as const, blocked_reason: input.reason ?? 'explicitly_skipped' }
              : input.action === 'pause' || input.action === 'quota_exhausted'
                ? { status: 'blocked' as const, blocked_reason: input.action === 'quota_exhausted' ? 'provider_quota_exhausted' : 'paused' }
                : { status: preservedStatus, blocked_reason: preservedReason }),
      };
      if (input.threadManager && updated.assignee_agent_id !== cur.assignee_agent_id) {
        input.threadManager.updateThreadCoordination(cur.child_thread_id, {
          assignedAgents: [updated.assignee_agent_id, ...(cur.reviewer_agent_id ? [cur.reviewer_agent_id] : [])],
        });
      }
      if (cancelling && cur.blocked_by_request_id) {
        const req = this.requests.get(cur.blocked_by_request_id);
        if (req) this.requests.set(req.request_id, { ...req, status: 'rejected', decided_at: now, updated_at: now });
      }
      this.outbox.set(cur.operation_id, updated);
      if (updated.status === 'blocked' || updated.status === 'cancelled') {
        const promoted = this.promoteReadyNoLock(project, now);
        input.promotedOperationIds?.push(...promoted);
      }
      this.persistNoLock();
      return structuredClone(updated);
    });
  }

  triageRequest(
    workspaceDir: string,
    projectId: string,
    input: {
      requestId: string;
      actorKind: 'boss' | 'human';
      actorId: string;
      decision: 'approved' | 'rejected' | 'deferred';
      notes?: string;
      bulkApproveAll?: boolean;
      voiceSigned?: boolean;
      expectedThreadId?: string;
      expectedRevisionDigest?: string;
      resolveLiveRevisionDigest?: (inputs: ReturnType<DesktopProjectStore['getWorkspaceProcessFlowInputs']>) => string | null;
      receipt?: DecisionReceipt | null;
      trustedPublicKeysPem?: readonly string[];
      revokedSignerIds?: ReadonlySet<string>;
      nowMs?: number;
    },
  ): { request: DesktopProjectRequestRecord; resumedOperationId: string | null } {
    return this.withLock(() => {
      this.reloadIfBacked();
      if (input.voiceSigned) {
        throw new DesktopProjectError(
          'VOICE_CANNOT_SIGN',
          'Voice input cannot sign or approve project requests; explicit verified human confirmation is required.',
          403,
        );
      }
      if (input.bulkApproveAll) {
        throw new DesktopProjectError('BULK_APPROVAL_FORBIDDEN', 'Bulk approve-all is forbidden.', 400);
      }
      if (!VALID_PROJECT_DECISIONS.has(input.decision)) {
        throw new DesktopProjectError('INVALID_DECISION', 'Decision must be approved, rejected, or deferred.', 400);
      }
      const lobbyId = canonicalWorkspaceLobbyId(workspaceDir);
      const project = this.projects.get(projectId);
      if (!project || project.lobby_id !== lobbyId) {
        throw new DesktopProjectError('PROJECT_NOT_FOUND', `Project "${projectId}" not found.`, 404);
      }
      if (project.status === 'archived') {
        throw new DesktopProjectError('PROJECT_ARCHIVED', `Project "${projectId}" is archived.`, 409);
      }
      const manages = input.actorId === project.owner_id || project.members.some((m) =>
        m.principalId === input.actorId && m.status === 'active' && m.role === 'project_manager');
      if (!manages && !(input.actorKind === 'boss' && input.actorId === project.boss_agent_id)) {
        throw new DesktopProjectError('PROJECT_MANAGER_REQUIRED', 'Project decision authority required.', 403);
      }
      if (input.actorKind === 'boss' && !project.boss_agent_id) {
        throw new DesktopProjectError('NO_PROJECT_BOSS', 'Project has no appointed Boss to perform boss triage.', 403);
      }
      const reqItem = this.requests.get(input.requestId);
      if (!reqItem || reqItem.project_id !== projectId || reqItem.lobby_id !== lobbyId) {
        throw new DesktopProjectError('SCOPE_TUPLE_MISMATCH', `Request "${input.requestId}" not found in project.`, 404);
      }
      if (reqItem.status !== 'pending' && reqItem.status !== 'deferred') {
        throw new DesktopProjectError('REQUEST_ALREADY_DECIDED', `Request already ${reqItem.status}.`, 409);
      }
      const boundThreadId = reqItem.child_thread_id || reqItem.root_thread_id;
      if (input.expectedThreadId && input.expectedThreadId.trim() !== boundThreadId) {
        throw new DesktopProjectError(
          'SCOPE_TUPLE_MISMATCH',
          `Request "${reqItem.request_id}" does not match thread "${input.expectedThreadId}".`,
          409,
        );
      }
      if (
        input.expectedRevisionDigest !== undefined &&
        (!input.expectedRevisionDigest.trim() || input.expectedRevisionDigest.trim() !==
          input.resolveLiveRevisionDigest?.(this.processFlowInputsLocked(workspaceDir)))
      ) {
        throw new DesktopProjectError(
          'REVISION_MISMATCH',
          'Node revision digest changed before approval; refresh before approving.',
          409,
        );
      }
      if (input.decision === 'approved' && reqItem.agent_id === input.actorId) {
        throw new DesktopProjectError(
          'SELF_REVIEW_FORBIDDEN',
          'An actor cannot self-approve a request they originated.',
          403,
        );
      }
      if (reqItem.operation_id && input.decision === 'approved') {
        const op = this.outbox.get(reqItem.operation_id);
        if (!op || op.status !== 'blocked' || op.blocked_by_request_id !== reqItem.request_id
            || op.task_id !== reqItem.task_id || op.assignee_agent_id !== reqItem.agent_id
            || op.child_thread_id !== reqItem.child_thread_id || !op.blocked_reason?.startsWith('awaiting_human_approval:')) {
          throw new DesktopProjectError('REQUEST_OPERATION_STALE', 'Operation no longer awaits this approval.', 409);
        }
        const liveTerms = createHash('sha256').update(JSON.stringify({
          op: op.operation_id, workUnit: op.work_unit_id, paths: op.target_paths, cost: op.estimated_cost_usd,
        })).digest('hex');
        if (liveTerms !== reqItem.operation_digest || op.project_id !== projectId || op.lobby_id !== lobbyId ||
            !isHumanOnlyProjectCategory(reqItem.category) || op.blocked_reason !== `awaiting_human_approval:${reqItem.category}`) {
          throw new DesktopProjectError('REQUEST_OPERATION_STALE', 'Operation terms changed. Request a new approval.', 409);
        }
        const all = [...this.outbox.values()].filter((o) => o.project_id === projectId && o.lobby_id === lobbyId);
        const reason = projectActivationBlock(project, op, all);
        if (reason) throw new DesktopProjectError('WORK_UNIT_BLOCKED', reason, 409);
      }
      const humanOnly = isHumanOnlyProjectCategory(reqItem.category);
      if (humanOnly && input.actorKind !== 'human') {
        throw new DesktopProjectError('HUMAN_AUTHORITY_REQUIRED', `Category "${reqItem.category}" requires human DecisionReceipt.`, 403);
      }
      if (humanOnly && input.decision === 'approved') {
        if (typeof reqItem.project_revision === 'number' && reqItem.project_revision !== project.revision) {
          throw new DesktopProjectError(
            'RECEIPT_STALE_REVISION',
            `Request was issued at project revision ${reqItem.project_revision}, but live revision is ${project.revision}; re-issue approval.`,
            409,
          );
        }
        const ver = verifyProjectScopedDecisionReceipt({
          receipt: input.receipt,
          expectedLobbyId: lobbyId,
          expectedProjectId: projectId,
          expectedThreadId: boundThreadId,
          expectedTaskId: reqItem.task_id ?? '',
          expectedRequestId: reqItem.request_id,
          expectedCategory: reqItem.category,
          expectedProjectRevision: project.revision,
          expectedOperationDigest: reqItem.operation_digest ?? '',
          expectedAgentId: reqItem.agent_id,
          expectedDecidedBy: input.actorId,
          expectedDecision: 'approved',
          trustedPublicKeysPem: input.trustedPublicKeysPem ?? [],
          revokedSignerIds: input.revokedSignerIds,
          consumedDigests: this.consumedReceiptDigests,
          nowMs: input.nowMs,
        });
        if (!ver.ok) throw new DesktopProjectError(ver.code, ver.error, 403);
        this.consumedReceiptDigests.add(ver.payloadDigest);
      }
      const now = new Date().toISOString();
      const updatedReq: DesktopProjectRequestRecord = {
        ...reqItem,
        status: input.decision,
        decided_by: input.actorId,
        decided_at: now,
        decision_notes: input.notes,
        ...(input.receipt ? { decision_receipt: input.receipt } : {}),
        updated_at: now,
      };
      this.requests.set(reqItem.request_id, updatedReq);

      let resumedOperationId: string | null = null;
      if (reqItem.operation_id) {
        const op = this.outbox.get(reqItem.operation_id);
        if (op && op.blocked_by_request_id === reqItem.request_id) {
          if (input.decision === 'approved') {
            this.outbox.set(op.operation_id, {
              ...op,
              assignment_revision: op.assignment_revision + 1,
              status: 'active',
              blocked_by_request_id: null,
              blocked_reason: op.requires_worktree && !op.worktree_path ? 'preparing_isolated_worktree' : null,
              updated_at: now,
            });
            resumedOperationId = op.operation_id;
          } else if (input.decision === 'rejected') {
            this.outbox.set(op.operation_id, {
              ...op,
              assignment_revision: op.assignment_revision + 1,
              status: 'cancelled',
              blocked_by_request_id: null,
              blocked_reason: 'human_request_rejected',
              updated_at: now,
            });
          }
        }
      }
      this.persistNoLock();
      return { request: structuredClone(updatedReq), resumedOperationId };
    });
  }

  getProjectBoard(workspaceDir: string, projectId: string, threadManager: ThreadWorkbenchManager): Record<string, unknown> {
    return this.withLock(() => {
      this.reloadIfBacked();
      const wsDir = normalizeWorkspaceScope(workspaceDir);
      const lobbyId = canonicalWorkspaceLobbyId(wsDir);
      const project = this.projects.get(projectId);
      if (!project || project.lobby_id !== lobbyId) {
        throw new DesktopProjectError('PROJECT_NOT_FOUND', `Project "${projectId}" not found.`, 404);
      }
      const threads = threadManager.listThreads().filter((t) => t.projectId === projectId);
      const rootThread = threads.find((t) => t.threadId === project.root_thread_id) ?? null;
      const childThreads = threads.filter((t) => t.threadRole === 'project_child');
      const outbox = [...this.outbox.values()].filter((o) => o.project_id === projectId && o.lobby_id === lobbyId);
      const requests = [...this.requests.values()].filter((r) => r.project_id === projectId && r.lobby_id === lobbyId);
      const pendingIds = requests.filter((r) => (r.status === 'pending' || r.status === 'deferred')).map((r) => r.request_id);
      const plan = this.plans.get(projectId) ?? null;
      const completionReadiness = evaluateProjectCompletionReadiness({
        outboxRecords: outbox,
        pendingRequestIds: pendingIds,
        planNodes: plan?.nodes ?? null,
      });
      return {
        project: structuredClone(project),
        rootThread,
        childThreads,
        plan: plan ? structuredClone(plan) : null,
        outbox: outbox.map((o) => redactOutboxForBoard(structuredClone(o))),
        requests: requests.map((r) => structuredClone(r)),
        completionReadiness,
        continuationBoundary: 'desktop_local_stops_on_sleep',
      };
    });
  }

  // ── Phase 47 WP-C: Canonical `project:<id>` Scoped Context Persistence ──

  upsertContextItem(
    workspaceDir: string,
    projectId: string,
    item: ProjectContextItem,
    supersedesItemId?: string | null,
  ): ProjectContextItem {
    return this.withLock(() => {
      this.reloadIfBacked();
      const wsDir = normalizeWorkspaceScope(workspaceDir);
      const lobbyId = canonicalWorkspaceLobbyId(wsDir);
      const project = this.projects.get(projectId);
      if (!project || project.lobby_id !== lobbyId) {
        throw new DesktopProjectError('PROJECT_NOT_FOUND', `Project "${projectId}" not found.`, 404);
      }
      if (project.status === 'archived') {
        throw new DesktopProjectError('PROJECT_ARCHIVED', `Project "${projectId}" is archived and read-only.`, 409);
      }
      if (item.project_id !== projectId || item.lobby_id !== lobbyId) {
        throw new DesktopProjectError('SCOPE_MISMATCH', 'Context item project/workspace mismatch.', 403);
      }
      if (supersedesItemId) {
        const prevKey = `${lobbyId}::${projectId}::${supersedesItemId}`;
        const prev = this.contextItems.get(prevKey);
        if (!prev) {
          throw new DesktopProjectError('CONTEXT_ITEM_NOT_FOUND', `Supersede target "${supersedesItemId}" not found.`, 404);
        }
        if (prev.conflict_status === 'superseded' || prev.withdrawn_at) {
          throw new DesktopProjectError('CONTEXT_SUPERSEDED', `Context item "${supersedesItemId}" was already superseded or withdrawn.`, 409);
        }
        this.contextItems.set(prevKey, {
          ...prev,
          conflict_status: 'superseded',
          updated_at: new Date().toISOString(),
        });
      }
      const key = `${lobbyId}::${projectId}::${item.item_id}`;
      const stored = structuredClone(item);
      this.contextItems.set(key, stored);
      this.persistNoLock();
      return structuredClone(stored);
    });
  }

  getContextItem(workspaceDir: string, projectId: string, itemId: string): ProjectContextItem | undefined {
    return this.withLock(() => {
      this.reloadIfBacked();
      const wsDir = normalizeWorkspaceScope(workspaceDir);
      const lobbyId = canonicalWorkspaceLobbyId(wsDir);
      const found = this.contextItems.get(`${lobbyId}::${projectId}::${itemId}`);
      return found ? structuredClone(found) : undefined;
    });
  }

  listContextItems(workspaceDir: string, projectId: string): ProjectContextItem[] {
    return this.withLock(() => {
      this.reloadIfBacked();
      const wsDir = normalizeWorkspaceScope(workspaceDir);
      const lobbyId = canonicalWorkspaceLobbyId(wsDir);
      const prefix = `${lobbyId}::${projectId}::`;
      const out: ProjectContextItem[] = [];
      for (const [k, v] of this.contextItems.entries()) {
        if (k.startsWith(prefix)) out.push(structuredClone(v));
      }
      return out.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    });
  }

  withdrawContextItem(
    workspaceDir: string,
    projectId: string,
    itemId: string,
    actorId: string,
    reason: string,
  ): ProjectContextItem | undefined {
    return this.withLock(() => {
      this.reloadIfBacked();
      const wsDir = normalizeWorkspaceScope(workspaceDir);
      const lobbyId = canonicalWorkspaceLobbyId(wsDir);
      const key = `${lobbyId}::${projectId}::${itemId}`;
      const existing = this.contextItems.get(key);
      if (!existing) return undefined;
      const now = new Date().toISOString();
      const updated: ProjectContextItem = {
        ...existing,
        approval_state: 'withdrawn',
        rights_classification: 'withdrawn',
        title: '[WITHDRAWN]',
        content: '[WITHDRAWN]',
        source_ref: '[WITHDRAWN]',
        tags: [],
        firewall_findings: [],
        withdrawn_at: now,
        withdrawn_by: actorId,
        withdrawal_reason: reason.slice(0, 300),
        updated_at: now,
      };
      this.contextItems.set(key, updated);
      this.persistNoLock();
      return structuredClone(updated);
    });
  }

  listAllContextItems(): ProjectContextItem[] {
    return this.withLock(() => {
      this.reloadIfBacked();
      return [...this.contextItems.values()].map((i) => structuredClone(i));
    });
  }

  getForgeSnapshot(): Record<string, unknown> | null {
    return this.withLock(() => {
      this.reloadIfBacked();
      return this.forgeState ? structuredClone(this.forgeState) : null;
    });
  }

  saveForgeSnapshot(snapshot: Record<string, unknown>): void {
    this.withLock(() => {
      this.reloadIfBacked();
      const previous = this.forgeState;
      if (snapshot.stateSeq !== undefined && snapshot.stateSeq !== Number(previous?.stateSeq ?? 0) + 1) {
        throw new DesktopProjectError('FORGE_STATE_CONFLICT', 'Forge state changed in another panel. Refresh before retrying.', 409);
      }
      this.forgeState = structuredClone(snapshot);
      try {
        this.persistNoLock();
      } catch (err) {
        this.forgeState = previous;
        throw err;
      }
    });
  }

  // ── Phase 48 / Sprint 48.0.3 — Exact-Tree Separate Review, Changed-Hunk Retest, Single-PR Draft Publish & Delivery Record v1 ──

  /**
   * Binds a separate reviewer's exact hunk selection (`reviewedSelectionDigest`) to an outbox unit.
   * - Refuses self-review (`403 SELF_REVIEW_FORBIDDEN`) and stale revisions (`409 REVISION_MISMATCH`).
   * - Refuses unverified `worker_reported` evidence (`409 VERIFICATION_REQUIRED`).
   * - If `reviewedSelectionDigest !== op.tested_tree_sha256`, expires the prior pass and returns
   *   `retestRequired: true` (`SELECTION_RETEST_REQUIRED`) until AOS retests the trimmed tree.
   */
  recordReviewedSelection(
    workspaceDir: string,
    projectId: string,
    input: {
      operationId: string;
      expectedAssignmentRevision: number;
      reviewerId: string;
      reviewedSelectionDigest: string;
      selectedFiles?: string[];
    },
  ): { retestRequired: boolean; code?: 'SELECTION_RETEST_REQUIRED'; outbox: ProjectOutboxRecord } {
    return this.withLock(() => {
      this.reloadIfBacked();
      const lobbyId = canonicalWorkspaceLobbyId(workspaceDir);
      const project = this.projects.get(projectId);
      const cur = this.outbox.get(input.operationId);
      if (!project || !cur || cur.project_id !== projectId || cur.lobby_id !== lobbyId) {
        throw new DesktopProjectError('OUTBOX_NOT_FOUND', `Outbox "${input.operationId}" not found.`, 404);
      }
      if (project.status !== 'active') {
        throw new DesktopProjectError('PROJECT_NOT_ACTIVE', 'Resume the project before reviewing selection.', 409);
      }
      if (cur.assignment_revision !== input.expectedAssignmentRevision) {
        throw new DesktopProjectError(
          'REVISION_MISMATCH',
          `Assignment revision mismatch: expected ${cur.assignment_revision}, got ${input.expectedAssignmentRevision}.`,
          409,
        );
      }
      const reviewerId = String(input.reviewerId ?? '').trim();
      if (!reviewerId || reviewerId === cur.assignee_agent_id) {
        throw new DesktopProjectError('SELF_REVIEW_FORBIDDEN', 'Reviewer must be distinct from the implementing worker.', 403);
      }
      if (cur.reviewer_agent_id && cur.reviewer_agent_id !== reviewerId) {
        throw new DesktopProjectError('REVIEWER_MISMATCH', 'Use the designated independent reviewer.', 403);
      }
      if (cur.status !== 'in_review' || cur.reconciliation_required || cur.workbench_publish_op_id) {
        throw new DesktopProjectError('WORK_UNIT_FENCED', 'This selection is no longer open for review.', 409);
      }
      const selDigest = String(input.reviewedSelectionDigest ?? '').trim();
      if (!/^[a-f0-9]{64}$/.test(selDigest)) {
        throw new DesktopProjectError('INVALID_REQUEST', 'reviewedSelectionDigest is required.', 400);
      }
      const verified = hasAuthoritativeTestVerification(cur.evidence, cur.tested_tree_sha256);
      // Only the same reviewer may replace a previously bound, stale selection.
      // Never revive a pass even when the reviewer goes back to the first tree.
      const pendingRetest = cur.execution_mode === 'isolated_worktree' && !!cur.reviewed_selection_digest
        && cur.reviewer_agent_id === reviewerId && cur.evidence?.reviewer_agent_id === reviewerId
        && cur.evidence.verification_provenance === 'aos_verified' && cur.evidence.verified_tests_passed === false;
      if (!verified && !pendingRetest) {
        throw new DesktopProjectError(
          'VERIFICATION_REQUIRED',
          'Authoritative AOS or CI test verification is required before review selection binding; worker_reported claims are not sufficient.',
          409,
        );
      }
      const now = new Date().toISOString();
      const matched = verified && cur.tested_tree_sha256 === selDigest;
      const updated: ProjectOutboxRecord = {
        ...cur,
        reviewed_selection_digest: selDigest,
        reviewer_agent_id: reviewerId,
        evidence: cur.evidence
          ? {
              ...cur.evidence,
              reviewer_agent_id: reviewerId,
              review_verdict: matched ? 'approved' : undefined,
              verified_tests_passed: matched ? cur.evidence.verified_tests_passed : false,
              reported_at: now,
            }
          : cur.evidence,
        last_error: matched ? null : 'SELECTION_RETEST_REQUIRED: Selected hunks differ from tested tree; retest required before publishing.',
        updated_at: now,
      };
      this.outbox.set(cur.operation_id, updated);
      this.persistNoLock();
      return matched
        ? { retestRequired: false, outbox: structuredClone(updated) }
        : { retestRequired: true, code: 'SELECTION_RETEST_REQUIRED', outbox: structuredClone(updated) };
    });
  }

  /**
   * Records a fresh independent AOS verification pass over the materialized trimmed selection,
   * re-aligning `tested_tree_sha256 === reviewed_selection_digest` with `provenance: 'aos_verified'`.
   */
  recordSelectionRetestVerdict(
    workspaceDir: string,
    projectId: string,
    threadManager: ThreadWorkbenchManager,
    input: {
      operationId: string;
      expectedAssignmentRevision: number;
      reviewedSelectionDigest: string;
      passed: boolean;
      verdicts: VerificationVerdict[];
      summary: string;
    },
  ): { outbox: ProjectOutboxRecord } {
    return this.withLock(() => {
      this.reloadIfBacked();
      const lobbyId = canonicalWorkspaceLobbyId(workspaceDir);
      const project = this.projects.get(projectId);
      const cur = this.outbox.get(input.operationId);
      if (!project || !cur || cur.project_id !== projectId || cur.lobby_id !== lobbyId) {
        throw new DesktopProjectError('OUTBOX_NOT_FOUND', `Outbox "${input.operationId}" not found.`, 404);
      }
      if (cur.assignment_revision !== input.expectedAssignmentRevision) {
        throw new DesktopProjectError('REVISION_MISMATCH', 'Outbox revision changed before selection retest settled.', 409);
      }
      if (project.status !== 'active' || cur.status !== 'in_review' || cur.execution_mode !== 'isolated_worktree'
          || !cur.reviewer_agent_id || cur.workbench_publish_op_id || cur.reconciliation_required) {
        throw new DesktopProjectError('WORK_UNIT_FENCED', 'Selection retest is no longer active.', 409);
      }
      if (input.passed && (!input.verdicts.some(v => v.required === true)
          || input.verdicts.some(v => v.taskId !== cur.task_id || !v.verdictId || !v.verifierId
            || (v.required !== false && !v.passed) || v.artifactSha256 !== cur.reviewed_selection_digest))) {
        throw new DesktopProjectError('SELECTION_RETEST_REQUIRED', 'Verification does not cover this task and selection.', 409);
      }
      if (!cur.reviewed_selection_digest || cur.reviewed_selection_digest !== input.reviewedSelectionDigest) {
        throw new DesktopProjectError('SELECTION_RETEST_REQUIRED', 'Retested digest does not match current reviewed selection.', 409);
      }
      const now = new Date().toISOString();
      const updated: ProjectOutboxRecord = {
        ...cur,
        tested_tree_sha256: input.passed ? input.reviewedSelectionDigest : null,
        evidence: {
          result_id: `retest_${randomUUID().replace(/-/g, '')}`,
          summary: input.summary.slice(0, 1000),
          output_digest: input.reviewedSelectionDigest,
          verified_tests_passed: input.passed,
          verification_provenance: 'aos_verified',
          tested_tree_sha256: input.passed ? input.reviewedSelectionDigest : null,
          verification_verdicts: structuredClone(input.verdicts),
          test_command: input.verdicts.map((v) => v.verifierId).join(', '),
          reviewer_agent_id: cur.reviewer_agent_id ?? undefined,
          review_verdict: input.passed && cur.reviewer_agent_id ? 'approved' : undefined,
          reported_at: now,
        },
        last_error: input.passed ? null : input.summary.slice(0, 500),
        updated_at: now,
      };
      this.outbox.set(cur.operation_id, updated);
      this.persistNoLock();
      try {
        threadManager.appendMessage(
          project.root_thread_id,
          'assistant',
          `[AOS SELECTION RETEST · ${updated.work_unit_id} · ${input.passed ? 'PASS' : 'FAIL'}] ${input.summary} (selection=${input.reviewedSelectionDigest.slice(0, 12)})`,
        );
      } catch { /* optional */ }
      return { outbox: structuredClone(updated) };
    });
  }

  /**
   * Verifies every single-PR Draft publication gate and durably persists the publish idempotency
   * intent BEFORE invoking the GitHub PR provider so crash/restart reconciliation recovers the
   * exact same single PR without duplicates.
   */
  beginDraftPrPublishIntent(
    workspaceDir: string,
    projectId: string,
    input: {
      operationId: string;
      expectedAssignmentRevision: number;
      targetRepo: string;
      targetBaseBranch: string;
      workbenchTermsDigest?: string;
      planId?: string;
      receipt: DecisionReceipt | null | undefined;
      trustedPublicKeysPem: readonly string[];
      revokedSignerIds?: ReadonlySet<string>;
      reviewerId?: string;
    },
  ): {
    publishOpId: string;
    publishBranch: string;
    termsDigest: string;
    reconcileExisting: boolean;
    alreadyPublished: boolean;
    outbox: ProjectOutboxRecord;
  } {
    return this.withLock(() => {
      this.reloadIfBacked();
      const lobbyId = canonicalWorkspaceLobbyId(workspaceDir);
      const project = this.projects.get(projectId);
      const cur = this.outbox.get(input.operationId);
      if (!project || !cur || cur.project_id !== projectId || cur.lobby_id !== lobbyId) {
        throw new DesktopProjectError('OUTBOX_NOT_FOUND', `Outbox "${input.operationId}" not found.`, 404);
      }
      if (project.status !== 'active') {
        throw new DesktopProjectError('PROJECT_NOT_ACTIVE', 'Resume the project before publishing a Draft PR.', 409);
      }
      if (cur.assignment_revision !== input.expectedAssignmentRevision) {
        throw new DesktopProjectError(
          'REVISION_MISMATCH',
          `Assignment revision mismatch: expected ${cur.assignment_revision}, got ${input.expectedAssignmentRevision}.`,
          409,
        );
      }
      const effectiveReviewer = cur.reviewer_agent_id || '';
      if ((input.reviewerId && input.reviewerId !== effectiveReviewer)
          || (cur.status !== 'in_review' && !cur.delivery_record_id)) {
        throw new DesktopProjectError('WORK_UNIT_FENCED', 'The reviewer or work unit changed.', 409);
      }
      if (!effectiveReviewer || effectiveReviewer === cur.assignee_agent_id) {
        throw new DesktopProjectError('SELF_REVIEW_FORBIDDEN', 'A distinct reviewer is required before publishing a Draft PR.', 403);
      }
      if (!cur.reviewed_selection_digest) {
        throw new DesktopProjectError('SELECTION_RETEST_REQUIRED', 'Bind and review exact hunk selection before publishing.', 409);
      }
      if (!hasAuthoritativeTestVerification(cur.evidence, cur.reviewed_selection_digest)) {
        const code = cur.evidence?.verification_provenance === 'worker_reported' || cur.evidence?.verification_provenance === 'legacy_worker_reported'
          ? 'VERIFICATION_REQUIRED'
          : 'SELECTION_RETEST_REQUIRED';
        throw new DesktopProjectError(
          code,
          code === 'VERIFICATION_REQUIRED'
            ? 'Unverified worker_reported test claims cannot authorize Draft PR publication; run independent AOS verifiers first.'
            : 'Selected hunks changed after the last test pass; retest the exact reviewed selection before publishing.',
          409,
        );
      }

      const termsDigest = computeDraftPrApprovalTermsDigest({
        projectId,
        operationId: cur.operation_id,
        assignmentRevision: cur.assignment_revision,
        reviewedSelectionDigest: cur.reviewed_selection_digest,
        targetRepo: input.targetRepo,
        targetBaseBranch: input.targetBaseBranch,
        workbenchTermsDigest: input.workbenchTermsDigest,
      });

      if (cur.evidence?.review_verdict !== 'approved' || cur.evidence.reviewer_agent_id !== effectiveReviewer
          || cur.tested_tree_sha256 !== cur.reviewed_selection_digest) {
        throw new DesktopProjectError('VERIFICATION_REQUIRED', 'Review the exact tested selection before publishing.', 409);
      }
      if (!input.receipt || !input.trustedPublicKeysPem.length) {
        throw new DesktopProjectError(
          'INVALID_DECISION_RECEIPT',
          'A cryptographically verified Ed25519 DecisionReceipt from a trusted signer is required to publish a Draft PR.',
          403,
        );
      }
      const sigRes = verifyDecisionReceiptEd25519(input.receipt, {
        trustedPublicKeys: input.trustedPublicKeysPem,
        expectedTermsDigest: termsDigest,
      });
      if (!sigRes.valid || input.receipt.payload.decision !== 'approved'
          || (input.planId && input.receipt.payload.request_id !== 'draft_pr_' + cur.operation_id)
          || input.receipt.payload.lobby_id !== lobbyId || input.receipt.payload.agent_id !== cur.assignee_agent_id) {
        throw new DesktopProjectError(
          'INVALID_DECISION_RECEIPT',
          sigRes.reason || 'DecisionReceipt signature or bound draft PR terms digest failed verification.',
          403,
        );
      }
      if (input.revokedSignerIds?.has(input.receipt.signer.id)) {
        throw new DesktopProjectError('INVALID_DECISION_RECEIPT', `Signer "${input.receipt.signer.id}" is revoked.`, 403);
      }

      const deterministicSuffix = createHash('sha256')
        .update(`${projectId}:${cur.operation_id}:rev${cur.assignment_revision}:${cur.reviewed_selection_digest}`)
        .digest('hex')
        .slice(0, 12);
      if ((cur.reconciliation_required || cur.workbench_publish_op_id || cur.pr_url)
          && (cur.publish_terms_digest !== termsDigest || cur.publish_receipt_digest !== input.receipt.payload_digest
            || !cur.workbench_publish_op_id)) {
        throw new DesktopProjectError('PUBLISH_INTENT_MISMATCH', 'Reconcile the original approval and destination first.', 409);
      }
      const publishOpId = cur.workbench_publish_op_id || `pub_${deterministicSuffix}`;
      const publishBranch = input.planId
        ? 'agent-os/publish/' + input.planId + '-' + createHash('sha256').update(publishOpId).digest('hex').slice(0, 12)
        : cur.worktree_branch || `agent-os/draft/${cur.work_unit_id}-${deterministicSuffix}`;

      // If already published for this exact operation, return idempotently (zero duplicate PRs).
      if (cur.pr_url && cur.pr_number) {
        return {
          publishOpId,
          publishBranch,
          termsDigest,
          reconcileExisting: true,
          alreadyPublished: true,
          outbox: structuredClone(cur),
        };
      }

      const receiptKey = `draft_pr:${input.receipt.payload_digest}`;
      const isResumingSameIntent = Boolean(cur.workbench_publish_op_id && cur.workbench_publish_op_id === publishOpId);
      if (this.consumedReceiptDigests.has(receiptKey) && !isResumingSameIntent) {
        throw new DesktopProjectError('RECEIPT_REPLAY_REJECTED', 'DecisionReceipt has already been consumed.', 409);
      }

      const updated: ProjectOutboxRecord = {
        ...cur,
        workbench_publish_op_id: publishOpId,
        publish_terms_digest: termsDigest,
        publish_receipt_digest: input.receipt.payload_digest,
        publish_target_repo: input.targetRepo,
        publish_plan_id: input.planId,
        reconciliation_required: true,
        updated_at: new Date().toISOString(),
      };
      this.consumedReceiptDigests.add(receiptKey);
      this.outbox.set(cur.operation_id, updated);
      this.persistNoLock();

      return {
        publishOpId,
        publishBranch,
        termsDigest,
        reconcileExisting: isResumingSameIntent,
        alreadyPublished: false,
        outbox: structuredClone(updated),
      };
    });
  }

  /**
   * Finalizes Draft PR publication, links `pr_number`/`pr_url`, consumes the single-use
   * `DecisionReceipt`, and persists the hash-bound Delivery Record v1.
   */
  completeDraftPrPublication(
    workspaceDir: string,
    projectId: string,
    threadManager: ThreadWorkbenchManager,
    input: {
      operationId: string;
      expectedAssignmentRevision: number;
      publishOpId: string;
      receiptDigest: string;
      prNumber: number;
      prUrl: string;
      baseSha: string;
      prHeadSha: string | null;
      selectedFiles: string[];
      workerDisplayName?: string;
      reviewerDisplayName?: string;
      reviewerAccountId?: string;
      linkedAuditBundleSha256?: string | null;
      linkedAttestationDigest?: string | null;
    },
  ): { outbox: ProjectOutboxRecord; deliveryRecord: ProjectDeliveryRecord } {
    return this.withLock(() => {
      this.reloadIfBacked();
      const lobbyId = canonicalWorkspaceLobbyId(workspaceDir);
      const project = this.projects.get(projectId);
      const cur = this.outbox.get(input.operationId);
      if (!project || !cur || cur.project_id !== projectId || cur.lobby_id !== lobbyId) {
        throw new DesktopProjectError('OUTBOX_NOT_FOUND', `Outbox "${input.operationId}" not found.`, 404);
      }
      if (cur.assignment_revision !== input.expectedAssignmentRevision) {
        throw new DesktopProjectError('REVISION_MISMATCH', 'Outbox revision changed before publication completed.', 409);
      }
      if (!cur.reviewed_selection_digest || !cur.tested_tree_sha256 || cur.reviewed_selection_digest !== cur.tested_tree_sha256) {
        throw new DesktopProjectError('SELECTION_RETEST_REQUIRED', 'Selection digest mismatch at publication completion.', 409);
      }
      const now = new Date().toISOString();
      if (project.status !== 'active' || cur.status !== 'in_review' || !cur.reconciliation_required
          || !cur.workbench_publish_op_id || cur.workbench_publish_op_id !== input.publishOpId
          || cur.publish_receipt_digest !== input.receiptDigest || !cur.publish_target_repo
          || cur.delivery_record_id || !Number.isSafeInteger(input.prNumber) || input.prNumber < 1
          || input.prUrl !== cur.publish_target_repo.replace(/(?:\.git)?\/?$/, '') + '/pull/' + input.prNumber
          || cur.repo_sha !== input.baseSha || !input.prHeadSha || !/^[a-f0-9]{40}$/.test(input.prHeadSha)
          || !hasAuthoritativeTestVerification(cur.evidence, cur.reviewed_selection_digest)
          || cur.evidence?.review_verdict !== 'approved' || cur.reviewer_agent_id !== cur.evidence.reviewer_agent_id) {
        throw new DesktopProjectError('PUBLISH_INTENT_MISMATCH', 'No matching approved in-flight Draft PR intent.', 409);
      }
      const deliveryRecord = buildDeliveryRecord({
        created_at: now,
        agreement: {
          project_id: project.project_id,
          task_id: cur.task_id,
          operation_id: cur.operation_id,
          assignment_revision: cur.assignment_revision,
          input_digest: cur.task_input_digest || createHash('sha256').update(cur.instruction || cur.work_unit_id).digest('hex'),
          acceptance_checks: [...cur.acceptance_checks],
          allowed_scope: [...cur.target_paths],
          owner_id: project.owner_id,
          budget_ceiling_usd: cur.estimated_cost_usd,
          expires_at: null,
        },
        actors: {
          attempt_id: cur.attempt_id,
          worker: {
            account_id: 'desktop-local-profile',
            agent_id: cur.assignee_agent_id,
            model_id: cur.runtime_model || cur.provider_profile,
            display_name: input.workerDisplayName || cur.assignee_agent_id,
            runtime_profile: cur.runtime_model_revision || cur.provider_profile,
          },
          reviewer: cur.reviewer_agent_id
            ? {
                account_id: input.reviewerAccountId || project.owner_id,
                agent_id: cur.reviewer_agent_id,
                model_id: 'independent-reviewer',
                display_name: input.reviewerDisplayName || cur.reviewer_agent_id,
              }
            : null,
          execution_location: 'desktop_local',
          decision_receipt_digests: [input.receiptDigest],
        },
        changes: {
          base_sha: input.baseSha,
          pr_head_sha: input.prHeadSha,
          tested_tree_sha256: cur.tested_tree_sha256,
          reviewed_selection_digest: cur.reviewed_selection_digest,
          selected_files: [...input.selectedFiles],
          pr_number: input.prNumber,
          pr_url: input.prUrl,
          pr_draft: true,
          merged_sha: null,
        },
        checks: (cur.evidence?.verification_verdicts ?? []).map((v) => ({
          check_id: v.verifierId,
          name: v.summary,
          provenance: cur.evidence?.verification_provenance ?? 'aos_verified',
          runner_id: 'aos-task-verifiers-v1',
          attempt_id: cur.attempt_id,
          observed_at: v.executedAt,
          verdict: v.passed ? 'passed' : 'failed',
          evidence_digest: v.outputDigest ?? v.artifactSha256,
        })),
        cost_breakdown: {
          confirmed_usd: 0,
          reserved_usd: 0,
          estimated_usd: cur.estimated_cost_usd,
          unresolved_usd: cur.billing_mode === 'free_local' ? 0 : cur.estimated_cost_usd,
          units: [
            {
              category: cur.billing_mode === 'metered_api' ? 'metered_api' : cur.billing_mode === 'included_plan' ? 'subscription_quota' : 'compute',
              amount_usd: cur.billing_mode === 'free_local' ? 0 : cur.estimated_cost_usd,
              freshness: cur.billing_mode === 'free_local' ? 'reported' : 'estimated',
              unit_label: cur.billing_mode === 'free_local' ? 'Local isolated worktree ($0)' : cur.provider_profile,
            },
          ],
        },
        linked_audit_bundle_sha256: input.linkedAuditBundleSha256 ?? null,
        linked_attestation_digest: input.linkedAttestationDigest ?? null,
      });

      this.consumedReceiptDigests.add(`draft_pr:${input.receiptDigest}`);
      this.deliveryRecords.set(deliveryRecord.delivery_record_id, deliveryRecord);
      const updated: ProjectOutboxRecord = {
        ...cur,
        status: 'completed',
        workbench_publish_op_id: input.publishOpId,
        pr_number: input.prNumber,
        pr_url: input.prUrl,
        delivery_record_id: deliveryRecord.delivery_record_id,
        reconciliation_required: false,
        evidence: cur.evidence
          ? {
              ...cur.evidence,
              pr_url: input.prUrl,
              pr_state: 'open',
              review_verdict: 'approved',
              reported_at: now,
            }
          : cur.evidence,
        completed_at: now,
        updated_at: now,
      };
      this.outbox.set(cur.operation_id, updated);
      this.promoteReadyNoLock(project, now);
      this.persistNoLock();
      try {
        threadManager.appendMessage(
          project.root_thread_id,
          'assistant',
          `[DRAFT PR PUBLISHED · ${updated.work_unit_id}] Opened Draft PR #${input.prNumber} (${input.prUrl}) with Delivery Record ${deliveryRecord.delivery_record_id}.`,
        );
      } catch { /* optional */ }
      return { outbox: structuredClone(updated), deliveryRecord: structuredClone(deliveryRecord) };
    });
  }

  getDeliveryRecord(workspaceDir: string, projectId: string, operationId: string): ProjectDeliveryRecord | null {
    return this.withLock(() => {
      this.reloadIfBacked();
      const lobbyId = canonicalWorkspaceLobbyId(workspaceDir);
      const cur = this.outbox.get(operationId);
      if (!cur || cur.project_id !== projectId || cur.lobby_id !== lobbyId || !cur.delivery_record_id) {
        return null;
      }
      const rec = this.deliveryRecords.get(cur.delivery_record_id);
      if (!rec || rec.delivery_record_id !== cur.delivery_record_id || rec.agreement?.project_id !== projectId
          || rec.agreement.operation_id !== operationId || rec.changes?.pr_number !== cur.pr_number
          || rec.changes?.pr_url !== cur.pr_url || rec.changes?.tested_tree_sha256 !== cur.tested_tree_sha256) return null;
      try {
        return verifyDeliveryRecordIntegrity(rec).valid ? structuredClone(rec) : null;
      } catch {
        return null;
      }
    });
  }

  /**
   * Phase 56 / Sprint 56.0.1 — Creates a project-scoped clarification or human approval request
   * bound to exact `(lobby_id, project_id, thread_id, task_id, operation_id, project_revision)`.
   */
  createRequest(
    workspaceDir: string,
    projectId: string,
    threadManager: ThreadWorkbenchManager,
    input: {
      actorId?: string;
      agentId: string;
      category: string;
      title: string;
      description?: string;
      threadId?: string | null;
      taskId?: string | null;
      operationId?: string | null;
    },
  ): DesktopProjectRequestRecord {
    return this.withLock(() => {
      this.reloadIfBacked();
      const wsDir = normalizeWorkspaceScope(workspaceDir);
      const lobbyId = canonicalWorkspaceLobbyId(wsDir);
      const project = this.projects.get(projectId);
      if (!project || project.lobby_id !== lobbyId) {
        throw new DesktopProjectError('PROJECT_NOT_FOUND', `Project "${projectId}" not found.`, 404);
      }
      if (project.status === 'archived') {
        throw new DesktopProjectError('PROJECT_ARCHIVED', `Project "${projectId}" is archived.`, 409);
      }
      if (input.actorId && input.actorId !== project.owner_id) {
        const member = project.members.find((m) => m.status === 'active' && m.principalId === input.actorId);
        if (!member || member.role === 'viewer' || (member.role !== 'project_manager' && input.actorId !== input.agentId)) {
          throw new DesktopProjectError('PROJECT_WRITE_FORBIDDEN', 'Request creation requires current project authority.', 403);
        }
      }
      assertNoSecretMaterial(input, 'desktop_project_request');
      const threadId = input.threadId?.trim() || project.root_thread_id;
      const thread = threadManager.getThread(threadId);
      if (!thread || thread.projectId !== projectId || resolve(thread.projectDir) !== resolve(wsDir)) {
        throw new DesktopProjectError('SCOPE_TUPLE_MISMATCH', `Thread "${threadId}" does not belong to project "${projectId}".`, 400);
      }
      const opId = input.operationId?.trim() || '';
      let op: ProjectOutboxRecord | undefined;
      if (opId) {
        op = this.outbox.get(opId);
        if (!op || op.project_id !== projectId || op.lobby_id !== lobbyId) {
          throw new DesktopProjectError('SCOPE_TUPLE_MISMATCH', `Operation "${opId}" does not belong to project "${projectId}".`, 400);
        }
      }
      const taskId = input.taskId?.trim() || op?.task_id || '';
      if (op && (op.task_id !== taskId || op.child_thread_id !== threadId)) {
        throw new DesktopProjectError('SCOPE_TUPLE_MISMATCH', 'Request and assignment must share a task and thread.', 409);
      }
      const category = String(input.category || 'clarification').trim();
      const title = String(input.title || '').trim().slice(0, 200);
      if (!title) {
        throw new DesktopProjectError('INVALID_REQUEST', 'Request title is required.', 400);
      }
      const reqId = `dreq_${randomUUID().slice(0, 10)}`;
      const opDigest = createHash('sha256')
        .update(JSON.stringify({ op: opId, task: taskId, category, title }))
        .digest('hex');
      const termsDigest = computeProjectApprovalTermsDigest({
        lobby_id: lobbyId,
        project_id: projectId,
        thread_id: threadId,
        task_id: taskId,
        request_id: reqId,
        category,
        project_revision: project.revision,
        operation_digest: opDigest,
      });
      const now = new Date().toISOString();
      const rec: DesktopProjectRequestRecord = {
        request_id: reqId,
        project_id: projectId,
        lobby_id: lobbyId,
        root_thread_id: project.root_thread_id,
        ...(threadId !== project.root_thread_id ? { child_thread_id: threadId } : {}),
        ...(taskId ? { task_id: taskId } : {}),
        ...(opId ? { operation_id: opId } : {}),
        operation_digest: opDigest,
        project_revision: project.revision,
        agent_id: String(input.agentId || project.owner_id).trim(),
        category,
        title,
        description: String(input.description ?? '').slice(0, 2000),
        status: 'pending',
        terms_digest: termsDigest,
        created_at: now,
        updated_at: now,
      };
      this.requests.set(reqId, rec);
      this.persistNoLock();
      return structuredClone(rec);
    });
  }

  private clarificationReplyKey(
    scopeId: string,
    projectId: string,
    requestId: string,
    clientRequestId: string,
  ): string {
    return JSON.stringify([scopeId, projectId, requestId, clientRequestId]);
  }

  /**
   * Phase 56 / Sprint 56.0.3 — Atomically commits a bounded non-authorizing clarification answer
   * with durable `(scopeId, projectId, requestId, clientRequestId)` idempotency.
   *
   * Security invariants:
   * - Rejects non-questions / human-only permission categories (`400 CLARIFICATION_REQUIRED`).
   * - Never sets `status: 'approved'`, never creates a `DecisionReceipt`, and never clears any
   *   concurrent permission, spend, or review blocker on the operation.
   * - Identical authorized retry returns the exact original `{ requestId, replyId, answeredAt }`
   *   even across restart; conflicting payload or cross-principal reuse fails closed (`409`/`403`).
   */
  answerClarificationRequest(
    workspaceDir: string,
    projectId: string,
    input: {
      requestId: string;
      threadId: string;
      revisionDigest: string;
      resolveLiveRevisionDigest: (inputs: ReturnType<DesktopProjectStore['getWorkspaceProcessFlowInputs']>) => string | null;
      answer: string;
      clientRequestId: string;
      actorId: string;
      nowMs?: number;
    },
  ): { requestId: string; replyId: string; threadId: string; answeredAt: string; replayed: boolean } {
    return this.withLock(() => {
      this.reloadIfBacked();
      const wsDir = normalizeWorkspaceScope(workspaceDir);
      const lobbyId = canonicalWorkspaceLobbyId(wsDir);
      const project = this.projects.get(projectId);
      if (!project || project.lobby_id !== lobbyId) {
        throw new DesktopProjectError('PROJECT_NOT_FOUND', `Project "${projectId}" not found.`, 404);
      }
      if (project.status === 'archived') {
        throw new DesktopProjectError('PROJECT_ARCHIVED', `Project "${projectId}" is archived.`, 409);
      }

      const actorId = String(input.actorId ?? '').trim();
      const isOwner = actorId === project.owner_id;
      const member = project.members.find((m) => m.principalId === actorId) ?? null;
      if (!isOwner) {
        if (!member || member.status !== 'active') {
          throw new DesktopProjectError('PROJECT_ACCESS_DENIED', 'Active project membership required.', 403);
        }
        if (member.role === 'viewer') {
          throw new DesktopProjectError('PROJECT_WRITE_FORBIDDEN', 'Viewers cannot answer clarification requests.', 403);
        }
      }

      const reqItem = this.requests.get(input.requestId);
      if (!reqItem || reqItem.project_id !== projectId || reqItem.lobby_id !== lobbyId) {
        throw new DesktopProjectError('SCOPE_TUPLE_MISMATCH', `Request "${input.requestId}" not found in project.`, 404);
      }

      const threadId = String(input.threadId ?? '').trim();
      const revisionDigest = String(input.revisionDigest ?? '').trim();
      const clientRequestId = String(input.clientRequestId ?? '').trim();
      const answer = String(input.answer ?? '').trim();

      if (!threadId || threadId.length > 160) {
        throw new DesktopProjectError('INVALID_REQUEST', 'threadId is required.', 400);
      }
      if (!revisionDigest || revisionDigest.length > 128) {
        throw new DesktopProjectError('INVALID_REQUEST', 'revisionDigest is required.', 400);
      }
      if (!clientRequestId || clientRequestId.length > 128 || /[\r\n\0]/.test(clientRequestId)) {
        throw new DesktopProjectError('INVALID_REQUEST', 'clientRequestId must be a non-empty bounded identifier.', 400);
      }
      if (!answer || answer.length > 4000) {
        throw new DesktopProjectError('INVALID_ANSWER', 'Answer must be non-empty and at most 4000 characters.', 400);
      }
      assertNoSecretMaterial({ answer }, 'clarification_answer');

      const boundThreadId = reqItem.child_thread_id || reqItem.root_thread_id;
      if (threadId !== boundThreadId) {
        throw new DesktopProjectError(
          'SCOPE_TUPLE_MISMATCH',
          `threadId "${threadId}" does not match request thread "${boundThreadId}".`,
          409,
        );
      }

      const answerHash = createHash('sha256').update(answer, 'utf8').digest('hex');
      const idemKey = this.clarificationReplyKey(lobbyId, projectId, reqItem.request_id, clientRequestId);
      const existingReply = this.clarificationReplies.get(idemKey);
      if (existingReply) {
        if (existingReply.actorId !== actorId) {
          throw new DesktopProjectError(
            'CROSS_PRINCIPAL_IDEMPOTENCY_FORBIDDEN',
            'Cannot reuse another principal clientRequestId.',
            403,
          );
        }
        if (
          existingReply.threadId === threadId &&
          existingReply.revisionDigest === revisionDigest &&
          existingReply.answerHash === answerHash
        ) {
          return {
            requestId: existingReply.requestId,
            replyId: existingReply.replyId,
            threadId: existingReply.threadId,
            answeredAt: existingReply.answeredAt,
            replayed: true,
          };
        }
        throw new DesktopProjectError(
          'IDEMPOTENCY_CONFLICT',
          'clientRequestId was already used with a different clarification payload.',
          409,
        );
      }

      if (isHumanOnlyProjectCategory(reqItem.category) || !isClarificationCategory(reqItem.category)) {
        throw new DesktopProjectError(
          'CLARIFICATION_REQUIRED',
          `Category "${reqItem.category}" is not a clarification question; permission requests require explicit human triage.`,
          400,
        );
      }
      if (reqItem.status !== 'pending') {
        throw new DesktopProjectError(
          'REQUEST_ALREADY_DECIDED',
          `Clarification request "${reqItem.request_id}" is already ${reqItem.status}.`,
          409,
        );
      }
      if (input.resolveLiveRevisionDigest(this.processFlowInputsLocked(wsDir)) !== revisionDigest) {
        throw new DesktopProjectError(
          'REVISION_MISMATCH',
          'Node revision digest changed; refresh before answering.',
          409,
        );
      }

      const answeredAt = new Date(input.nowMs ?? Date.now()).toISOString();
      const replyId = `reply_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const replyRec: ProjectClarificationReplyRecord = {
        replyId,
        scopeId: lobbyId,
        projectId,
        requestId: reqItem.request_id,
        threadId: boundThreadId,
        operationId: reqItem.operation_id ?? null,
        revisionDigest,
        actorId,
        answer,
        answerHash,
        clientRequestId,
        answeredAt,
      };
      const updatedReq: DesktopProjectRequestRecord = {
        ...reqItem,
        status: 'answered',
        reply_id: replyId,
        answered_by: actorId,
        answered_at: answeredAt,
        decision_notes: answer,
        updated_at: answeredAt,
      };
      this.clarificationReplies.set(idemKey, replyRec);
      this.requests.set(reqItem.request_id, updatedReq);
      // Bounded retention (max 5000 replies).
      if (this.clarificationReplies.size > 5000) {
        const oldest = [...this.clarificationReplies.entries()].sort((a, b) =>
          a[1].answeredAt.localeCompare(b[1].answeredAt),
        );
        for (const [k] of oldest.slice(0, oldest.length - 5000)) {
          this.clarificationReplies.delete(k);
        }
      }
      this.persistNoLock();
      return {
        requestId: reqItem.request_id,
        replyId,
        threadId: boundThreadId,
        answeredAt,
        replayed: false,
      };
    });
  }

  listClarificationReplies(workspaceDir: string, projectId?: string): ProjectClarificationReplyRecord[] {
    return this.withLock(() => {
      this.reloadIfBacked();
      const lobbyId = canonicalWorkspaceLobbyId(workspaceDir);
      return [...this.clarificationReplies.values()]
        .filter((r) => r.scopeId === lobbyId && (!projectId || r.projectId === projectId))
        .map((r) => structuredClone(r));
    });
  }

  /**
   * Phase 56 / Sprint 56.0.1 — Returns workspace-scoped Process Flow projection inputs with
   * fencing `lease_token` strictly stripped before leaving the store boundary.
   */
  getWorkspaceProcessFlowInputs(workspaceDir: string) {
    return this.withLock(() => {
      this.reloadIfBacked();
      return this.processFlowInputsLocked(workspaceDir);
    });
  }

  private processFlowInputsLocked(workspaceDir: string): {
    lobbyId: string;
    projects: ProjectRecord[];
    outbox: Array<Omit<ProjectOutboxRecord, 'lease_token' | 'runtime_started_by'>>;
    requests: DesktopProjectRequestRecord[];
    confirmedSpendUsd: number;
    reservedSpendUsd: number;
    latestSpendObservedAt: string | null;
  } {
    const lobbyId = canonicalWorkspaceLobbyId(workspaceDir);
    const projects = [...this.projects.values()]
      .filter((p) => p.lobby_id === lobbyId && p.status !== 'archived')
      .map((p) => structuredClone(p));
    const projectIds = new Set(projects.map((p) => p.project_id));
    const workspaceOutbox = [...this.outbox.values()].filter(
      (o) => o.lobby_id === lobbyId && projectIds.has(o.project_id),
    );
    const requests = [...this.requests.values()]
      .filter((r) => r.lobby_id === lobbyId && projectIds.has(r.project_id))
      .map((r) => structuredClone(r));

    let confirmedSpendUsd = 0;
    let reservedSpendUsd = 0;
    let latestSpendMs: number | null = null;
    for (const op of workspaceOutbox) {
      const obs = Date.parse(op.updated_at || op.created_at);
      if (Number.isFinite(obs) && (latestSpendMs === null || obs > latestSpendMs)) {
        latestSpendMs = obs;
      }
      const cost = Number(op.estimated_cost_usd ?? 0);
      if (op.status === 'completed') {
        confirmedSpendUsd += op.billing_mode === 'free_local' ? 0 : cost;
      } else if (op.status === 'active' || op.status === 'queued' || op.status === 'blocked') {
        reservedSpendUsd += op.billing_mode === 'free_local' ? 0 : cost;
      }
    }

    return {
      lobbyId,
      projects,
      outbox: workspaceOutbox.map((o) => structuredClone(redactOutboxForBoard(o))),
      requests,
      confirmedSpendUsd: Math.round(confirmedSpendUsd * 10000) / 10000,
      reservedSpendUsd: Math.round(reservedSpendUsd * 10000) / 10000,
      latestSpendObservedAt: latestSpendMs !== null ? new Date(latestSpendMs).toISOString() : null,
    };
  }

  /**
   * Phase 48 / Sprint 48.0.4 — Returns canonical workspace decision inputs (pending approvals,
   * active worktree/draft runs, reconciliation-flagged items, and spend totals) shared identically
   * across Desktop Home, Project View, Tauri System Tray, and `agent-os status`.
   */
  getWorkspaceDecisionInputs(workspaceDir: string): {
    projects: ProjectRecord[];
    pendingRequests: DesktopProjectRequestRecord[];
    activeOutbox: ProjectOutboxRecord[];
    reconciliationOutbox: ProjectOutboxRecord[];
    confirmedSpendUsd: number;
    reservedSpendUsd: number;
    latestSpendObservedAt: string | null;
  } {
    return this.withLock(() => {
      this.reloadIfBacked();
      const lobbyId = canonicalWorkspaceLobbyId(workspaceDir);
      const projects = [...this.projects.values()]
        .filter((p) => p.lobby_id === lobbyId && p.status !== 'archived')
        .map((p) => structuredClone(p));
      const projectIds = new Set(projects.map((p) => p.project_id));

      const pendingRequests = [...this.requests.values()]
        .filter((r) => r.lobby_id === lobbyId && projectIds.has(r.project_id) && r.status === 'pending')
        .map((r) => structuredClone(r));

      const workspaceOutbox = [...this.outbox.values()].filter(
        (o) => o.lobby_id === lobbyId && projectIds.has(o.project_id),
      );
      const activeOutbox = workspaceOutbox
        .filter((o) => o.status === 'active' || o.status === 'blocked')
        .map((o) => structuredClone(o));
      const reconciliationOutbox = workspaceOutbox
        .filter((o) => o.reconciliation_required === true)
        .map((o) => structuredClone(o));

      let confirmedSpendUsd = 0;
      let reservedSpendUsd = 0;
      let latestSpendMs: number | null = null;
      for (const op of workspaceOutbox) {
        const obs = Date.parse(op.updated_at || op.created_at);
        if (Number.isFinite(obs) && (latestSpendMs === null || obs > latestSpendMs)) {
          latestSpendMs = obs;
        }
        const cost = Number(op.estimated_cost_usd ?? 0);
        if (op.status === 'completed') {
          confirmedSpendUsd += op.billing_mode === 'free_local' ? 0 : cost;
        } else if (op.status === 'active' || op.status === 'queued' || op.status === 'blocked') {
          reservedSpendUsd += op.billing_mode === 'free_local' ? 0 : cost;
        }
      }
      return {
        projects,
        pendingRequests,
        activeOutbox,
        reconciliationOutbox,
        confirmedSpendUsd: Math.round(confirmedSpendUsd * 10000) / 10000,
        reservedSpendUsd: Math.round(reservedSpendUsd * 10000) / 10000,
        latestSpendObservedAt: latestSpendMs !== null ? new Date(latestSpendMs).toISOString() : null,
      };
    });
  }
}
