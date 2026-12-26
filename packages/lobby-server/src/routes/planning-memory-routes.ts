// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 43 / Sprints 43.0.3 & 43.0.4:
 *  - Authoritative HostedState.planning CRUD + opt-in non-main branch sync (409 on main / SHA conflict)
 *  - One active implementation claim per work unit (409) & separate review authorization (403 self-review)
 *  - Truthful Scheduled Automations next-run/timezone/status computation
 *  - Hosted Living Memory CRUD + secret guard + opt-in sanitized non-main branch sync
 *  - Knowledge Base live search/query (/kb/query) with explicit evidence-never-authorization boundary
 */

import { createHash, randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import {
  DELIVERY_TRACKS,
  DeliveryWorkflowError,
  DeliveryWorkflowStore,
  buildBrownfieldInception,
  computeWorkflowPlanApprovalTermsDigest,
  isValidDeliveryTrack,
  redactWorkflowForPublic,
  type DeliveryTrackId,
  type DeliveryWorkUnit,
  type DeliveryWorkflowRecord,
  type LobbyEventType,
  type LobbyRoom,
  type LobbySession,
  type LobbyTask,
  type UnitExecutionEvidence,
  type VerifiedCiCheckEvidence,
  type VerifiedPrEvidence,
  type VerifiedTestRunEvidence,
  type WorkflowExecutionLifecycleState,
} from '@agent-os-protocol/protocol-core';
import type { LobbyStore } from '../store.js';
import type {
  HostedMemoryEntry,
  HostedPlanningPhase,
  HostedPlanningSprint,
  HostedPlanningState,
  HostedWorkUnitClaim,
} from '../hosted/hosted-state.js';
import { hasRosterSecret } from '../hosted/roster-drafts.js';
import { canActorAccessRoom } from './room-access.js';
import {
  canActorAccessRoomWithProjectScope,
  evaluateProjectVisibilityForActor,
  type ProjectScopeActor,
} from './project-scope.js';

const EXTRA_SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i,
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /\bxai-[A-Za-z0-9_-]{16,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bBearer\s+[A-Za-z0-9._-]{20,}\b/i,
  /\b(?:api[_-]?key|secret[_-]?key|access[_-]?token|password)\s*[:=]\s*['"]?[A-Za-z0-9._/+=-]{12,}/i,
];

export function containsSensitiveSecret(text: string): boolean {
  if (!text) return false;
  if (hasRosterSecret(text)) return true;
  return EXTRA_SECRET_PATTERNS.some((re) => re.test(text));
}

const PROTECTED_BRANCH_RE = /^(?:refs\/heads\/)?(?:main|master)$/i;

export function isProtectedBranchName(branch: string): boolean {
  return PROTECTED_BRANCH_RE.test(String(branch || '').trim());
}

export function computeScheduledTaskStatus(task: {
  name: string;
  config?: { enabled?: boolean; description?: string; time_utc?: string };
  running?: boolean;
  state?: { last_run_at?: string; last_status?: string; last_receipt_id?: string };
}): {
  status: 'running' | 'scheduled' | 'paused' | 'failed' | 'missed' | 'disabled' | 'unknown';
  next_run_utc: string | null;
  timezone: 'UTC';
  last_run_at: string | null;
  last_receipt_id: string | null;
} {
  const enabled = Boolean(task.config?.enabled);
  const running = Boolean(task.running);
  const lastAt = task.state?.last_run_at ?? null;
  const lastStatus = String(task.state?.last_status ?? '').toLowerCase();
  const lastReceipt = task.state?.last_receipt_id ?? null;

  let nextRunUtc: string | null = null;
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(task.config?.time_utc ?? '').trim());
  if (enabled && lastStatus !== 'paused' && match) {
    const hh = Number(match[1]);
    const mm = Number(match[2]);
    const now = new Date();
    const candidate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hh, mm, 0, 0));
    if (candidate.getTime() <= now.getTime()) {
      candidate.setUTCDate(candidate.getUTCDate() + 1);
    }
    nextRunUtc = candidate.toISOString();
  }

  let status: 'running' | 'scheduled' | 'paused' | 'failed' | 'missed' | 'disabled' | 'unknown' = 'disabled';
  if (running) status = 'running';
  else if (!enabled) status = 'disabled';
  else if (lastStatus === 'failed') status = 'failed';
  else if (lastStatus === 'missed') status = 'missed';
  else if (lastStatus === 'paused') status = 'paused';
  else status = nextRunUtc ? 'scheduled' : 'unknown';

  return {
    status,
    next_run_utc: nextRunUtc,
    timezone: 'UTC',
    last_run_at: lastAt,
    last_receipt_id: lastReceipt,
  };
}

export interface PlanningMemoryRouteDeps {
  path: string;
  url: URL;
  req: IncomingMessage;
  store: LobbyStore;
  scopedLobby: LobbySession | undefined;
  isVerifiedPlatformAdminReq: boolean;
  verifiedAdminIdentity: string | null;
  sessionIdentity: (lobbyId: string) => string | null;
  isLobbyManager: (store: LobbyStore, lobbyId: string, identity: string) => Promise<boolean>;
  readBody: (req: IncomingMessage, maxBytes?: number) => Promise<Record<string, any>>;
  json: (data: unknown, status?: number) => void;
  recordEvent: (lobbyId: string, type: LobbyEventType, actorId: string, detail?: Record<string, unknown>) => Promise<void>;
  privateMarketplaceTasks: (lobbyId: string, identity: string | null, manager: boolean) => Set<string>;
  readRepoFile?: (lobbyId: string, filePath: string, branch?: string) => Promise<{ content: string; sha: string; branch: string; repo: string } | null>;
  writeRepoBranchFile?: (lobbyId: string, opts: { branch: string; baseBranch: string; expectedRepo: string; expectedFileSha: string | null; filePath: string; content: string; commitMessage: string }) => Promise<{ branch: string; commitSha?: string; url?: string }>;
  /** Authoritative trusted signer public keys for workflow plan approvals (resolved strictly from server/workspace policy). */
  getTrustedSignerKeys?: (lobbyId: string) => Promise<string[]> | string[];
  /** Repository tree + scripts inspection for real brownfield Inception. */
  listRepoContext?: (lobbyId: string) => Promise<{ repoName?: string; branch?: string; paths: string[]; packageScripts?: Record<string, string> } | null>;
  /** Required Hosted runtime dispatcher starting real agent execution during Construction fan-out. */
  dispatchWorkflowUnit?: (
    lobbyId: string,
    ctx: { workflow: DeliveryWorkflowRecord; unit: DeliveryWorkUnit; idempotencyKey: string; linkedThreadId: string; linkedSprintCardId: string; actorIdentity: string },
  ) => Promise<{
    linkedRunId: string;
    executionState?: WorkflowExecutionLifecycleState;
    executorId?: string;
    executorWorkspacePath?: string;
    worktreeBranch?: string;
  }>;
  /** Authoritative server-side Operations Gate verifier (real test runs, GitHub PR & CI check runs on exact commit SHA). */
  verifyOperationsEvidence?: (
    lobbyId: string,
    ctx: { workflow: DeliveryWorkflowRecord; targetCommitSha: string; prNumber?: number; prUrl?: string },
  ) => Promise<{
    testRuns: VerifiedTestRunEvidence[];
    ciCheck: VerifiedCiCheckEvidence | null;
    prStatus: VerifiedPrEvidence | null;
  }>;
  /** Optional clock seam for deterministic testing. */
  nowMs?: () => number;
}

async function resolveRole(deps: PlanningMemoryRouteDeps, lobby: LobbySession) {
  if (deps.isVerifiedPlatformAdminReq) {
    return { role: 'admin' as const, memberRole: 'admin', identity: deps.verifiedAdminIdentity ?? deps.sessionIdentity(lobby.lobby_id) ?? 'platform-admin', isManager: true, isMember: true };
  }
  const identity = deps.sessionIdentity(lobby.lobby_id);
  if (!identity) return { role: 'visitor' as const, memberRole: null, identity: null, isManager: false, isMember: false };
  const member = await deps.store.getMember(lobby.lobby_id, identity);
  const status = String(member?.status ?? '');
  if (status === 'revoked') return { role: 'revoked' as const, memberRole: member?.role ?? null, identity, isManager: false, isMember: false };
  if (status === 'invited' || status === 'pending') return { role: 'invited' as const, memberRole: member?.role ?? null, identity, isManager: false, isMember: false };
  const nowMs = deps.nowMs?.() ?? Date.now();
  const isExpired = Boolean(member?.expires_at && Date.parse(member.expires_at) <= nowMs);
  if (isExpired) return { role: 'expired' as const, memberRole: member?.role ?? null, identity, isManager: false, isMember: false };
  const mgr = await deps.isLobbyManager(deps.store, lobby.lobby_id, identity);
  const role = String(member?.role ?? '');
  if (mgr || (status === 'active' && role === 'owner')) {
    return { role: 'owner' as const, memberRole: role || 'owner', identity, isManager: true, isMember: true };
  }
  if (status === 'active' && !['viewer', 'guest', 'observer'].includes(role)) {
    return { role: 'member' as const, memberRole: role || 'member', identity, isManager: false, isMember: true, isApprover: role === 'approver' };
  }
  return { role: 'guest' as const, memberRole: role || null, identity, isManager: false, isMember: false };
}

function defaultPlanningState(): HostedPlanningState {
  return { phases: [], git_source_sha: null, revision: 0, updated_at: new Date().toISOString() };
}

function validSprintList(raw: unknown) {
  return raw === undefined || (Array.isArray(raw) && raw.length <= 64 &&
    raw.every(item => item && typeof item === 'object' && !Array.isArray(item)));
}

function sanitizeSprints(raw: unknown): HostedPlanningSprint[] {
  if (!Array.isArray(raw)) return [];
  const normalizeStatus = (v: unknown): HostedPlanningSprint['status'] => {
    const s = String(v || '').toLowerCase().trim();
    if (s === 'complete' || s === 'completed' || s === 'done') return 'complete';
    if (s === 'in_progress' || s === 'active') return 'in_progress';
    if (s === 'needs_review' || s === 'review' || s === 'blocked') return 'needs_review';
    return 'planned';
  };
  return raw
    .filter((s) => s && typeof s === 'object')
    .slice(0, 64)
    .map((s: any, idx) => ({
      id: typeof s.id === 'string' && s.id.trim() ? s.id.trim().slice(0, 64) : `sprint-${idx + 1}`,
      name: typeof s.name === 'string' && s.name.trim() ? s.name.trim().slice(0, 140) : `Sprint ${idx + 1}`,
      status: normalizeStatus(s.status),
      linked_thread_id: typeof s.linked_thread_id === 'string' && s.linked_thread_id.trim() ? s.linked_thread_id.trim() : null,
      target_date: typeof s.target_date === 'string' && s.target_date.trim() ? s.target_date.trim().slice(0, 32) : null,
      completion_evidence: typeof s.completion_evidence === 'string' && s.completion_evidence.trim() ? s.completion_evidence.trim().slice(0, 400) : null,
    }));
}

function completionEvidence(value: unknown): string | null {
  return typeof value === 'string' ? value.trim().slice(0, 400) || null : null;
}

function hasRequiredEvidence(status: string, evidence: string | null, sprints: HostedPlanningSprint[]) {
  if (sprints.some(s => s.status === 'complete' && !s.completion_evidence)) return false;
  return status !== 'complete' || !!evidence ||
    (sprints.length > 0 && sprints.every(s => s.status === 'complete' && !!s.completion_evidence));
}

