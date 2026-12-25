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
  computeWorkflowPlanApprovalTermsDigest,
  isValidDeliveryTrack,
  type DeliveryTrackId,
  type LobbyEventType,
  type LobbySession,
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
}

async function resolveRole(deps: PlanningMemoryRouteDeps, lobby: LobbySession) {
  if (deps.isVerifiedPlatformAdminReq) {
    return { role: 'admin' as const, identity: deps.verifiedAdminIdentity ?? deps.sessionIdentity(lobby.lobby_id) ?? 'platform-admin', isManager: true, isMember: true };
  }
  const identity = deps.sessionIdentity(lobby.lobby_id);
  if (!identity) return { role: 'visitor' as const, identity: null, isManager: false, isMember: false };
  const member = await deps.store.getMember(lobby.lobby_id, identity);
  const status = String(member?.status ?? '');
  if (status === 'revoked') return { role: 'revoked' as const, identity, isManager: false, isMember: false };
  if (status === 'invited' || status === 'pending') return { role: 'invited' as const, identity, isManager: false, isMember: false };
  const mgr = await deps.isLobbyManager(deps.store, lobby.lobby_id, identity);
  if (mgr || (status === 'active' && member?.role === 'owner')) {
    return { role: 'owner' as const, identity, isManager: true, isMember: true };
  }
  const role = String(member?.role ?? '');
  const notExpired = !member?.expires_at || Date.parse(member.expires_at) > Date.now();
  if (status === 'active' && notExpired && !['viewer', 'guest', 'observer'].includes(role)) {
    return { role: 'member' as const, identity, isManager: false, isMember: true, isApprover: role === 'approver' };
  }
  return { role: 'guest' as const, identity, isManager: false, isMember: false };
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

      // Append live coordination tasks
      const hidden = deps.privateMarketplaceTasks(lobbyId, actor.identity, actor.isManager);
      const liveTasks = (await store.listTasks(lobbyId)).filter((t) => !hidden.has(t.task_id));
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
    const [kb, jobs, msgs] = await Promise.all([
      store.getKnowledgeBase(lobbyId),
      store.listKnowledgeSyncJobs(lobbyId),
      store.listMessages(lobbyId),
    ]);
    const hs = store.readHostedState(lobbyId);
    const hits: Array<{ id: string; source: string; title: string; snippet: string; citation: string; updated_at: string }> = [];

    for (const j of jobs) {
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
      const hay = `${m.attachment.file_name} ${m.content}`.toLowerCase();
      if (!q || hay.includes(q)) {
        hits.push({
          id: m.message_id,
          source: 'thread_attachment',
          title: m.attachment.file_name,
          snippet: m.content.slice(0, 220),
          citation: `thread:${m.thread_id || m.room_id || 'general'}#seq:${m.seq}`,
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

  // ── 5. Adaptive Delivery Workflows (Phase 44 Sprint 44.0.4) ──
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
      if (lobby.visibility !== 'public' && !actor.isMember) {
        json({ error: 'workspace membership required', code: actor.role === 'visitor' ? 'AUTH_REQUIRED' : 'ROLE_FORBIDDEN' }, actor.role === 'visitor' ? 401 : 403);
        return true;
      }
      const hs = store.readHostedState(lobbyId);
      json({ ok: true, tracks: Object.values(DELIVERY_TRACKS), workflows: hs.workflows ?? [] });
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
      const created = store.mutateHostedState(lobbyId, (hs) => {
        const wfStore = new DeliveryWorkflowStore({ initialWorkflows: hs.workflows ?? [] });
        const wf = wfStore.createWorkflow({
          title: String(body.title ?? '').trim(),
          track: track as DeliveryTrackId,
          linkedThreadId: typeof body.linked_thread_id === 'string' ? body.linked_thread_id : undefined,
          linkedPhaseId: typeof body.linked_phase_id === 'string' ? body.linked_phase_id : undefined,
          repoSummary: String(body.repo_summary ?? body.title ?? '').trim(),
          affectedPaths: Array.isArray(body.affected_paths) ? body.affected_paths.map(String) : [],
          risks: Array.isArray(body.risks) ? body.risks.map(String) : [],
          verificationCommands: Array.isArray(body.verification_commands) ? body.verification_commands.map(String) : undefined,
          units: Array.isArray(body.units) ? body.units : [],
        });
        hs.workflows = wfStore.listWorkflows();
        return wf;
      });
      await recordEvent(lobbyId, 'task_created', actor.identity || 'member', { workflow_id: created.workflowId, track: created.track });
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
      const hsCurrent = store.readHostedState(lobbyId);
      const wfStore = new DeliveryWorkflowStore({ initialWorkflows: hsCurrent.workflows ?? [] });
      let payload: Record<string, unknown>;
      if (action === 'update-scope') {
        const updated = wfStore.updatePlanScope(wfId, {
          title: typeof body.title === 'string' ? body.title : undefined,
          affectedPaths: Array.isArray(body.affected_paths) ? body.affected_paths.map(String) : undefined,
          verificationCommands: Array.isArray(body.verification_commands) ? body.verification_commands.map(String) : undefined,
          addUnits: Array.isArray(body.add_units) ? body.add_units : undefined,
          reason: typeof body.reason === 'string' ? body.reason : undefined,
        });
        payload = { ok: true, workflow: updated, planApprovalTermsDigest: computeWorkflowPlanApprovalTermsDigest(updated) };
      } else if (action === 'approve-plan') {
        if (!actor.isManager) {
          json({ error: 'owner/admin authorization required to approve delivery plans', code: 'ROLE_FORBIDDEN' }, 403);
          return true;
        }
        const approved = await wfStore.approvePlan(wfId, {
          decisionReceipt: body.decision_receipt,
          trustedPublicKeys: Array.isArray(body.trusted_public_keys) ? body.trusted_public_keys : undefined,
          allowUntrustedSelfSigned: body.allow_untrusted_self_signed === true,
          operatorId: actor.identity || 'owner',
        });
        payload = { ok: true, workflow: approved };
      } else if (action === 'fanout') {
        const resFanout = wfStore.fanOutConstructionUnits(wfId);
        payload = { ok: true, ...resFanout };
      } else if (action === 'complete-unit') {
        const updated = wfStore.markUnitStatus(wfId, String(body.unit_id ?? ''), 'completed');
        payload = { ok: true, workflow: updated };
      } else if (action === 'complete-operations') {
        const updated = wfStore.evaluateOperationsAndProposeRetrospective(wfId, {
          testsPassed: Boolean(body.tests_passed),
          ciGreen: Boolean(body.ci_green),
          prReady: Boolean(body.pr_ready),
          prUrl: typeof body.pr_url === 'string' ? body.pr_url : undefined,
          commitSha: typeof body.commit_sha === 'string' ? body.commit_sha : undefined,
          retrospectiveDraft: typeof body.retrospective_draft === 'string' ? body.retrospective_draft : undefined,
          lessons: Array.isArray(body.lessons) ? body.lessons.map(String) : undefined,
        });
        payload = { ok: true, workflow: updated };
      } else if (action === 'accept-retrospective') {
        if (!actor.isManager) {
          json({ error: 'owner/admin opt-in required to save retrospective into Living Memory', code: 'ROLE_FORBIDDEN' }, 403);
          return true;
        }
        const accepted = wfStore.acceptRetrospectiveProposal(wfId, actor.identity || 'owner');
        store.mutateHostedState(lobbyId, (hs) => {
          hs.memories = hs.memories ?? [];
          hs.memories.unshift({
            id: accepted.proposalId,
            title: accepted.title,
            content: `${accepted.sanitizedSummary}${accepted.lessons.length ? `\n\nLessons:\n- ${accepted.lessons.join('\n- ')}` : ''}`,
            scope: 'workspace',
            tags: ['retrospective', 'adaptive-delivery'],
            pinned: false,
            provenance: 'retrospective',
            revision: 1,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            created_by: actor.identity || 'owner',
          });
          hs.workflows = wfStore.listWorkflows();
        });
        json({ ok: true, retrospective: accepted, savedToLivingMemory: true });
        return true;
      } else {
        json({ error: `Unknown workflow action "${action}"`, code: 'WORKFLOW_INVALID_INPUT' }, 400);
        return true;
      }

      store.mutateHostedState(lobbyId, (hs) => {
        hs.workflows = wfStore.listWorkflows();
      });
      json(payload);
    } catch (err) {
      const code = err instanceof DeliveryWorkflowError ? err.code : 'WORKFLOW_INVALID_INPUT';
      const status = code === 'WORKFLOW_NOT_FOUND' ? 404 : code === 'PLAN_APPROVAL_INVALIDATED_BY_SCOPE_CHANGE' || code === 'PLAN_APPROVAL_REQUIRED' || code === 'OPERATIONS_GATE_BLOCKED' ? 409 : 400;
      json({ error: err instanceof Error ? err.message : String(err), code }, status);
    }
    return true;
  }

  return false;
}
