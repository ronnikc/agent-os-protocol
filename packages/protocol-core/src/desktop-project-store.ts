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
import type { ThreadWorkbenchManager, WorkbenchThread } from './thread-workbench.js';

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

interface DesktopProjectStoreFile {
  schemaVersion: number;
  projects: ProjectRecord[];
  idempotencyKeys: Record<string, { projectId: string; createdAt: string }>;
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

  private loadFromDiskNoLock(): void {
    if (!this.stateFile || !existsSync(this.stateFile)) return;
    const raw = readFileSync(this.stateFile, 'utf8').trim();
    if (!raw) return;
    const parsed = JSON.parse(raw) as Partial<DesktopProjectStoreFile>;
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
      projects: [...this.projects.values()],
      idempotencyKeys: Object.fromEntries(this.idempotencyKeys.entries()),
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
}