export async function handlePlanningAndMemoryRoutes(deps: PlanningMemoryRouteDeps): Promise<boolean> {
  const { path, url, req, store, scopedLobby, json, readBody, recordEvent } = deps;

  // ── 1. Gantt / Phases Authoritative CRUD & Non-Main Branch Sync ──
  const ganttMatch = path.match(/^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/gantt\/phases(?:\/([^/]+))?$/);
  if (ganttMatch) {
    const lobbyId = ganttMatch[1];
    const phaseIdOrAction = ganttMatch[2] ? decodeURIComponent(ganttMatch[2]) : undefined;
    const lobby = scopedLobby?.lobby_id === lobbyId ? scopedLobby : await store.getLobby(lobbyId);
    if (!lobby) {
      json({ error: 'lobby not found' }, 404);
      return true;
    }
    const actor = await resolveRole(deps, lobby);
    if (lobby.visibility === 'private' && !actor.isMember) {
      json({ error: actor.role === 'visitor' ? 'authentication required' : 'private lobby membership required' }, actor.role === 'visitor' ? 401 : 403);
      return true;
    }

    // GET /gantt/phases (Public lobby: redacted read allowed; Private lobby: active member+)
    if (!phaseIdOrAction && req.method === 'GET') {
      const hs = store.readHostedState(lobbyId);
      const planning = hs.planning ?? defaultPlanningState();
      const phases: Array<Record<string, unknown>> = [];

      for (const p of planning.phases) {
        const total = p.sprints.length;
        const done = p.sprints.filter((s) => ['complete', 'completed', 'done'].includes(String(s.status || '').toLowerCase())).length;
        phases.push({
          id: p.id,
          name: p.name,
          description: p.description,
          status: p.status,
          start_date: p.start_date ?? null,
          target_date: p.target_date ?? null,
          linked_thread_id: p.linked_thread_id ?? null,
          ...(actor.isMember ? { completion_evidence: p.completion_evidence ?? null } : {}),
          sprintCount: total,
          completedSprints: done,
          source: 'hosted_state',
          tasks: p.sprints.map((s) => ({
            id: s.id,
            name: s.name,
            status: s.status,
            linked_thread_id: s.linked_thread_id ?? null,
            target_date: s.target_date ?? null,
            ...(actor.isMember ? { completion_evidence: s.completion_evidence ?? null } : {}),
          })),
        });
      }

      // Optional read-only repo planning.json snapshot (only if repo connected & not duplicated in HostedState)
      let repoLabel: string | null = null;
      let gitSourceSha: string | null = planning.git_source_sha ?? null;
      let planningFound = planning.phases.length > 0;
      if (deps.readRepoFile && actor.isMember) {
        try {
          const file = await deps.readRepoFile(lobbyId, 'agent-os/planning.json');
          if (file) {
            repoLabel = `${file.repo}@${file.branch}`;
            gitSourceSha = file.sha;
            const parsed = JSON.parse(file.content);
            if (Array.isArray(parsed?.phases)) {
              planningFound = true;
              const existingIds = new Set(phases.map((x) => String(x.id)));
              for (const rp of parsed.phases) {
                const pid = String(rp.id ?? `repo-phase-${phases.length + 1}`);
                if (existingIds.has(pid)) continue;
                const sp = Array.isArray(rp.sprints) ? rp.sprints : [];
                phases.push({
                  id: pid,
                  name: String(rp.name ?? pid),
                  status: rp.status ?? 'planned',
                  sprintCount: sp.length,
                  completedSprints: sp.filter((s: any) => s?.status === 'complete').length,
                  source: 'repo_snapshot',
                  git_source_sha: file.sha,
                  tasks: sp.map((s: any) => ({ id: String(s?.id ?? ''), name: String(s?.name ?? ''), status: s?.status ?? 'planned' })),
                });
              }
            }
          }
        } catch { /* repo planning.json optional */ }
      }

      // Append live coordination tasks (filtering out private marketplace, private project, AND private workflow/thread tasks!)
      const hidden = deps.privateMarketplaceTasks(lobbyId, actor.identity, actor.isManager);
      const allRooms = await store.listRooms(lobbyId);
      const roomsById = new Map(allRooms.map((r) => [r.room_id, r]));
      const allProjects = await store.listProjects(lobbyId);
      const projectsById = new Map(allProjects.map((p) => [p.project_id, p]));
      const projectActor: ProjectScopeActor = { ...actor, lobbyRole: actor.memberRole };
      const liveTasks: LobbyTask[] = [];
      for (const t of await store.listTasks(lobbyId)) {
        if (hidden.has(t.task_id)) continue;
        const tCtx = t.context as Record<string, unknown> | undefined;
        const room = t.room_id ? roomsById.get(t.room_id) : undefined;
        const effectiveProjectId = t.project_id ?? room?.project_id ?? null;
        if (effectiveProjectId) {
          if (actor.isManager) { liveTasks.push(t); continue; }
          const proj = projectsById.get(effectiveProjectId);
          if (!proj) continue;
          const vis = evaluateProjectVisibilityForActor(proj, projectActor);
          if (!vis.visible || vis.redacted) continue;
          if (room && !(await canActorAccessRoomWithProjectScope(store, lobbyId, room, projectActor))) continue;
          liveTasks.push(t);
          continue;
        }
        const isPriv = Boolean(tCtx?.private_workflow === true || (room && room.visibility !== 'public'));
        if (!isPriv || actor.isManager) { liveTasks.push(t); continue; }
        if (!actor.isMember || !actor.identity) continue;
        if (room) {
          if (canActorAccessRoom(room, actor)) liveTasks.push(t);
          continue;
        }
        if (t.assigned_to === actor.identity || t.assigned_by === actor.identity) liveTasks.push(t);
      }
      if (liveTasks.length) {
        const roster = await store.roster(lobbyId);
        const nameOf = (id: string) => roster.find((a) => a.agent_id === id)?.display_name || id;
        const done = liveTasks.filter((t) => t.status === 'completed').length;
        phases.push({
          id: 'live-tasks',
          name: 'Lobby Tasks (live)',
          sprintCount: liveTasks.length,
          completedSprints: done,
          status: done === liveTasks.length ? 'complete' : 'active',
          source: 'live_tasks',
          tasks: liveTasks.map((t) => ({ id: t.task_id, name: `${t.title} → ${nameOf(t.assigned_to)}`, status: t.status })),
        });
      }

      json({
        phases,
        revision: planning.revision,
        repo: repoLabel,
        git_source_sha: gitSourceSha,
        planning_found: planningFound,
        authoritative_store: 'HostedState.planning',
        redacted: !actor.isMember,
      });
      return true;
    }

    // POST /gantt/phases/sync-repo (Explicit Opt-In Non-Main Branch Sync)
    if (phaseIdOrAction === 'sync-repo' && req.method === 'POST') {
      if (actor.role === 'visitor') {
        json({ error: 'authentication required', code: 'AUTH_REQUIRED' }, 401);
        return true;
      }
      if (!actor.isManager) {
        json({ error: 'only workspace owners or platform admins may sync planning.json', code: 'ROLE_FORBIDDEN' }, 403);
        return true;
      }
      const body = await readBody(req);
      const targetBranch = typeof body.branch === 'string' && body.branch.trim()
        ? body.branch.trim()
        : `agent-os/planning-update-${Date.now()}`;
      if (isProtectedBranchName(targetBranch)) {
        json(
          {
            error: `Direct sync to protected branch "${targetBranch}" is forbidden. Specify a non-protected working or PR branch.`,
            code: 'PROTECTED_BRANCH_FORBIDDEN',
          },
          409,
        );
        return true;
      }
      const dryRun = body.dry_run !== false || body.confirm_commit !== true;
      const hs = store.readHostedState(lobbyId);
      const planning = hs.planning ?? defaultPlanningState();
      const serialized = JSON.stringify(
        {
          schema: 'agent-os-planning/v1',
          revision: planning.revision,
          updated_at: planning.updated_at,
          phases: planning.phases.map((p) => ({
            id: p.id,
            name: p.name,
            description: p.description ?? '',
            status: p.status,
            start_date: p.start_date ?? null,
            target_date: p.target_date ?? null,
            linked_thread_id: p.linked_thread_id ?? null,
            completion_evidence: p.completion_evidence ?? null,
            sprints: p.sprints.map((s) => ({
              linked_thread_id: s.linked_thread_id ?? null,
              id: s.id,
              name: s.name,
              status: s.status,
              target_date: s.target_date ?? null,
              completion_evidence: s.completion_evidence ?? null,
            })),
          })),
        },
        null,
        2,
      ) + '\n';

      if (containsSensitiveSecret(serialized)) {
        json({ error: 'planning export contains secret-like material and was blocked', code: 'SECRET_CONTENT_FORBIDDEN' }, 400);
        return true;
      }

      // Check external SHA conflict if expected_git_sha provided
      const expectedGitSha = typeof body.expected_git_sha === 'string' && body.expected_git_sha.trim() ? body.expected_git_sha.trim() : null;
      let currentRepoFile: { content: string; sha: string; branch: string; repo: string } | null = null;
      if (deps.readRepoFile) {
        currentRepoFile = await deps.readRepoFile(lobbyId, 'agent-os/planning.json').catch(() => null);
        if (expectedGitSha && currentRepoFile?.sha !== expectedGitSha) {
          json(
            {
              error: `agent-os/planning.json changed externally (expected ${expectedGitSha}, current ${currentRepoFile?.sha}); refusing silent overwrite.`,
              code: 'PLANNING_CONFLICT',
              current_git_sha: currentRepoFile?.sha,
            },
            409,
          );
          return true;
        }
      }

      const contentDigest = createHash('sha256').update(serialized).digest('hex');
      if (dryRun) {
        json({
          ok: true,
          dry_run: true,
          target_branch: targetBranch,
          file_path: 'agent-os/planning.json',
          content_sha256: contentDigest,
          current_git_sha: currentRepoFile?.sha ?? null,
          preview: serialized,
        });
        return true;
      }

      if (!body.expected_repo || body.branch !== targetBranch || body.expected_content_sha256 !== contentDigest || body.expected_git_sha !== (currentRepoFile?.sha ?? null)) {
        json({ error: 'Preview changed. Review the latest snapshot before syncing.', code: 'PLANNING_CONFLICT' }, 409);
        return true;
      }
      if (!deps.writeRepoBranchFile) {
        json({ error: 'no connected GitHub repository configured for branch sync', code: 'REPO_NOT_CONNECTED' }, 400);
        return true;
      }
      const written = await deps.writeRepoBranchFile(lobbyId, {
        branch: targetBranch,
        baseBranch: currentRepoFile?.branch || String(body.expected_base_branch || 'main'),
        expectedRepo: String(body.expected_repo || ''),
        expectedFileSha: currentRepoFile?.sha ?? null,
        filePath: 'agent-os/planning.json',
        content: serialized,
        commitMessage: `chore(planning): sync hosted planning revision ${planning.revision}`,
      }).catch((err: unknown) => {
        if (err instanceof Error && err.message === 'SYNC_CONFLICT') return null;
        if (err instanceof Error && err.message === 'REPO_NOT_CONNECTED') return undefined;
        throw err;
      });
      if (written === undefined) {
        json({ error: 'Select a connected GitHub repository and try again.', code: 'REPO_NOT_CONNECTED' }, 400);
        return true;
      }
      if (!written) {
        json({ error: 'Source changed or target branch already exists. Refresh the preview.', code: 'PLANNING_CONFLICT' }, 409);
        return true;
      }
      await recordEvent(lobbyId, 'planning_synced', actor.identity ?? 'owner', {
        branch: written.branch,
        revision: planning.revision,
        content_sha256: contentDigest,
      });
      json({ ok: true, dry_run: false, ...written, content_sha256: contentDigest });
      return true;
    }

    // POST /gantt/phases — Create Phase in HostedState.planning (Owner/Admin)
    if (!phaseIdOrAction && req.method === 'POST') {
      if (actor.role === 'visitor') {
        json({ error: 'authentication required', code: 'AUTH_REQUIRED' }, 401);
        return true;
      }
      if (!actor.isManager) {
        json({ error: 'only workspace owners or platform admins may create phases', code: 'ROLE_FORBIDDEN' }, 403);
        return true;
      }
      const body = await readBody(req);
      const name = typeof body.name === 'string' ? body.name.trim().slice(0, 140) : '';
      if (!name) {
        json({ error: 'phase name is required', code: 'INVALID_PHASE' }, 400);
        return true;
      }
      const rawId = typeof body.id === 'string' && body.id.trim()
        ? body.id.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 64)
        : `phase-${randomUUID().slice(0, 8)}`;
      const now = new Date().toISOString();
      const status = body.status === 'active' || body.status === 'complete' ? body.status : 'planned';
      if (rawId === 'sync-repo') {
        json({ error: 'Use a different phase ID.', code: 'INVALID_PHASE' }, 400);
        return true;
      }
      if (!validSprintList(body.sprints)) {
        json({ error: 'Expected up to 64 sprint records.', code: 'INVALID_SPRINTS' }, 400);
        return true;
      }
      const sprints = sanitizeSprints(body.sprints);
      const evidence = completionEvidence(body.completion_evidence);
      if (!hasRequiredEvidence(status, evidence, sprints)) {
        json({ error: 'Provide evidence for each completed sprint and for the phase unless all sprints are complete.', code: 'COMPLETION_EVIDENCE_REQUIRED' }, 400);
        return true;
      }

      const created = store.mutateHostedState(lobbyId, (state) => {
        const cur = state.planning ?? defaultPlanningState();
        if (body.expected_revision !== undefined && Number(body.expected_revision) !== cur.revision) {
          return { conflict: true as const, current_revision: cur.revision };
        }
        if (cur.phases.some((p) => p.id === rawId)) return { conflict: true as const };
        const phase: HostedPlanningPhase = {
          id: rawId,
          name,
          description: typeof body.description === 'string' ? body.description.trim().slice(0, 400) : undefined,
          status,
          start_date: typeof body.start_date === 'string' && body.start_date.trim() ? body.start_date.trim().slice(0, 32) : null,
          target_date: typeof body.target_date === 'string' && body.target_date.trim() ? body.target_date.trim().slice(0, 32) : null,
          linked_thread_id: typeof body.linked_thread_id === 'string' && body.linked_thread_id.trim() ? body.linked_thread_id.trim() : null,
          sprints,
          completion_evidence: evidence,
          created_at: now,
          updated_at: now,
          updated_by: actor.identity ?? 'owner',
        };
        cur.phases.push(phase);
        cur.revision += 1;
        cur.updated_at = now;
        state.planning = cur;
        return { conflict: false as const, phase, revision: cur.revision };
      });

      if (created.conflict && 'current_revision' in created) {
        json({ error: 'Planning changed. Refresh before saving.', code: 'PLANNING_CONFLICT', current_revision: created.current_revision }, 409);
        return true;
      }
      if (created.conflict) {
        json({ error: `phase "${rawId}" already exists`, code: 'PHASE_EXISTS' }, 409);
        return true;
      }
      await recordEvent(lobbyId, 'planning_updated', actor.identity ?? 'owner', { phase_id: rawId, action: 'created', revision: created.revision });
      json({ phase: created.phase, revision: created.revision }, 201);
      return true;
    }

    // PATCH /gantt/phases/:phaseId — Update Phase/Sprints with CAS & Completion Evidence Guard
    if (phaseIdOrAction && req.method === 'PATCH') {
      if (actor.role === 'visitor') {
        json({ error: 'authentication required', code: 'AUTH_REQUIRED' }, 401);
        return true;
      }
      if (!actor.isManager) {
        json({ error: 'only workspace owners or platform admins may update phases', code: 'ROLE_FORBIDDEN' }, 403);
        return true;
      }
      const body = await readBody(req);
      if (!validSprintList(body.sprints)) {
        json({ error: 'Expected up to 64 sprint records.', code: 'INVALID_SPRINTS' }, 400);
        return true;
      }
      const now = new Date().toISOString();

      const result = store.mutateHostedState(lobbyId, (state) => {
        const cur = state.planning ?? defaultPlanningState();
        if (body.expected_revision !== undefined && Number(body.expected_revision) !== cur.revision) {
          return { status: 409 as const, code: 'PLANNING_CONFLICT', current_revision: cur.revision };
        }
        const idx = cur.phases.findIndex((p) => p.id === phaseIdOrAction);
        if (idx < 0) return { status: 404 as const, code: 'PHASE_NOT_FOUND' };
        const existing = cur.phases[idx];
        const nextStatus = body.status === 'planned' || body.status === 'active' || body.status === 'complete' ? body.status : existing.status;
        const nextSprints = body.sprints !== undefined ? sanitizeSprints(body.sprints) : existing.sprints;
        const evidence = body.completion_evidence === undefined && nextStatus === existing.status
          ? existing.completion_evidence ?? null : completionEvidence(body.completion_evidence);
        if (!hasRequiredEvidence(nextStatus, evidence, nextSprints)) {
          return { status: 400 as const, code: 'COMPLETION_EVIDENCE_REQUIRED' };
        }
        const updated: HostedPlanningPhase = {
          ...existing,
          name: typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 140) : existing.name,
          description: body.description !== undefined ? String(body.description || '').trim().slice(0, 400) : existing.description,
          status: nextStatus,
          start_date: body.start_date !== undefined ? (body.start_date ? String(body.start_date).slice(0, 32) : null) : existing.start_date,
          target_date: body.target_date !== undefined ? (body.target_date ? String(body.target_date).slice(0, 32) : null) : existing.target_date,
          linked_thread_id: body.linked_thread_id !== undefined ? (body.linked_thread_id ? String(body.linked_thread_id) : null) : existing.linked_thread_id,
          completion_evidence: evidence,
          sprints: nextSprints,
          updated_at: now,
          updated_by: actor.identity ?? 'owner',
        };
        cur.phases[idx] = updated;
        cur.revision += 1;
        cur.updated_at = now;
        state.planning = cur;
        return { status: 200 as const, phase: updated, revision: cur.revision };
      });

      if (result.status !== 200) {
        const msg = result.code === 'PLANNING_CONFLICT'
          ? 'Planning state changed concurrently; refresh before saving.'
          : result.code === 'COMPLETION_EVIDENCE_REQUIRED'
            ? 'Provide evidence for each completed sprint and for the phase unless all sprints are complete.'
            : `phase "${phaseIdOrAction}" not found`;
        json({ error: msg, code: result.code, ...('current_revision' in result ? { current_revision: result.current_revision } : {}) }, result.status);
        return true;
      }
      await recordEvent(lobbyId, 'planning_updated', actor.identity ?? 'owner', { phase_id: phaseIdOrAction, action: 'updated', revision: result.revision });
      json({ phase: result.phase, revision: result.revision });
      return true;
    }

    json({ error: 'method not allowed' }, 405);
    return true;
  }

  // ── 2. Work Unit Exclusive Claim & Separate Review Authorization ──
  const claimReviewMatch = path.match(/^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/tasks\/([^/]+)\/(claim|review)$/);
  if (claimReviewMatch && req.method === 'POST') {
    const [, lobbyId, rawTaskId, op] = claimReviewMatch;
    const taskId = decodeURIComponent(rawTaskId);
    const lobby = scopedLobby?.lobby_id === lobbyId ? scopedLobby : await store.getLobby(lobbyId);
    if (!lobby) {
      json({ error: 'lobby not found' }, 404);
      return true;
    }
    const actor = await resolveRole(deps, lobby);
    if (actor.role === 'visitor') {
      json({ error: 'authentication required', code: 'AUTH_REQUIRED' }, 401);
      return true;
    }
    if (!actor.isMember) {
      json({ error: 'active workspace membership required', code: 'ROLE_FORBIDDEN' }, 403);
      return true;
    }
    const task = await store.getTask(lobbyId, taskId);
    if (!task) {
      json({ error: `task "${taskId}" not found`, code: 'TASK_NOT_FOUND' }, 404);
      return true;
    }
    const body = await readBody(req);
    const now = new Date().toISOString();

    if (op === 'claim') {
      const agentId = typeof body.agent_id === 'string' && body.agent_id.trim() ? body.agent_id.trim() : task.assigned_to;
      if (!agentId) {
        json({ error: 'agent_id is required to claim work unit', code: 'INVALID_CLAIM' }, 400);
        return true;
      }
      const res = store.mutateHostedState(lobbyId, (state) => {
        const claims = state.workUnitClaims ?? {};
        const cur = claims[taskId];
        if (cur && cur.status === 'active' && cur.agent_id !== agentId) {
          return { conflict: true as const, holder: cur.agent_id };
        }
        const next: HostedWorkUnitClaim = {
          task_id: taskId,
          agent_id: agentId,
          claimed_by: actor.identity ?? 'member',
          claimed_at: cur?.claimed_at ?? now,
          status: 'active',
        };
        claims[taskId] = next;
        state.workUnitClaims = claims;
        return { conflict: false as const, claim: next };
      });
      if (res.conflict) {
        json({ error: `work unit "${taskId}" is already actively claimed by "${res.holder}"`, code: 'WORK_UNIT_ALREADY_CLAIMED', holder: res.holder }, 409);
        return true;
      }
      json({ ok: true, claim: res.claim });
      return true;
    }

    // op === 'review' — Separate review authorization + explicit completion evidence
    if (!actor.isManager && !actor.isApprover) {
      json({ error: 'only owners, admins, or approvers may authorize task delivery review', code: 'ROLE_FORBIDDEN' }, 403);
      return true;
    }
    const reviewerId = typeof body.reviewer_id === 'string' && body.reviewer_id.trim() ? body.reviewer_id.trim() : (actor.identity ?? 'owner');
    const evidence = typeof body.completion_evidence === 'string' ? body.completion_evidence.trim() : '';
    const decision = body.decision === 'rejected' ? 'rejected' : 'approved';
    if (decision === 'approved' && !evidence) {
      json({ error: 'explicit completion_evidence is required to approve task delivery', code: 'COMPLETION_EVIDENCE_REQUIRED' }, 400);
      return true;
    }
    const hs = store.readHostedState(lobbyId);
    const existingClaim = hs.workUnitClaims?.[taskId];
    const implementerId = existingClaim?.agent_id ?? task.assigned_to;
    if (implementerId && reviewerId === implementerId) {
      json({ error: 'implementer cannot self-approve a review-gated deliverable', code: 'SELF_REVIEW_FORBIDDEN' }, 403);
      return true;
    }
    const updatedClaim = store.mutateHostedState(lobbyId, (state) => {
      const claims = state.workUnitClaims ?? {};
      const next: HostedWorkUnitClaim = {
        task_id: taskId,
        agent_id: implementerId || 'unassigned',
        claimed_by: existingClaim?.claimed_by ?? (actor.identity ?? 'owner'),
        claimed_at: existingClaim?.claimed_at ?? now,
        status: decision === 'approved' ? 'completed' : 'active',
        reviewer_id: reviewerId,
        reviewed_at: now,
        completion_evidence: evidence || null,
      };
      claims[taskId] = next;
      state.workUnitClaims = claims;
      return next;
    });
    if (decision === 'approved') {
      await store.upsertTask({ ...task, status: 'completed', result: evidence, completed_at: now });
    }
    json({ ok: true, decision, claim: updatedClaim });
    return true;
  }

  // ── 3. Hosted Living Memory CRUD & Opt-In Sanitized Repo Sync (Sprint 43.0.4) ──
  const memoryMatch = path.match(/^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/memory(?:\/([^/]+))?$/);
  if (memoryMatch) {
    const lobbyId = memoryMatch[1];
    const memIdOrAction = memoryMatch[2] ? decodeURIComponent(memoryMatch[2]) : undefined;
    const lobby = scopedLobby?.lobby_id === lobbyId ? scopedLobby : await store.getLobby(lobbyId);
    if (!lobby) {
      json({ error: 'lobby not found' }, 404);
      return true;
    }
    const actor = await resolveRole(deps, lobby);
    if (actor.role === 'visitor') {
      json({ error: 'authentication required', code: 'AUTH_REQUIRED' }, 401);
      return true;
    }
    if (!actor.isManager) {
      json({ error: 'workspace memory is restricted to workspace owners and platform admins', code: 'ROLE_FORBIDDEN' }, 403);
      return true;
    }

    // GET /memory
    if (!memIdOrAction && req.method === 'GET') {
      const q = (url.searchParams.get('q') || '').trim().toLowerCase();
      const scope = (url.searchParams.get('scope') || '').trim();
      const pinnedOnly = url.searchParams.get('pinned') === '1';
      const rawLimit = url.searchParams.get('limit');
      const limit = rawLimit && /^\d+$/.test(rawLimit) ? Math.min(100, Math.max(1, Number.parseInt(rawLimit, 10))) : 50;

      const hs = store.readHostedState(lobbyId);
      let entries = Array.isArray(hs.memories) ? [...hs.memories] : [];
      if (scope) entries = entries.filter((e) => e.scope === scope);
      if (pinnedOnly) entries = entries.filter((e) => e.pinned);
      if (q) {
        entries = entries.filter((e) =>
          `${e.title} ${e.content} ${e.tags.join(' ')} ${e.scope}`.toLowerCase().includes(q),
        );
      }
      entries.sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return b.updated_at.localeCompare(a.updated_at);
      });

      let repoLessonsPreview: string | null = null;
      if (deps.readRepoFile) {
        const lessonsFile = await deps.readRepoFile(lobbyId, 'agent-os/shared-memory/LESSONS.md').catch(() => null);
        if (lessonsFile) repoLessonsPreview = lessonsFile.content.slice(0, 8000);
      }

      json({
        memories: entries.slice(0, limit),
        total: entries.length,
        truncated: entries.length > limit,
        repo_lessons_preview: repoLessonsPreview,
        authorization_grant: false,
        retention_disclosure:
          'Active entries reside in HostedState.memories. Forgetting removes an entry from HostedState immediately; previously committed Git branches follow standard Git history management. Memory is informational context only and never grants permissions.',
      });
      return true;
    }

    // POST /memory/sync-repo — Opt-in sanitized previewed sync to non-protected branch
    if (memIdOrAction === 'sync-repo' && req.method === 'POST') {
      const body = await readBody(req);
      const targetBranch = typeof body.branch === 'string' && body.branch.trim()
        ? body.branch.trim()
        : `agent-os/memory-sync-${Date.now()}`;
      if (isProtectedBranchName(targetBranch)) {
        json({ error: `Direct sync to protected branch "${targetBranch}" is forbidden.`, code: 'PROTECTED_BRANCH_FORBIDDEN' }, 409);
        return true;
      }
      const hs = store.readHostedState(lobbyId);
      const allMemories = Array.isArray(hs.memories) ? hs.memories : [];
      const selectedIds = Array.isArray(body.memory_ids) ? new Set(body.memory_ids.map(String)) : null;
      const selected = selectedIds ? allMemories.filter((m) => selectedIds.has(m.id)) : allMemories.filter((m) => m.pinned);
      if (selected.length === 0) {
        json({ error: 'select at least one memory entry (or pin entries) before syncing', code: 'NO_MEMORIES_SELECTED' }, 400);
        return true;
      }
      for (const entry of selected) {
        if (containsSensitiveSecret(`${entry.title}\n${entry.content}`)) {
          json({ error: `memory "${entry.id}" contains secret-like material and cannot be synced`, code: 'SECRET_CONTENT_FORBIDDEN' }, 400);
          return true;
        }
      }

      const markdown = [
        '<!-- Sanitized opt-in export from Hosted Living Memory (informational context only; grants zero authorization) -->',
        '# Workspace Distilled Lessons',
        '',
        ...selected.map(
          (m) => `## ${m.title}\n- **Scope:** \`${m.scope}\` · **Tags:** ${m.tags.length ? m.tags.join(', ') : 'none'} · **Rev:** ${m.revision}\n\n${m.content}\n`,
        ),
      ].join('\n');

      if (containsSensitiveSecret(markdown)) {
        json({ error: 'Memory export contains secret-like material and was blocked.', code: 'SECRET_CONTENT_FORBIDDEN' }, 400);
        return true;
      }
      const expectedGitSha = typeof body.expected_git_sha === 'string' && body.expected_git_sha.trim() ? body.expected_git_sha.trim() : null;
      let existingFile: { content: string; sha: string; branch: string; repo: string } | null = null;
      if (deps.readRepoFile) {
        existingFile = await deps.readRepoFile(lobbyId, 'agent-os/shared-memory/LESSONS.md').catch(() => null);
        if (expectedGitSha && existingFile?.sha !== expectedGitSha) {
          json({ error: 'LESSONS.md changed externally; refresh preview before syncing', code: 'MEMORY_CONFLICT', current_git_sha: existingFile?.sha }, 409);
          return true;
        }
      }

      const dryRun = body.dry_run !== false || body.confirm_commit !== true;
      const contentDigest = createHash('sha256').update(markdown).digest('hex');
      if (dryRun) {
        json({
          ok: true,
          dry_run: true,
          target_branch: targetBranch,
          file_path: 'agent-os/shared-memory/LESSONS.md',
          count: selected.length,
          content_sha256: contentDigest,
          current_git_sha: existingFile?.sha ?? null,
          preview: markdown,
        });
        return true;
      }
      if (!body.expected_repo || body.branch !== targetBranch || body.expected_content_sha256 !== contentDigest || body.expected_git_sha !== (existingFile?.sha ?? null)) {
        json({ error: 'Preview changed. Review the latest snapshot before syncing.', code: 'MEMORY_CONFLICT' }, 409);
        return true;
      }
      if (!deps.writeRepoBranchFile) {
        json({ error: 'no connected GitHub repository configured for memory sync', code: 'REPO_NOT_CONNECTED' }, 400);
        return true;
      }
      const written = await deps.writeRepoBranchFile(lobbyId, {
        branch: targetBranch,
        baseBranch: existingFile?.branch || String(body.expected_base_branch || 'main'),
        expectedRepo: String(body.expected_repo || ''),
        expectedFileSha: existingFile?.sha ?? null,
        filePath: 'agent-os/shared-memory/LESSONS.md',
        content: markdown,
        commitMessage: `chore(memory): opt-in sanitized sync of ${selected.length} workspace lesson(s)`,
      }).catch((err: unknown) => {
        if (err instanceof Error && err.message === 'SYNC_CONFLICT') return null;
        if (err instanceof Error && err.message === 'REPO_NOT_CONNECTED') return undefined;
        throw err;
      });
      if (written === undefined) {
        json({ error: 'Select a connected GitHub repository and try again.', code: 'REPO_NOT_CONNECTED' }, 400);
        return true;
      }
      if (!written) {
        json({ error: 'Source changed or target branch already exists. Refresh the preview.', code: 'MEMORY_CONFLICT' }, 409);
        return true;
      }
      await recordEvent(lobbyId, 'self_learning_memory', actor.identity ?? 'owner', {
        action: 'opt_in_repo_sync',
        branch: written.branch,
        count: selected.length,
        content_sha256: contentDigest,
      });
      json({ ok: true, dry_run: false, count: selected.length, ...written, content_sha256: contentDigest });
      return true;
    }

    // POST /memory — Create Memory Note (Secret Guard Enforced)
    if (!memIdOrAction && req.method === 'POST') {
      const body = await readBody(req);
      const title = typeof body.title === 'string' ? body.title.trim().slice(0, 140) : '';
      const content = typeof body.content === 'string' ? body.content.trim().slice(0, 4000) : '';
      if (!title || !content) {
        json({ error: 'title and content are required', code: 'INVALID_MEMORY' }, 400);
        return true;
      }
      if (containsSensitiveSecret(`${title}\n${content}`)) {
        json({ error: 'secrets, API keys, or private keys cannot be stored in Living Memory', code: 'SECRET_CONTENT_FORBIDDEN' }, 400);
        return true;
      }
      const rawScope = typeof body.scope === 'string' && body.scope.trim() ? body.scope.trim() : 'workspace';
      if (rawScope !== 'workspace' && !/^thread:[a-z0-9][a-z0-9_-]{0,63}$/.test(rawScope)) {
        json({ error: 'scope must be "workspace" or "thread:<thread_id>"', code: 'INVALID_SCOPE' }, 400);
        return true;
      }
      const tags = Array.isArray(body.tags)
        ? [...new Set(body.tags.map((t: unknown) => String(t ?? '').trim().toLowerCase()).filter(Boolean))].slice(0, 16)
        : [];
      const provenance = body.provenance === 'retrospective' || body.provenance === 'repo-sync' ? body.provenance : 'manual';
      const now = new Date().toISOString();
      const entry: HostedMemoryEntry = {
        id: `mem_${randomUUID().slice(0, 10)}`,
        title,
        content,
        scope: rawScope,
        tags,
        pinned: Boolean(body.pinned),
        provenance,
        revision: 1,
        created_at: now,
        updated_at: now,
        created_by: actor.identity ?? 'owner',
      };
      store.mutateHostedState(lobbyId, (state) => {
        state.memories = [...(state.memories ?? []), entry];
      });
      await recordEvent(lobbyId, 'self_learning_memory', actor.identity ?? 'owner', { action: 'created', memory_id: entry.id, scope: entry.scope });
      json({ memory: entry, authorization_grant: false }, 201);
      return true;
    }

    // PATCH /memory/:id — Update / Pin / Unpin with CAS & Secret Guard
    if (memIdOrAction && req.method === 'PATCH') {
      const body = await readBody(req);
      if (
        (typeof body.title === 'string' && containsSensitiveSecret(body.title)) ||
        (typeof body.content === 'string' && containsSensitiveSecret(body.content))
      ) {
        json({ error: 'secrets, API keys, or private keys cannot be stored in Living Memory', code: 'SECRET_CONTENT_FORBIDDEN' }, 400);
        return true;
      }
      const now = new Date().toISOString();
      const res = store.mutateHostedState(lobbyId, (state) => {
        const list = state.memories ?? [];
        const idx = list.findIndex((m) => m.id === memIdOrAction);
        if (idx < 0) return { status: 404 as const, code: 'MEMORY_NOT_FOUND' };
        const existing = list[idx];
        if (body.expected_revision !== undefined && Number(body.expected_revision) !== existing.revision) {
          return { status: 409 as const, code: 'MEMORY_CONFLICT', current_revision: existing.revision };
        }
        const updated: HostedMemoryEntry = {
          ...existing,
          title: typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 140) : existing.title,
          content: typeof body.content === 'string' && body.content.trim() ? body.content.trim().slice(0, 4000) : existing.content,
          pinned: typeof body.pinned === 'boolean' ? body.pinned : existing.pinned,
          tags: Array.isArray(body.tags)
            ? [...new Set(body.tags.map((t: unknown) => String(t ?? '').trim().toLowerCase()).filter(Boolean))].slice(0, 16)
            : existing.tags,
          revision: existing.revision + 1,
          updated_at: now,
        };
        list[idx] = updated;
        state.memories = list;
        return { status: 200 as const, memory: updated };
      });
      if (res.status !== 200) {
        json({ error: res.code === 'MEMORY_CONFLICT' ? 'Memory changed concurrently; refresh before retrying.' : 'memory not found', code: res.code, ...('current_revision' in res ? { current_revision: res.current_revision } : {}) }, res.status);
        return true;
      }
      json({ memory: res.memory, authorization_grant: false });
      return true;
    }

    // DELETE /memory/:id — Forget from active HostedState with truthful retention notice
    if (memIdOrAction && req.method === 'DELETE') {
      const removed = store.mutateHostedState(lobbyId, (state) => {
        const list = state.memories ?? [];
        const next = list.filter((m) => m.id !== memIdOrAction);
        if (next.length === list.length) return false;
        state.memories = next;
        return true;
      });
      if (!removed) {
        json({ error: 'memory not found', code: 'MEMORY_NOT_FOUND' }, 404);
        return true;
      }
      await recordEvent(lobbyId, 'self_learning_memory', actor.identity ?? 'owner', { action: 'forgotten', memory_id: memIdOrAction });
      json({
        ok: true,
        forgotten: memIdOrAction,
        retention_notice: 'Removed from active HostedState immediately. Previously committed Git history requires standard Git history management.',
      });
      return true;
    }

    json({ error: 'method not allowed' }, 405);
    return true;
  }

  // ── 4. GET /lobbies/:id/kb/query — Live Knowledge Base Search (Sprint 43.0.4) ──
  const kbQueryMatch = path.match(/^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/kb\/query$/);
  if (kbQueryMatch && req.method === 'GET') {
    const lobbyId = kbQueryMatch[1];
    const lobby = scopedLobby?.lobby_id === lobbyId ? scopedLobby : await store.getLobby(lobbyId);
    if (!lobby) {
      json({ error: 'lobby not found' }, 404);
      return true;
    }
    const actor = await resolveRole(deps, lobby);
    if (actor.role === 'visitor') {
      json({ error: 'authentication required', code: 'AUTH_REQUIRED' }, 401);
      return true;
    }
    if (!actor.isMember) {
      json({ error: 'workspace membership required to query knowledge base', code: 'ROLE_FORBIDDEN' }, 403);
      return true;
    }
    const q = (url.searchParams.get('q') || '').trim().toLowerCase();
    const limit = Math.min(50, Math.max(1, Number.parseInt(url.searchParams.get('limit') || '20', 10) || 20));
    const [kb, jobs, msgs, allRooms, allTasks, allProjects] = await Promise.all([
      store.getKnowledgeBase(lobbyId),
      store.listKnowledgeSyncJobs(lobbyId),
      store.listMessages(lobbyId),
      store.listRooms(lobbyId),
      store.listTasks(lobbyId),
      store.listProjects(lobbyId),
    ]);
    const roomsById = new Map(allRooms.map((r) => [r.room_id, r]));
    const tasksById = new Map(allTasks.map((t) => [t.task_id, t]));
    const projectsById = new Map(allProjects.map((p) => [p.project_id, p]));
    const projectActor: ProjectScopeActor = { ...actor, lobbyRole: actor.memberRole };
    const hs = store.readHostedState(lobbyId);
    const hits: Array<{ id: string; source: string; title: string; snippet: string; citation: string; updated_at: string }> = [];

    for (const j of jobs) {
      const refStr = String(j.source_ref ?? '');
      const taskRefMatch = refStr.match(/^task:(.+)$/);
      if (taskRefMatch && !actor.isManager) {
        const linkedTask = tasksById.get(taskRefMatch[1]);
        const linkedRoom = linkedTask?.room_id ? roomsById.get(linkedTask.room_id) : undefined;
        const pid = linkedTask?.project_id ?? linkedRoom?.project_id ?? null;
        if (pid) {
          const proj = projectsById.get(pid);
          if (!proj) continue;
          const vis = evaluateProjectVisibilityForActor(proj, projectActor);
          if (!vis.visible || vis.redacted) continue;
          if (linkedRoom && !(await canActorAccessRoomWithProjectScope(store, lobbyId, linkedRoom, projectActor))) continue;
        } else if (linkedRoom && !canActorAccessRoom(linkedRoom, actor)) {
          continue;
        }
      }
      const hay = `${j.id} ${j.source_provider} ${j.source_ref || ''} ${j.status}`.toLowerCase();
      if (!q || hay.includes(q)) {
        hits.push({
          id: j.id,
          source: 'kb_job',
          title: j.source_ref || j.source_provider || 'KB document',
          snippet: `Status: ${j.status} (${j.source_provider})`,
          citation: `kb_job:${j.id}`,
          updated_at: j.updated_at || j.created_at,
        });
      }
    }
    for (const m of msgs) {
      if (!m.attachment) continue;
      const roomId = m.thread_id || m.room_id || 'general';
      const room = roomsById.get(roomId);
      if (room && !(await canActorAccessRoomWithProjectScope(store, lobbyId, room, projectActor))) {
        continue;
      }
      const hay = `${m.attachment.file_name} ${m.content}`.toLowerCase();
      if (!q || hay.includes(q)) {
        hits.push({
          id: m.message_id,
          source: 'thread_attachment',
          title: m.attachment.file_name,
          snippet: m.content.slice(0, 220),
          citation: `thread:${roomId}#seq:${m.seq}`,
          updated_at: m.created_at,
        });
      }
    }
    if (actor.isManager) {
      for (const mem of hs.memories ?? []) {
        const hay = `${mem.title} ${mem.content} ${mem.tags.join(' ')}`.toLowerCase();
        if (!q || hay.includes(q)) {
          hits.push({
            id: mem.id,
            source: 'living_memory',
            title: mem.title,
            snippet: mem.content.slice(0, 220),
            citation: `memory:${mem.id} (${mem.scope})`,
            updated_at: mem.updated_at,
          });
        }
      }
    }

    json({
      query: q,
      kb_configured: Boolean(kb),
      results: hits.slice(0, limit),
      total: hits.length,
      truncated: hits.length > limit,
      authorization_grant: false,
    });
    return true;
  }

  // ── 5. Adaptive Delivery Workflows (Phase 44 Sprint 44.0.4 + 44.0.5 Remediation) ──
  const resolveAuthoritativeWorkflowTrustedKeys = async (lobbyId: string): Promise<string[]> => {
    const hs = store.readHostedState(lobbyId);
    const fromState = Array.isArray(hs.workflowTrustedSigners) ? hs.workflowTrustedSigners : [];
    const fromDep = deps.getTrustedSignerKeys ? await deps.getTrustedSignerKeys(lobbyId) : [];
    const fromEnv = [
      process.env.AGENT_OS_LOBBY_TRUSTED_SIGNERS,
      process.env.AGENT_OS_WORKBENCH_TRUSTED_SIGNERS,
      process.env.AGENT_OS_APPROVER_PUBKEY_PEM,
    ]
      .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      .flatMap((raw) => {
        const trimmed = raw.trim();
        if (trimmed.includes('BEGIN PUBLIC KEY')) return [trimmed];
        return trimmed.split(/[\r\n,;]+/).map((s) => s.trim()).filter(Boolean);
      });
    return Array.from(new Set([...fromState, ...fromDep, ...fromEnv]));
  };

  // Uses shared Phase 44 room/thread access resolver (`canActorAccessRoom`) imported from `./room-access.js`.

  const canActorViewWorkflow = async (
    lobbyId: string,
    wf: DeliveryWorkflowRecord,
    actor: Awaited<ReturnType<typeof resolveRole>>,
  ): Promise<boolean> => {
    if (actor.role === 'revoked' || actor.role === 'invited' || actor.role === 'expired') return false;
    const linkedRoom = wf.linkedThreadId ? await store.getRoom(lobbyId, wf.linkedThreadId) : undefined;
    const isPrivate = Boolean(wf.visibility === 'private' || linkedRoom?.project_id || (linkedRoom && linkedRoom.visibility !== 'public'));
    if (!isPrivate) return true;
    if (!actor.isMember) return false;
    if (actor.isManager) return true;
    if (linkedRoom && (linkedRoom.project_id || linkedRoom.visibility !== 'public')) {
      return canActorAccessRoomWithProjectScope(store, lobbyId, linkedRoom, { ...actor, lobbyRole: actor.memberRole });
    }
    if (actor.identity && wf.createdBy === actor.identity) return true;
    if (actor.identity && wf.units.some((u) => u.assignedAgent === actor.identity)) return true;
    return false;
  };

  const canActorMutateWorkflow = (
    wf: DeliveryWorkflowRecord,
    actor: Awaited<ReturnType<typeof resolveRole>>,
    unitId?: string,
  ): boolean => {
    if (actor.isManager) return true;
    if (!actor.isMember || !actor.identity) return false;
    if (wf.createdBy === actor.identity) return true;
    if (unitId) {
      const target = wf.units.find((u) => u.unitId === unitId);
      if (target && target.assignedAgent === actor.identity) return true;
    } else if (wf.units.some((u) => u.assignedAgent === actor.identity)) {
      return true;
    }
    return false;
  };

  const parsePrNumberFromUrl = (raw?: string): number | undefined => {
    if (!raw) return undefined;
    try {
      const u = new URL(String(raw).trim());
      if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== 'github.com') return undefined;
      const m = u.pathname.match(/^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/(\d+)(?:\/|$)/);
      return m ? Number(m[1]) : undefined;
    } catch {
      return undefined;
    }
  };

  const buildStoreFromHostedState = (hs: ReturnType<LobbyStore['readHostedState']>) =>
    new DeliveryWorkflowStore({
      initialWorkflows: hs.workflows ?? [],
      initialStateRevision: hs.workflowStateRevision ?? 0,
      initialConsumedReceiptDigests: hs.workflowConsumedReceiptDigests ?? [],
    });

  const wfPreviewMatch = path.match(/^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/workflows\/inception-preview$/);
  if (wfPreviewMatch && req.method === 'GET') {
    const lobbyId = wfPreviewMatch[1];
    const lobby = scopedLobby?.lobby_id === lobbyId ? scopedLobby : await store.getLobby(lobbyId);
    if (!lobby) {
      json({ error: 'lobby not found' }, 404);
      return true;
    }
    const actor = await resolveRole(deps, lobby);
    if (actor.role === 'visitor') {
      json({ error: 'authentication required', code: 'AUTH_REQUIRED' }, 401);
      return true;
    }
    if (!actor.isMember) {
      json({ error: 'workspace membership required', code: 'ROLE_FORBIDDEN' }, 403);
      return true;
    }
    const title = (url.searchParams.get('title') || 'Scoped delivery workflow').trim();
    const rawTrack = (url.searchParams.get('track') || 'feature-bolt').trim();
    const track: DeliveryTrackId = isValidDeliveryTrack(rawTrack) ? rawTrack : 'feature-bolt';
    const linkedThreadId = (url.searchParams.get('linked_thread_id') || '').trim() || undefined;
    if (linkedThreadId) {
      const room = await store.getRoom(lobbyId, linkedThreadId);
      if (!room || !canActorAccessRoom(room, actor)) {
        json({ error: 'linked thread is inaccessible', code: 'ROLE_FORBIDDEN' }, 403);
        return true;
      }
    }
    const repoCtx = deps.listRepoContext ? await deps.listRepoContext(lobbyId).catch(() => null) : null;
    const preview = buildBrownfieldInception({
      title,
      track,
      repoName: repoCtx?.repoName ?? lobby.name,
      branch: repoCtx?.branch,
      repoPaths: repoCtx?.paths ?? [],
      packageScripts: repoCtx?.packageScripts,
    });
    json({ ok: true, track, preview });
    return true;
  }

  const wfListMatch = path.match(/^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/workflows$/);
  if (wfListMatch && (req.method === 'GET' || req.method === 'POST')) {
    const lobbyId = wfListMatch[1];
    const lobby = scopedLobby?.lobby_id === lobbyId ? scopedLobby : await store.getLobby(lobbyId);
    if (!lobby) {
      json({ error: 'lobby not found' }, 404);
      return true;
    }
    const actor = await resolveRole(deps, lobby);
    if (req.method === 'GET') {
      if (actor.role === 'revoked' || actor.role === 'invited') {
        json({ error: 'workspace membership revoked or pending', code: 'ROLE_FORBIDDEN' }, 403);
        return true;
      }
      if (lobby.visibility !== 'public' && !actor.isMember) {
        json({ error: 'workspace membership required', code: actor.role === 'visitor' ? 'AUTH_REQUIRED' : 'ROLE_FORBIDDEN' }, actor.role === 'visitor' ? 401 : 403);
        return true;
      }
      const hs = store.readHostedState(lobbyId);
      const all = (hs.workflows ?? []).filter((w) => w.workspaceScope === lobbyId);
      if (!actor.isMember) {
        // Public GET MUST return strictly redacted public metadata only (never private plans, paths, units, receipts, or retrospectives).
        const redacted = [];
        for (const wf of all) {
          const linkedRoom = wf.linkedThreadId ? await store.getRoom(lobbyId, wf.linkedThreadId) : undefined;
          if (wf.visibility === 'public' && (!linkedRoom || linkedRoom.visibility === 'public')) {
            redacted.push(redactWorkflowForPublic(wf));
          }
        }
        json({ ok: true, publicRedacted: true, tracks: Object.values(DELIVERY_TRACKS), workflows: redacted });
        return true;
      }
      const visible: DeliveryWorkflowRecord[] = [];
      for (const wf of all) {
        if (await canActorViewWorkflow(lobbyId, wf, actor)) {
          visible.push(wf);
        }
      }
      json({
        ok: true,
        publicRedacted: false,
        tracks: Object.values(DELIVERY_TRACKS),
        workflows: visible.map((w) => ({ ...w, planApprovalTermsDigest: computeWorkflowPlanApprovalTermsDigest(w) })),
      });
      return true;
    }
    if (actor.role === 'visitor') {
      json({ error: 'authentication required', code: 'AUTH_REQUIRED' }, 401);
      return true;
    }
    if (!actor.isMember) {
      json({ error: 'workspace membership required to create delivery workflows', code: 'ROLE_FORBIDDEN' }, 403);
      return true;
    }
    try {
      const body = await readBody(req);
      const track = String(body.track ?? 'feature-bolt').trim();
      if (!isValidDeliveryTrack(track)) {
        json({ error: 'track must be express-fix, prototype, feature-bolt, or production-release', code: 'WORKFLOW_INVALID_INPUT' }, 400);
        return true;
      }
      const linkedThreadId = typeof body.linked_thread_id === 'string' && body.linked_thread_id.trim() ? body.linked_thread_id.trim() : undefined;
      let linkedRoom: LobbyRoom | undefined;
      if (linkedThreadId) {
        linkedRoom = await store.getRoom(lobbyId, linkedThreadId);
        if (!linkedRoom) {
          json({ error: `linked thread "${linkedThreadId}" not found`, code: 'THREAD_NOT_FOUND' }, 404);
          return true;
        }
        if (!canActorAccessRoom(linkedRoom, actor)) {
          json({ error: 'not authorized to attach workflow to this private thread', code: 'ROLE_FORBIDDEN' }, 403);
          return true;
        }
      }
      const title = String(body.title ?? '').trim();
      const repoCtx = deps.listRepoContext ? await deps.listRepoContext(lobbyId).catch(() => null) : null;
      const brownfield = buildBrownfieldInception({
        title,
        track: track as DeliveryTrackId,
        repoName: repoCtx?.repoName ?? lobby.name,
        branch: repoCtx?.branch,
        repoPaths: repoCtx?.paths ?? [],
        packageScripts: repoCtx?.packageScripts,
        requestedPaths: Array.isArray(body.affected_paths) ? body.affected_paths.map(String) : undefined,
        requestedRisks: Array.isArray(body.risks) ? body.risks.map(String) : undefined,
        requestedChecks: Array.isArray(body.acceptance_checks) ? body.acceptance_checks.map(String) : undefined,
        requestedVerificationCommands: Array.isArray(body.verification_commands) ? body.verification_commands.map(String) : undefined,
      });
      const visibility: 'public' | 'private' =
        (linkedRoom && linkedRoom.visibility !== 'public') || lobby.visibility !== 'public' || body.visibility === 'private'
          ? 'private'
          : 'public';
      const created = store.mutateHostedState(lobbyId, (hs) => {
        const wfStore = buildStoreFromHostedState(hs);
        const wf = wfStore.createWorkflow({
          workspaceScope: lobbyId,
          repository: repoCtx?.repoName,
          authorizationPlane: 'hosted',
          visibility,
          createdBy: actor.identity || 'member',
          title,
          track: track as DeliveryTrackId,
          linkedThreadId,
          linkedPhaseId: typeof body.linked_phase_id === 'string' && body.linked_phase_id.trim() ? body.linked_phase_id.trim() : undefined,
          repoSummary: String(body.repo_summary ?? '').trim() || brownfield.repoSummary,
          affectedPaths: brownfield.affectedPaths,
          risks: brownfield.risks,
          acceptanceChecks: brownfield.acceptanceChecks,
          verificationCommands: brownfield.verificationCommands,
          mandatoryVerificationCommands: brownfield.mandatoryVerificationCommands,
          brownfieldGrounded: brownfield.brownfieldGrounded,
          repoFilesSampled: brownfield.repoFilesSampled,
          units: Array.isArray(body.units) && body.units.length > 0 ? body.units : brownfield.units,
        });
        hs.workflows = wfStore.listWorkflows();
        hs.workflowStateRevision = wfStore.getStateRevision();
        hs.workflowConsumedReceiptDigests = wfStore.getConsumedReceiptDigests();
        return wf;
      });
      if (created.visibility === 'public') {
        await recordEvent(lobbyId, 'task_created', actor.identity || 'member', { workflow_id: created.workflowId, track: created.track, visibility: created.visibility });
      }
      json({ ok: true, workflow: created, planApprovalTermsDigest: computeWorkflowPlanApprovalTermsDigest(created) }, 201);
    } catch (err) {
      const code = err instanceof DeliveryWorkflowError ? err.code : 'WORKFLOW_INVALID_INPUT';
      json({ error: err instanceof Error ? err.message : String(err), code }, 400);
    }
    return true;
  }

  const wfActionMatch = path.match(/^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/workflows\/([^/]+)\/action$/);
  if (wfActionMatch && req.method === 'POST') {
    const [, lobbyId, wfId] = wfActionMatch;
    const lobby = scopedLobby?.lobby_id === lobbyId ? scopedLobby : await store.getLobby(lobbyId);
    if (!lobby) {
      json({ error: 'lobby not found' }, 404);
      return true;
    }
    const actor = await resolveRole(deps, lobby);
    if (actor.role === 'visitor') {
      json({ error: 'authentication required', code: 'AUTH_REQUIRED' }, 401);
      return true;
    }
    if (!actor.isMember) {
      json({ error: 'workspace membership required', code: 'ROLE_FORBIDDEN' }, 403);
      return true;
    }
    try {
      const body = await readBody(req);
      const action = String(body.action ?? '').trim();
      const hsCheck = store.readHostedState(lobbyId);
      const existingWf = (hsCheck.workflows ?? []).find((w) => w.workflowId === wfId);
      if (!existingWf || existingWf.workspaceScope !== lobbyId) {
        json({ error: `Unknown workflow "${wfId}"`, code: 'WORKFLOW_NOT_FOUND' }, 404);
        return true;
      }
      if (!(await canActorViewWorkflow(lobbyId, existingWf, actor))) {
        json({ error: 'not authorized for this private workflow or thread', code: 'ROLE_FORBIDDEN' }, 403);
        return true;
      }
      const expectedStateRevision =
        typeof body.expected_state_revision === 'number' && Number.isInteger(body.expected_state_revision)
          ? body.expected_state_revision
          : undefined;

      if (action === 'update-scope') {
        if (!canActorMutateWorkflow(existingWf, actor)) {
          json({ error: 'Only workspace managers, the workflow creator, or an assigned agent may edit scope.', code: 'ROLE_FORBIDDEN' }, 403);
          return true;
        }
        const staleUnitLinks: DeliveryWorkUnit[] = [];
        const updated = store.mutateHostedState(lobbyId, (hs) => {
          const wfStore = buildStoreFromHostedState(hs);
          const next = wfStore.updatePlanScope(wfId, {
            workspaceScope: lobbyId,
            title: typeof body.title === 'string' ? body.title : undefined,
            repoSummary: typeof body.repo_summary === 'string' ? body.repo_summary : undefined,
            affectedPaths: Array.isArray(body.affected_paths) ? body.affected_paths.map(String) : undefined,
            risks: Array.isArray(body.risks) ? body.risks.map(String) : undefined,
            acceptanceChecks: Array.isArray(body.acceptance_checks) ? body.acceptance_checks.map(String) : undefined,
            verificationCommands: Array.isArray(body.verification_commands) ? body.verification_commands.map(String) : undefined,
            addUnits: Array.isArray(body.add_units) ? body.add_units : undefined,
            reason: typeof body.reason === 'string' ? body.reason : undefined,
            expectedStateRevision,
            onScopeInvalidated: (_wf, stale) => staleUnitLinks.push(...stale),
          });
          hs.workflows = wfStore.listWorkflows();
          hs.workflowStateRevision = wfStore.getStateRevision();
          hs.workflowConsumedReceiptDigests = wfStore.getConsumedReceiptDigests();
          return next;
        });
        for (const su of staleUnitLinks) {
          if (su.linkedSprintCardId) {
            const task = await store.getTask(lobbyId, su.linkedSprintCardId);
            if (task && task.status !== 'completed' && task.status !== 'cancelled') {
              await store.upsertTask({
                ...task,
                status: 'cancelled',
                result: `Superseded by scope change at planRevision ${updated.planRevision}.`,
              });
            }
          }
        }
        json({ ok: true, workflow: updated, planApprovalTermsDigest: computeWorkflowPlanApprovalTermsDigest(updated), supersededUnits: staleUnitLinks.map((u) => u.unitId) });
        return true;
      }

      if (action === 'approve-plan') {
        if (!actor.isManager && !(actor as { isApprover?: boolean }).isApprover) {
          json({ error: 'owner, admin, or approver authorization required to approve delivery plans', code: 'ROLE_FORBIDDEN' }, 403);
          return true;
        }
        for (const forbidden of ['trusted_public_keys', 'trustedPublicKeys', 'allow_untrusted_self_signed', 'allowUntrustedSelfSigned', 'operator_id', 'operatorId']) {
          if (body[forbidden] !== undefined) {
            json({ error: `Request field "${forbidden}" is forbidden; verification policy and approver identity are resolved strictly from server authority.`, code: 'POLICY_OVERRIDE_FORBIDDEN' }, 400);
            return true;
          }
        }
        const trustedKeys = await resolveAuthoritativeWorkflowTrustedKeys(lobbyId);
        const hsSnap = store.readHostedState(lobbyId);
        const wfStore = buildStoreFromHostedState(hsSnap);
        const approved = await wfStore.approvePlan(wfId, {
          decisionReceipt: body.decision_receipt,
          trustedPublicKeys: trustedKeys,
          authenticatedApproverId: actor.identity || 'owner',
          expectedWorkspaceScope: lobbyId,
          expectedAuthorizationPlane: 'hosted',
          nowMs: deps.nowMs?.(),
          expectedStateRevision,
          isAuthorityRevoked: async ({ approverId, signerId, signerPublicKey }) => {
            if (deps.isVerifiedPlatformAdminReq) return false;
            const liveHs = store.readHostedState(lobbyId);
            const liveTrusted = await resolveAuthoritativeWorkflowTrustedKeys(lobbyId);
            if (signerPublicKey && !liveTrusted.some((k) => k.trim() === signerPublicKey.trim())) {
              return true;
            }
            const liveMember = await store.getMember(lobbyId, approverId);
            const stillManager = await deps.isLobbyManager(store, lobbyId, approverId);
            if (!liveMember) return !stillManager;
            const status = String(liveMember.status ?? '');
            const expired = Boolean(liveMember.expires_at && Date.parse(liveMember.expires_at) <= (deps.nowMs?.() ?? Date.now()));
            const roleAllowed = stillManager || ['owner', 'admin', 'approver'].includes(String(liveMember.role ?? ''));
            if (status !== 'active' || expired || !roleAllowed) return true;
            if (signerId && signerId !== approverId) {
              const signerMem = await store.getMember(lobbyId, signerId);
              if (signerMem && String(signerMem.status ?? '') === 'revoked') return true;
            }
            void liveHs;
            return false;
          },
        });
        store.mutateHostedState(lobbyId, (hs) => {
          const curWf = (hs.workflows ?? []).find((w) => w.workflowId === wfId);
          const snapWf = (hsSnap.workflows ?? []).find((w) => w.workflowId === wfId);
          if (!curWf || !snapWf || curWf.stateRevision !== snapWf.stateRevision) {
            throw new DeliveryWorkflowError('WORKFLOW_CONFLICT_CAS', 'Concurrent workflow update during approval; retry with latest revision.');
          }
          hs.workflows = (hs.workflows ?? []).map((w) => (w.workflowId === wfId ? approved : w));
          hs.workflowStateRevision = Math.max(hs.workflowStateRevision ?? 0, wfStore.getStateRevision()) + 1;
          hs.workflowConsumedReceiptDigests = Array.from(
            new Set([...(hs.workflowConsumedReceiptDigests ?? []), ...wfStore.getConsumedReceiptDigests()]),
          );
        });
        if (approved.visibility === 'public') {
          await recordEvent(lobbyId, 'request_decided', actor.identity || 'owner', {
            workflow_id: wfId,
            plan_revision: approved.planRevision,
            receipt_digest: approved.planApproval.receiptDigest,
          });
        }
        json({ ok: true, workflow: approved });
        return true;
      }

      if (action === 'fanout') {
        if (!canActorMutateWorkflow(existingWf, actor)) {
          json({ error: 'Only workspace managers, the workflow creator, or an assigned agent may dispatch Construction fan-out.', code: 'ROLE_FORBIDDEN' }, 403);
          return true;
        }
        const hsSnap = store.readHostedState(lobbyId);
        const wfStore = buildStoreFromHostedState(hsSnap);
        const parentRoom = existingWf.linkedThreadId ? await store.getRoom(lobbyId, existingWf.linkedThreadId) : undefined;
        let lastMergedRev = existingWf.stateRevision;
        const persistWorkflowCas = (updatedWf: DeliveryWorkflowRecord) => {
          store.mutateHostedState(lobbyId, (hs) => {
            const cur = (hs.workflows ?? []).find((w) => w.workflowId === wfId);
            if (!cur || cur.stateRevision !== lastMergedRev) {
              throw new DeliveryWorkflowError('WORKFLOW_CONFLICT_CAS', 'Concurrent workflow mutation detected during Construction fan-out.');
            }
            hs.workflows = (hs.workflows ?? []).map((w) => (w.workflowId === wfId ? updatedWf : w));
            hs.workflowStateRevision = (hs.workflowStateRevision ?? 0) + 1;
            lastMergedRev = updatedWf.stateRevision;
          });
        };
        const result = await wfStore.fanOutConstructionUnits(wfId, {
          workspaceScope: lobbyId,
          retryFailedUnits: body.retry_failed === true,
          expectedStateRevision,
          onStateUpdated: async (updatedWf) => {
            persistWorkflowCas(updatedWf);
          },
          reconciler: async (unit, entry) => {
            // Reconcile deterministically ONLY when linkedThreadId, linkedSprintCardId, AND a real non-failed linkedRunId were established!
            const detThreadId = entry.linkedThreadId || `thr_${wfId}_${unit.unitId}_r${entry.planRevision}`;
            const detTaskId = entry.linkedSprintCardId || `tsk_${wfId}_${unit.unitId}_r${entry.planRevision}`;
            const room = await store.getRoom(lobbyId, detThreadId);
            const task = await store.getTask(lobbyId, detTaskId);
            const hsRec = store.readHostedState(lobbyId);
            const ctxRunId =
              task?.context && typeof (task.context as Record<string, unknown>).linked_run_id === 'string'
                ? String((task.context as Record<string, unknown>).linked_run_id).trim()
                : '';
            const dispRec = (hsRec.workflowDispatches ?? []).find(
              (d) =>
                (entry.linkedRunId && d.dispatchId === entry.linkedRunId) ||
                (ctxRunId && d.dispatchId === ctxRunId) ||
                (d.workflowId === wfId && d.unitId === unit.unitId && d.planRevision === entry.planRevision && d.taskId === detTaskId),
            );
            const hsRun = hsRec.runs.find((r) => r.taskId === detTaskId && r.state !== 'failed' && r.state !== 'cancelled');
            const linkedRunId = (dispRec && dispRec.executionState !== 'failed' ? dispRec.dispatchId : '') || hsRun?.id || '';
            if (room && task && linkedRunId) {
              return {
                linkedThreadId: room.room_id,
                linkedSprintCardId: task.task_id,
                linkedRunId,
                executionState: dispRec?.executionState ?? (hsRun?.state === 'succeeded' ? 'succeeded' : 'running'),
                executorId: dispRec?.executorId,
                executorWorkspacePath: dispRec?.executorWorkspace,
                worktreeBranch: entry.worktreeBranch ?? task.branch,
              };
            }
            return null;
          },
          dispatcher: async (unit, ctx) => {
            if (!deps.dispatchWorkflowUnit) {
              throw new Error(
                `WORKFLOW_EXECUTION_DISPATCHER_REQUIRED: Hosted runtime dispatcher is not configured for lobby "${lobbyId}"; cannot mark unit "${unit.unitId}" dispatched without starting real agent execution.`,
              );
            }
            const now = new Date().toISOString();
            const threadId = `thr_${wfId}_${unit.unitId}_r${ctx.workflow.planRevision}`;
            const taskId = `tsk_${wfId}_${unit.unitId}_r${ctx.workflow.planRevision}`;
            const isPrivateRoom = existingWf.visibility === 'private' || Boolean(parentRoom && parentRoom.visibility !== 'public');
            const roomVisibility: 'workspace' | 'public' = isPrivateRoom ? 'workspace' : 'public';
            const parentAllowedAgents = Array.isArray(parentRoom?.allowed_agents) && parentRoom!.allowed_agents.length > 0
              ? parentRoom!.allowed_agents
              : undefined;
            const unitAllowedAgents = isPrivateRoom
              ? Array.from(
                  new Set([
                    ...(parentAllowedAgents ?? (actor.identity ? [actor.identity] : [])),
                    ...(actor.identity && (!parentAllowedAgents || parentAllowedAgents.includes(actor.identity) || actor.isManager) ? [actor.identity] : []),
                    ...(unit.assignedAgent ? [unit.assignedAgent] : []),
                  ]),
                )
              : undefined;
            const room: LobbyRoom = {
              room_id: threadId,
              thread_id: threadId,
              lobby_id: lobbyId,
              name: `${ctx.workflow.title} · ${unit.title}`,
              title: `${ctx.workflow.title} · ${unit.title}`,
              goal: unit.scopeSummary,
              description: `Adaptive Delivery (${ctx.workflow.track}) unit ${unit.unitId} (rev ${ctx.workflow.planRevision}).`,
              visibility: roomVisibility,
              assigned_agents: unit.assignedAgent ? [unit.assignedAgent] : [],
              allowed_agents: unitAllowedAgents && unitAllowedAgents.length > 0 ? unitAllowedAgents : undefined,
              allowed_roles: isPrivateRoom && Array.isArray(parentRoom?.allowed_roles) && parentRoom!.allowed_roles.length > 0
                ? [...parentRoom!.allowed_roles]
                : undefined,
              boss_mode: 'inherit',
              linked_phase_id: ctx.workflow.linkedPhaseId ?? null,
              status: 'active',
              idempotency_key: ctx.idempotencyKey,
              created_by: actor.identity || 'member',
              created_at: now,
              updated_at: now,
            };
            await store.upsertRoom(room);

            const seq = await store.nextSeq(lobbyId);
            const task: LobbyTask = {
              task_id: taskId,
              lobby_id: lobbyId,
              org_id: lobby.org_id || 'default',
              room_id: threadId,
              seq,
              title: `[${ctx.workflow.track}] ${unit.title}`,
              description: `${unit.scopeSummary}\n\nWorkflow: ${wfId} (rev ${ctx.workflow.planRevision}, idempotency=${ctx.idempotencyKey})`,
              status: 'pending',
              priority: ctx.workflow.track === 'production-release' ? 'high' : 'normal',
              category: 'implementation',
              assigned_by: actor.identity || 'member',
              assigned_to: unit.assignedAgent || 'unassigned',
              assigned_at: now,
              files: ctx.workflow.inception.affectedPaths,
              branch: ctx.workflow.track === 'prototype' ? `prototype/${wfId}/${unit.unitId}` : `delivery/${wfId}/${unit.unitId}`,
              context: {
                workflow_id: wfId,
                unit_id: unit.unitId,
                plan_revision: ctx.workflow.planRevision,
                private_workflow: isPrivateRoom,
              },
            };
            await store.upsertTask(task);

            let linkedRunId = '';
            let executionState: WorkflowExecutionLifecycleState = 'queued';
            let executorId: string | undefined;
            let executorWorkspacePath: string | undefined;
            let worktreeBranch = task.branch;
            try {
              const dispatched = await deps.dispatchWorkflowUnit(lobbyId, {
                workflow: ctx.workflow,
                unit,
                idempotencyKey: ctx.idempotencyKey,
                linkedThreadId: threadId,
                linkedSprintCardId: taskId,
                actorIdentity: actor.identity || 'member',
              });
              linkedRunId = String(dispatched?.linkedRunId ?? '').trim();
              if (dispatched?.executionState) executionState = dispatched.executionState;
              if (dispatched?.executorId) executorId = dispatched.executorId;
              if (dispatched?.executorWorkspacePath) executorWorkspacePath = dispatched.executorWorkspacePath;
              if (dispatched?.worktreeBranch) worktreeBranch = dispatched.worktreeBranch;
              if (!linkedRunId) {
                throw new Error(
                  `WORKFLOW_EXECUTION_NOT_STARTED: Hosted dispatcher did not confirm an active execution run (linkedRunId) for unit "${unit.unitId}".`,
                );
              }
              if (executionState === 'failed') {
                throw new Error(
                  `WORKFLOW_EXECUTION_FAILED: Hosted dispatcher reported failed execution state for unit "${unit.unitId}".`,
                );
              }
            } catch (dispatchErr) {
              const errMsg = dispatchErr instanceof Error ? dispatchErr.message : String(dispatchErr);
              const latestTask = (await store.getTask(lobbyId, taskId)) ?? task;
              await store.upsertTask({
                ...latestTask,
                status: 'failed',
                result: `DISPATCH FAILED: ${errMsg}`,
                context: {
                  ...(latestTask.context ?? {}),
                  dispatch_error: errMsg,
                  execution_state: 'failed',
                },
              });
              throw dispatchErr;
            }
            const afterDispatchTask = (await store.getTask(lobbyId, taskId)) ?? task;
            await store.upsertTask({
              ...afterDispatchTask,
              context: {
                ...(afterDispatchTask.context ?? {}),
                linked_run_id: linkedRunId,
                execution_state: executionState,
                ...(executorId ? { executor_id: executorId } : {}),
                ...(executorWorkspacePath ? { executor_workspace: executorWorkspacePath } : {}),
              },
            });
            return {
              linkedThreadId: threadId,
              linkedSprintCardId: taskId,
              linkedRunId,
              executionState,
              executorId,
              executorWorkspacePath,
              worktreeBranch,
            };
          },
        });
        json({ ok: true, ...result });
        return true;
      }

      if (action === 'switch-provider') {
        const unitId = String(body.unit_id ?? '').trim();
        if (!canActorMutateWorkflow(existingWf, actor, unitId)) {
          json({ error: 'Only managers, the workflow creator, or the assigned agent may switch unit provider.', code: 'ROLE_FORBIDDEN' }, 403);
          return true;
        }
        const providerId = String(body.provider_id ?? '').trim();
        const modelId = typeof body.model_id === 'string' && body.model_id.trim() ? body.model_id.trim() : undefined;
        const updated = store.mutateHostedState(lobbyId, (hs) => {
          const wfStore = buildStoreFromHostedState(hs);
          const next = wfStore.transitionUnitProvider(wfId, unitId, providerId, modelId, {
            workspaceScope: lobbyId,
            expectedStateRevision,
          });
          hs.workflows = wfStore.listWorkflows();
          hs.workflowStateRevision = wfStore.getStateRevision();
          return next;
        });
        json({ ok: true, workflow: updated });
        return true;
      }

      if (action === 'fail-unit') {
        const unitId = String(body.unit_id ?? '').trim();
        if (!canActorMutateWorkflow(existingWf, actor, unitId)) {
          json({ error: 'Only managers, the workflow creator, or the assigned agent may mark a unit failed.', code: 'ROLE_FORBIDDEN' }, 403);
          return true;
        }
        const errMsg = String(body.error ?? 'Unit execution failed.').trim();
        const updated = store.mutateHostedState(lobbyId, (hs) => {
          const wfStore = buildStoreFromHostedState(hs);
          const next = wfStore.markUnitFailed(wfId, unitId, errMsg, { workspaceScope: lobbyId, expectedStateRevision });
          hs.workflows = wfStore.listWorkflows();
          hs.workflowStateRevision = wfStore.getStateRevision();
          return next;
        });
        json({ ok: true, workflow: updated });
        return true;
      }

      if (action === 'complete-unit') {
        const unitId = String(body.unit_id ?? '').trim();
        const targetUnit = existingWf.units.find((u) => u.unitId === unitId);
        if (!targetUnit) {
          json({ error: `Unknown unit "${unitId}"`, code: 'WORKFLOW_INVALID_INPUT' }, 400);
          return true;
        }
        if (
          !actor.isManager &&
          targetUnit.assignedAgent &&
          actor.identity &&
          targetUnit.assignedAgent !== actor.identity &&
          existingWf.createdBy !== actor.identity
        ) {
          json({ error: `Unit "${unitId}" is assigned to "${targetUnit.assignedAgent}".`, code: 'ROLE_FORBIDDEN' }, 403);
          return true;
        }
        if (!targetUnit.linkedThreadId || !targetUnit.linkedSprintCardId || !targetUnit.linkedRunId) {
          json(
            {
              error: `Unit "${unitId}" must have verified linkedThreadId, linkedSprintCardId, and linkedRunId before completion.`,
              code: 'WORKFLOW_UNIT_EVIDENCE_REQUIRED',
            },
            409,
          );
          return true;
        }
        const linkedTask = await store.getTask(lobbyId, targetUnit.linkedSprintCardId);
        if (!linkedTask) {
          json(
            {
              error: `Linked task "${targetUnit.linkedSprintCardId}" was not found for unit "${unitId}".`,
              code: 'WORKFLOW_UNIT_EVIDENCE_REQUIRED',
            },
            409,
          );
          return true;
        }
        const taskCtx = (linkedTask.context ?? {}) as Record<string, unknown>;
        if (
          (taskCtx.workflow_id !== undefined && taskCtx.workflow_id !== wfId) ||
          (taskCtx.unit_id !== undefined && taskCtx.unit_id !== unitId) ||
          (taskCtx.plan_revision !== undefined && Number(taskCtx.plan_revision) !== existingWf.planRevision)
        ) {
          json(
            {
              error: `Linked task "${targetUnit.linkedSprintCardId}" belongs to a stale or mismatched workflow/planRevision.`,
              code: 'WORKFLOW_UNIT_EVIDENCE_REQUIRED',
            },
            409,
          );
          return true;
        }
        const hsNow = store.readHostedState(lobbyId);
        const dispatchRec = (hsNow.workflowDispatches ?? []).find((d) => d.dispatchId === targetUnit.linkedRunId);
        const linkedRun = hsNow.runs.find((r) => r.id === (dispatchRec?.hostedRunId || targetUnit.linkedRunId));

        let verifiedBy: UnitExecutionEvidence['verifiedBy'] = 'hosted-run';
        let verifiedRunId = targetUnit.linkedRunId;
        let verifiedDigest: string | undefined;
        let verifiedExecutorId: string | undefined;
        let verifiedWorkspace: string | undefined;
        let verifiedSummary: string | undefined;

        if (dispatchRec) {
          if (
            dispatchRec.workflowId !== wfId ||
            dispatchRec.unitId !== unitId ||
            dispatchRec.planRevision !== existingWf.planRevision ||
            dispatchRec.taskId !== targetUnit.linkedSprintCardId
          ) {
            json(
              {
                error: `Linked execution dispatch "${targetUnit.linkedRunId}" does not match workflow "${wfId}" unit "${unitId}" planRevision ${existingWf.planRevision} (stale or mismatched run).`,
                code: 'WORKFLOW_UNIT_EVIDENCE_REQUIRED',
              },
              409,
            );
            return true;
          }
          if (!dispatchRec.executorPermissionVerified) {
            json(
              {
                error: `Linked execution dispatch "${targetUnit.linkedRunId}" lacks verified executor permissions.`,
                code: 'WORKFLOW_EXECUTOR_PERMISSION_DENIED',
              },
              409,
            );
            return true;
          }
          if (dispatchRec.executionState !== 'succeeded') {
            json(
              {
                error: `Linked execution dispatch "${targetUnit.linkedRunId}" is in state "${dispatchRec.executionState}"${dispatchRec.error ? ` (${dispatchRec.error})` : ''}; unit cannot be marked completed until execution reaches "succeeded".`,
                code: 'WORKFLOW_UNIT_EVIDENCE_REQUIRED',
              },
              409,
            );
            return true;
          }
          if (dispatchRec.transport === 'hosted-runner') {
            if (!linkedRun || linkedRun.taskId !== targetUnit.linkedSprintCardId || linkedRun.state !== 'succeeded') {
              json(
                {
                  error: `Linked hosted run "${dispatchRec.hostedRunId || targetUnit.linkedRunId}" is not in terminal state "succeeded" (observed: "${linkedRun?.state ?? 'missing'}").`,
                  code: 'WORKFLOW_UNIT_EVIDENCE_REQUIRED',
                },
                409,
              );
              return true;
            }
            verifiedBy = 'hosted-run';
            verifiedRunId = dispatchRec.dispatchId;
          } else {
            const taskHasDeliverable = Boolean(
              linkedTask.status === 'completed' &&
              (linkedTask.result || linkedTask.result_pr_url || linkedTask.result_files?.length),
            );
            if (!taskHasDeliverable && !dispatchRec.outputDigest) {
              json(
                {
                  error: `Relay dispatch "${dispatchRec.dispatchId}" has no verified deliverable evidence on task "${linkedTask.task_id}".`,
                  code: 'WORKFLOW_UNIT_EVIDENCE_REQUIRED',
                },
                409,
              );
              return true;
            }
            verifiedBy = 'hosted-task';
            verifiedRunId = dispatchRec.dispatchId;
          }
          verifiedDigest = dispatchRec.outputDigest;
          verifiedExecutorId = dispatchRec.executorId;
          verifiedWorkspace = dispatchRec.executorWorkspace;
          verifiedSummary = dispatchRec.summary || linkedTask.result;
        } else if (linkedRun) {
          if (linkedRun.taskId !== targetUnit.linkedSprintCardId) {
            json(
              {
                error: `Linked hosted run "${linkedRun.id}" is bound to task "${linkedRun.taskId ?? 'none'}", not "${targetUnit.linkedSprintCardId}".`,
                code: 'WORKFLOW_UNIT_EVIDENCE_REQUIRED',
              },
              409,
            );
            return true;
          }
          if (linkedRun.state !== 'succeeded') {
            json(
              {
                error: `Linked hosted run "${linkedRun.id}" is in state "${linkedRun.state}"; unit cannot be marked completed until execution reaches "succeeded".`,
                code: 'WORKFLOW_UNIT_EVIDENCE_REQUIRED',
              },
              409,
            );
            return true;
          }
          verifiedBy = 'hosted-run';
          verifiedRunId = linkedRun.id;
          verifiedSummary = linkedTask.result;
        } else {
          json(
            {
              error: `No authoritative hosted run or tracked dispatch record exists for linkedRunId "${targetUnit.linkedRunId}" (missing or stale run).`,
              code: 'WORKFLOW_UNIT_EVIDENCE_REQUIRED',
            },
            409,
          );
          return true;
        }

        const commitSha = typeof body.commit_sha === 'string' && body.commit_sha.trim() ? body.commit_sha.trim() : undefined;
        const evidence: UnitExecutionEvidence = {
          verifiedBy,
          verifiedAt: new Date(deps.nowMs?.() ?? Date.now()).toISOString(),
          executionState: 'succeeded',
          linkedThreadId: targetUnit.linkedThreadId,
          linkedSprintCardId: targetUnit.linkedSprintCardId,
          linkedRunId: verifiedRunId,
          ...(verifiedExecutorId ? { executorId: verifiedExecutorId } : {}),
          ...(verifiedWorkspace ? { executorWorkspacePath: verifiedWorkspace } : {}),
          executorPermissionVerified: true,
          ...(verifiedDigest ? { artifactDigest: verifiedDigest } : {}),
          ...(commitSha ? { commitSha } : {}),
          summary: verifiedSummary || `Verified completion via ${verifiedBy}:${verifiedRunId}.`,
        };
        const updated = store.mutateHostedState(lobbyId, (hs) => {
          const wfStore = buildStoreFromHostedState(hs);
          const next = wfStore.markUnitCompleted(wfId, unitId, evidence, {
            workspaceScope: lobbyId,
            expectedStateRevision,
          });
          hs.workflows = wfStore.listWorkflows();
          hs.workflowStateRevision = wfStore.getStateRevision();
          return next;
        });
        json({ ok: true, workflow: updated });
        return true;
      }

      if (action === 'complete-operations') {
        if (!canActorMutateWorkflow(existingWf, actor)) {
          json({ error: 'Only managers, the workflow creator, or an assigned agent may evaluate Operations Gate.', code: 'ROLE_FORBIDDEN' }, 403);
          return true;
        }
        for (const forbidden of ['tests_passed', 'ci_green', 'pr_ready', 'testsPassed', 'ciGreen', 'prReady']) {
          if (body[forbidden] !== undefined) {
            json({ error: `Caller boolean "${forbidden}" is forbidden; Operations Gate evaluates real verified test runs, CI checks, and PR status on commit_sha.`, code: 'CALLER_BOOLEANS_FORBIDDEN' }, 400);
            return true;
          }
        }
        const commitSha = String(body.commit_sha ?? '').trim();
        const prUrl = typeof body.pr_url === 'string' && body.pr_url.trim() ? body.pr_url.trim() : undefined;
        const prNumber = typeof body.pr_number === 'number' ? body.pr_number : parsePrNumberFromUrl(prUrl);
        if (!deps.verifyOperationsEvidence) {
          json({ error: 'Authoritative operations evidence verifier is not configured for this workspace.', code: 'OPERATIONS_GATE_BLOCKED' }, 409);
          return true;
        }
        const evidence = await deps.verifyOperationsEvidence(lobbyId, {
          workflow: existingWf,
          targetCommitSha: commitSha,
          prNumber,
          prUrl,
        });
        const updated = store.mutateHostedState(lobbyId, (hs) => {
          const wfStore = buildStoreFromHostedState(hs);
          const next = wfStore.evaluateOperationsAndProposeRetrospective(
            wfId,
            {
              targetCommitSha: commitSha,
              testRuns: evidence.testRuns,
              ciCheck: evidence.ciCheck,
              prStatus: evidence.prStatus,
              retrospectiveDraft: typeof body.retrospective_draft === 'string' ? body.retrospective_draft : undefined,
              lessons: Array.isArray(body.lessons) ? body.lessons.map(String) : undefined,
            },
            { workspaceScope: lobbyId, expectedStateRevision },
          );
          hs.workflows = wfStore.listWorkflows();
          hs.workflowStateRevision = wfStore.getStateRevision();
          return next;
        });
        json({ ok: true, workflow: updated });
        return true;
      }

      if (action === 'accept-retrospective') {
        if (!actor.isManager && !(actor as { isApprover?: boolean }).isApprover) {
          json({ error: 'owner, admin, or approver opt-in required to save retrospective into Living Memory', code: 'ROLE_FORBIDDEN' }, 403);
          return true;
        }
        const outcome = store.mutateHostedState(lobbyId, (hs) => {
          const wfStore = buildStoreFromHostedState(hs);
          hs.memories = hs.memories ?? [];
          const accepted = wfStore.acceptRetrospectiveProposal(wfId, actor.identity || 'owner', {
            workspaceScope: lobbyId,
            expectedStateRevision,
            persistMemory: (proposal) => {
              const existingMem = hs.memories!.find((m) => m.id === proposal.proposalId);
              if (existingMem) return existingMem.id;
              const combinedText = `${proposal.title}\n${proposal.sanitizedSummary}\n${proposal.lessons.join('\n')}`;
              if (containsSensitiveSecret(combinedText)) {
                throw new DeliveryWorkflowError('WORKFLOW_INVALID_INPUT', 'Retrospective still contains a sensitive secret and cannot be written to Living Memory.');
              }
              hs.memories!.unshift({
                id: proposal.proposalId,
                title: proposal.title,
                content: `${proposal.sanitizedSummary}${proposal.lessons.length ? `\n\nLessons:\n- ${proposal.lessons.join('\n- ')}` : ''}`,
                scope: existingWf.linkedThreadId ? `thread:${existingWf.linkedThreadId}` : 'workspace',
                tags: ['retrospective', 'adaptive-delivery', existingWf.track],
                pinned: false,
                provenance: 'retrospective',
                revision: 1,
                created_at: new Date(deps.nowMs?.() ?? Date.now()).toISOString(),
                updated_at: new Date(deps.nowMs?.() ?? Date.now()).toISOString(),
                created_by: actor.identity || 'owner',
              });
              return proposal.proposalId;
            },
          });
          hs.workflows = wfStore.listWorkflows();
          hs.workflowStateRevision = wfStore.getStateRevision();
          return accepted;
        });
        json({
          ok: true,
          retrospective: outcome.proposal,
          savedToLivingMemory: true,
          alreadyAccepted: outcome.alreadyAccepted,
          memoryWritten: outcome.memoryWritten,
        });
        return true;
      }

      if (action === 'reject-retrospective') {
        if (!actor.isManager && !(actor as { isApprover?: boolean }).isApprover) {
          json({ error: 'owner, admin, or approver authorization required to reject retrospective', code: 'ROLE_FORBIDDEN' }, 403);
          return true;
        }
        const rejected = store.mutateHostedState(lobbyId, (hs) => {
          const wfStore = buildStoreFromHostedState(hs);
          const prop = wfStore.rejectRetrospectiveProposal(
            wfId,
            actor.identity || 'owner',
            typeof body.reason === 'string' ? body.reason : undefined,
            { workspaceScope: lobbyId, expectedStateRevision },
          );
          hs.workflows = wfStore.listWorkflows();
          hs.workflowStateRevision = wfStore.getStateRevision();
          return prop;
        });
        json({ ok: true, retrospective: rejected, savedToLivingMemory: false });
        return true;
      }

      json({ error: `Unknown workflow action "${action}"`, code: 'WORKFLOW_INVALID_INPUT' }, 400);
    } catch (err) {
      const code = err instanceof DeliveryWorkflowError ? err.code : 'WORKFLOW_INVALID_INPUT';
      const status =
        code === 'WORKFLOW_NOT_FOUND'
          ? 404
          : code === 'WORKFLOW_AUTHORITY_REVOKED' || code === 'WORKFLOW_APPROVER_MISMATCH' || code === 'WORKFLOW_WORKSPACE_MISMATCH' || code === 'NO_TRUSTED_SIGNERS_CONFIGURED' || code === 'INVALID_DECISION_RECEIPT' || code === 'WORKFLOW_RECEIPT_REPLAYED' || code === 'WORKFLOW_RECEIPT_EXPIRED'
            ? 403
            : code === 'PLAN_APPROVAL_INVALIDATED_BY_SCOPE_CHANGE' ||
                code === 'PLAN_APPROVAL_REQUIRED' ||
                code === 'OPERATIONS_GATE_BLOCKED' ||
                code === 'WORKFLOW_CONFLICT_CAS' ||
                code === 'WORKFLOW_UNIT_EVIDENCE_REQUIRED' ||
                code === 'WORKFLOW_EXECUTOR_WORKSPACE_MISMATCH' ||
                code === 'WORKFLOW_EXECUTOR_PERMISSION_DENIED' ||
                code === 'WORKFLOW_PROTOTYPE_PRODUCTION_FORBIDDEN' ||
                code === 'WORKFLOW_RETROSPECTIVE_REJECTED'
              ? 409
              : 400;
      json({ error: err instanceof Error ? err.message : String(err), code }, status);
    }
    return true;
  }

  return false;
}
