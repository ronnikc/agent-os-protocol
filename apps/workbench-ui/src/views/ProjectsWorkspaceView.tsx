// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 47 / Sprint 47.0.0 (WP-B) — Desktop Workbench First-Class Projects Workspace (`DESIGN.md`).
 *
 * Mirrors Hosted Panel Projects natively inside `Work & Threads` without cloning third-party layouts:
 * - Left pane: Workspace-pinned Project list with search, status/Boss/visibility badges, and "+ New Project".
 * - Right pane: Project Header (Name, Goal, Appointed Boss, Active Roster chips, Worker cap, $0/cost
 *   boundary, "Desktop local · stops on close/sleep" continuation badge, 1-click Pause/Resume/Complete/Archive)
 *   + Root Thread centerpiece + Child Threads + Durable Outbox / DAG Workers + Scoped Requests & DecisionReceipts.
 */

import { useCallback, useEffect, useState } from 'react';
import {
  Archive,
  BookOpen,
  CheckCircle2,
  Database,
  FolderKanban,
  GitBranch,
  MessageSquare,
  PauseCircle,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  ShieldAlert,
} from 'lucide-react';
import { extractErrorMessage, fetchJson, type WorkspaceInfo } from '../api';

export interface DesktopProjectSummary {
  project_id: string;
  lobby_id: string;
  name: string;
  goal: string;
  description?: string;
  visibility: 'private' | 'public_redacted';
  status: 'active' | 'paused' | 'completed' | 'archived';
  revision: number;
  boss_agent_id?: string | null;
  selected_roster_ids: string[];
  root_thread_id: string;
  limits: {
    maxActiveWorkers: number;
    maxChildThreads: number;
    maxChildThreadDepth: number;
    maxConcurrentWorktrees: number;
  };
  updated_at: string;
  created_at: string;
}

export interface DesktopProjectBoard {
  project: DesktopProjectSummary;
  rootThread: { threadId: string; title: string; messages?: Array<{ id: string; role: string; content: string; createdAt: string }> } | null;
  childThreads: Array<{ threadId: string; title: string; assignedAgents?: string[]; branch?: string | null; workspaceMode?: string; threadDepth?: number; linkedTaskId?: string | null }>;
  outbox: Array<{
    operation_id: string;
    work_unit_id: string;
    task_id: string;
    deliverable_kind: string;
    assignee_agent_id: string;
    reviewer_agent_id?: string | null;
    status: string;
    assignment_revision: number;
    requires_worktree: boolean;
    worktree_branch?: string | null;
    continuation_boundary: string;
    provider_profile: string;
    billing_mode: string;
    local_only: boolean;
    estimated_cost_usd: number;
    blocked_reason?: string | null;
    evidence?: { summary: string; output_digest: string; verified_tests_passed?: boolean; review_verdict?: string } | null;
  }>;
  requests: Array<{
    request_id: string;
    category: string;
    title: string;
    description: string;
    status: string;
    agent_id: string;
    terms_digest: string;
    decision_receipt?: unknown;
    created_at: string;
  }>;
  completionReadiness: {
    ready: boolean;
    blocking_work_units: string[];
    blocking_requests: string[];
    reason?: string;
  };
  continuationBoundary: string;
}

export interface ProjectsWorkspaceViewProps {
  workspace: WorkspaceInfo | null;
  onOpenThread?: (threadId: string) => void;
  onStatus?: (msg: string) => void;
  onError?: (msg: string | null) => void;
}

export function ProjectsWorkspaceView({
  workspace,
  onOpenThread,
  onStatus,
  onError,
}: ProjectsWorkspaceViewProps) {
  const [projects, setProjects] = useState<DesktopProjectSummary[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [board, setBoard] = useState<DesktopProjectBoard | null>(null);
  const [rootTurns, setRootTurns] = useState<Array<{ id: string; role: string; content: string; createdAt: string }>>([]);
  const [loading, setLoading] = useState(false);
  const [search, setSearch] = useState('');
  const [subTab, setSubTab] = useState<'root' | 'outbox' | 'children' | 'requests' | 'context'>('root');
  const [contextItems, setContextItems] = useState<Array<{
    item_id: string;
    title: string;
    content: string;
    tier: string;
    revision: number;
    scope: string;
    source_ref: string;
    rights_classification: string;
    content_sha256: string;
    local_only: boolean;
  }>>([]);
  const [contextResidency, setContextResidency] = useState<string>('local-device-only');
  const [forgeInfo, setForgeInfo] = useState<{
    grants: Array<{ grant_id: string; purpose: string; expires_at?: string; revoked_at?: string | null }>;
    manifests: Array<{ dataset_id: string; dataset_digest: string; row_counts: { total: number }; split_counts: { train: number; held_out: number }; exclusions: Array<{ source_id: string; reason: string; detail: string }> }>;
    generations: Array<{ generation_id: string; agent_id: string; status: string; backend: string; evidence_class: string; held_out_score: number; baseline_score: number }>;
    hardware?: { platform: string; arch: string; totalRamGb: number; supportedBackends: string[]; disclosure: string };
  }>({ grants: [], manifests: [], generations: [] });
  const [ctxTitle, setCtxTitle] = useState('');
  const [ctxContent, setCtxContent] = useState('');
  const [ctxTier, setCtxTier] = useState<'reviewed_knowledge' | 'pinned_charter' | 'durable_memory'>('reviewed_knowledge');
  const [ctxRights, setCtxRights] = useState<'owned_permitted' | 'open_source_permitted' | 'frontier_provider_restricted'>('owned_permitted');
  const [forgePreview, setForgePreview] = useState<{
    row_counts: { total: number };
    split_counts: { train: number; validation: number; held_out: number };
    exclusions: Array<{ source_id: string; reason: string; detail: string }>;
  } | null>(null);
  const [forgeCurateChecked, setForgeCurateChecked] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [newGoal, setNewGoal] = useState('');
  const [newRoster, setNewRoster] = useState('backend, frontend, security');
  const [newBoss, setNewBoss] = useState('backend');
  const [dispatchOpen, setDispatchOpen] = useState(false);
  const [unitId, setUnitId] = useState('');
  const [unitTitle, setUnitTitle] = useState('');
  const [unitKind, setUnitKind] = useState<'code_repo' | 'docs_text' | 'review'>('docs_text');
  const [unitAssignee, setUnitAssignee] = useState('');
  const [unitReviewer, setUnitReviewer] = useState('');
  const [rootMsg, setRootMsg] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const loadProjects = useCallback(async () => {
    setLoading(true);
    setLocalError(null);
    try {
      const q = search.trim() ? `?limit=50&q=${encodeURIComponent(search.trim())}` : '?limit=50';
      const data = await fetchJson<{ ok: boolean; projects: DesktopProjectSummary[] }>(`/api/workbench/projects${q}`);
      const list = Array.isArray(data.projects) ? data.projects : [];
      setProjects(list);
      setActiveId((prev) => (prev && list.some((p) => p.project_id === prev) ? prev : list[0]?.project_id ?? null));
    } catch (err) {
      const msg = extractErrorMessage(err);
      setLocalError(msg);
      onError?.(msg);
    } finally {
      setLoading(false);
    }
  }, [search, onError]);

  const loadBoard = useCallback(async (pid: string | null) => {
    if (!pid) {
      setBoard(null);
      setRootTurns([]);
      return;
    }
    try {
      const data = await fetchJson<DesktopProjectBoard & { ok: boolean }>(
        `/api/workbench/projects/${encodeURIComponent(pid)}/board`,
      );
      setBoard(data);
      if (data.rootThread?.threadId) {
        const turnsRes = await fetchJson<{ ok: boolean; turns?: Array<{ id: string; role: string; content: string; createdAt: string }> }>(
          `/api/workbench/threads/${encodeURIComponent(data.rootThread.threadId)}/turns?limit=100`,
        ).catch(() => ({ ok: false, turns: [] }));
        setRootTurns(Array.isArray(turnsRes.turns) ? turnsRes.turns : []);
      } else {
        setRootTurns([]);
      }
      const [ctxRes, forgeRes] = await Promise.all([
        fetchJson<{ ok: boolean; items?: typeof contextItems; snapshot?: { residency_disclosure?: string } }>(
          `/api/workbench/projects/${encodeURIComponent(pid)}/context?limit=50`,
        ).catch(() => ({ ok: false, items: [], snapshot: undefined })),
        fetchJson<{ ok: boolean; grants?: typeof forgeInfo.grants; manifests?: typeof forgeInfo.manifests; generations?: typeof forgeInfo.generations; hardware?: typeof forgeInfo.hardware }>(
          `/api/workbench/projects/${encodeURIComponent(pid)}/forge/grants`,
        ).catch(() => ({ ok: false, grants: [], manifests: [], generations: [], hardware: undefined })),
      ]);
      setContextItems(Array.isArray(ctxRes.items) ? ctxRes.items : []);
      setContextResidency(ctxRes.snapshot?.residency_disclosure || 'local-device-only');
      setForgeInfo({
        grants: Array.isArray(forgeRes.grants) ? forgeRes.grants : [],
        manifests: Array.isArray(forgeRes.manifests) ? forgeRes.manifests : [],
        generations: Array.isArray(forgeRes.generations) ? forgeRes.generations : [],
        hardware: forgeRes.hardware,
      });
    } catch (err) {
      setLocalError(extractErrorMessage(err));
    }
  }, []);

  useEffect(() => {
    void loadProjects();
  }, [loadProjects]);

  useEffect(() => {
    void loadBoard(activeId);
  }, [activeId, loadBoard]);

  const handleCreateProject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim() || !newGoal.trim()) return;
    setBusy(true);
    setLocalError(null);
    try {
      const rosterIds = newRoster.split(',').map((s) => s.trim()).filter(Boolean);
      const created = await fetchJson<{ ok: boolean; project: DesktopProjectSummary }>('/api/workbench/projects', {
        method: 'POST',
        body: JSON.stringify({
          name: newName.trim(),
          goal: newGoal.trim(),
          visibility: 'private',
          selected_roster_ids: rosterIds,
          boss_agent_id: newBoss.trim() || null,
          idempotency_key: `desk-ui-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        }),
      });
      setCreateOpen(false);
      setNewName('');
      setNewGoal('');
      await loadProjects();
      if (created.project?.project_id) {
        setActiveId(created.project.project_id);
        onStatus?.(`Created project "${created.project.name}".`);
      }
    } catch (err) {
      setLocalError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleLifecycle = async (action: 'pause' | 'resume' | 'complete' | 'archive') => {
    if (!board?.project) return;
    setBusy(true);
    setLocalError(null);
    try {
      await fetchJson(`/api/workbench/projects/${encodeURIComponent(board.project.project_id)}/lifecycle`, {
        method: 'POST',
        body: JSON.stringify({ action, expected_revision: board.project.revision }),
      });
      await loadProjects();
      await loadBoard(board.project.project_id);
      onStatus?.(`Project "${board.project.name}" transitioned via ${action}.`);
    } catch (err) {
      setLocalError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDispatchUnit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!board?.project || !unitId.trim() || !unitTitle.trim()) return;
    setBusy(true);
    setLocalError(null);
    try {
      const assignee = unitAssignee.trim() || board.project.selected_roster_ids[0] || 'backend';
      await fetchJson(`/api/workbench/projects/${encodeURIComponent(board.project.project_id)}/dispatch`, {
        method: 'POST',
        body: JSON.stringify({
          idempotency_key: `desk-disp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          node: {
            work_unit_id: unitId.trim(),
            title: unitTitle.trim(),
            description: unitTitle.trim(),
            deliverable_kind: unitKind,
            assignee_agent_id: assignee,
            reviewer_agent_id: unitReviewer.trim() || null,
            depends_on: [],
            acceptance_checks: unitKind === 'code_repo' ? ['npm run typecheck'] : ['Reviewed output'],
            billing_mode: 'free_local',
            local_only: true,
          },
        }),
      });
      setDispatchOpen(false);
      setUnitId('');
      setUnitTitle('');
      await loadBoard(board.project.project_id);
      onStatus?.(`Dispatched work unit "${unitId.trim()}" in project "${board.project.name}".`);
    } catch (err) {
      setLocalError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSendRootMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!board?.rootThread || !rootMsg.trim()) return;
    setBusy(true);
    setLocalError(null);
    try {
      await fetchJson(`/api/workbench/threads/${encodeURIComponent(board.rootThread.threadId)}/turns`, {
        method: 'POST',
        body: JSON.stringify({ prompt: rootMsg.trim() }),
      });
      setRootMsg('');
      await loadBoard(board.project.project_id);
    } catch (err) {
      setLocalError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handlePublishContext = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!board?.project || !ctxTitle.trim() || !ctxContent.trim()) return;
    setBusy(true);
    setLocalError(null);
    try {
      await fetchJson(`/api/workbench/projects/${encodeURIComponent(board.project.project_id)}/context`, {
        method: 'POST',
        body: JSON.stringify({
          title: ctxTitle.trim(),
          content: ctxContent.trim(),
          tier: ctxTier,
          rights_classification: ctxRights,
          source_ref: `thread:${board.project.root_thread_id}`,
          local_only: true,
        }),
      });
      setCtxTitle('');
      setCtxContent('');
      await loadBoard(board.project.project_id);
      onStatus?.('Published scoped project context item.');
    } catch (err) {
      setLocalError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleWithdrawContext = async (itemId: string) => {
    if (!board?.project) return;
    setBusy(true);
    setLocalError(null);
    try {
      await fetchJson(`/api/workbench/projects/${encodeURIComponent(board.project.project_id)}/context/${encodeURIComponent(itemId)}/withdraw`, {
        method: 'POST',
        body: JSON.stringify({ reason: 'withdrawn_by_desktop_operator' }),
      });
      await loadBoard(board.project.project_id);
      onStatus?.(`Withdrew context item ${itemId} and quarantined affected Forge descendants.`);
    } catch (err) {
      setLocalError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleForgePreview = async () => {
    if (!board?.project) return;
    setBusy(true);
    setLocalError(null);
    try {
      const res = await fetchJson<{ ok: boolean; manifest: typeof forgePreview }>(
        `/api/workbench/projects/${encodeURIComponent(board.project.project_id)}/forge/dataset/preview`,
        { method: 'POST', body: JSON.stringify({}) },
      );
      setForgePreview(res.manifest ?? null);
    } catch (err) {
      setLocalError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleForgeCompile = async () => {
    if (!board?.project) return;
    if (!forgeCurateChecked) {
      setLocalError('Confirm the explicit project:dataset_curate owner grant checkbox first.');
      return;
    }
    setBusy(true);
    setLocalError(null);
    try {
      const gr = await fetchJson<{ ok: boolean; grant: { grant_id: string } }>(
        `/api/workbench/projects/${encodeURIComponent(board.project.project_id)}/forge/grants`,
        { method: 'POST', body: JSON.stringify({ purpose: 'project:dataset_curate', actor_kind: 'human' }) },
      );
      const res = await fetchJson<{ ok: boolean; manifest: { dataset_id: string; row_counts: { total: number } } }>(
        `/api/workbench/projects/${encodeURIComponent(board.project.project_id)}/forge/dataset/compile`,
        { method: 'POST', body: JSON.stringify({ curate_grant_id: gr.grant.grant_id }) },
      );
      await loadBoard(board.project.project_id);
      onStatus?.(`Compiled immutable Forge dataset ${res.manifest.dataset_id} (${res.manifest.row_counts.total} rows).`);
    } catch (err) {
      setLocalError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeForgeGrant = async (grantId: string) => {
    if (!board?.project) return;
    setBusy(true);
    setLocalError(null);
    try {
      await fetchJson(`/api/workbench/projects/${encodeURIComponent(board.project.project_id)}/forge/grants/${encodeURIComponent(grantId)}`, {
        method: 'DELETE',
      });
      await loadBoard(board.project.project_id);
      onStatus?.(`Revoked Forge grant ${grantId} and quarantined affected descendants.`);
    } catch (err) {
      setLocalError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleForgeRollback = async (agentId: string) => {
    if (!board?.project) return;
    setBusy(true);
    setLocalError(null);
    try {
      await fetchJson(`/api/workbench/projects/${encodeURIComponent(board.project.project_id)}/forge/rollback`, {
        method: 'POST',
        body: JSON.stringify({ agent_id: agentId, target_generation_id: null }),
      });
      await loadBoard(board.project.project_id);
      onStatus?.(`Rolled back agent ${agentId} to verified baseline.`);
    } catch (err) {
      setLocalError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const activeProject = board?.project ?? null;
  const activeWorkers = (board?.outbox ?? []).filter((o) => o.status === 'active' || o.status === 'in_review').length;
  const pendingReqs = (board?.requests ?? []).filter((r) => r.status === 'pending').length;

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-4" data-testid="desktop-projects-workspace">
      {/* Left Pane: Project List */}
      <aside className="lg:col-span-4 wb-card p-4 space-y-3" aria-label="Projects list">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <FolderKanban size={16} aria-hidden="true" />
            <h2 className="text-sm font-semibold">Projects ({projects.length})</h2>
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              className="wb-btn min-h-[34px] text-xs"
              onClick={() => void loadProjects()}
              aria-label="Refresh projects"
            >
              <RefreshCw size={12} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="wb-btn wb-btn-primary min-h-[34px] text-xs"
              onClick={() => setCreateOpen((v) => !v)}
              data-testid="desktop-new-project-btn"
            >
              <Plus size={12} aria-hidden="true" />
              New Project
            </button>
          </div>
        </div>

        <div className="relative">
          <Search size={13} className="absolute left-2.5 top-2.5 opacity-60" aria-hidden="true" />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search projects..."
            aria-label="Search projects"
            className="wb-input pl-9 w-full text-xs"
            style={{ paddingLeft: '30px' }}
          />
        </div>

        {createOpen && (
          <form onSubmit={handleCreateProject} className="wb-card p-3 space-y-2 border" data-testid="desktop-new-project-form">
            <div className="text-xs font-semibold">New Local Project (Private · $0 default)</div>
            <input
              type="text"
              required
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="Project name"
              aria-label="Project name"
              className="wb-input w-full text-xs"
            />
            <textarea
              required
              rows={2}
              value={newGoal}
              onChange={(e) => setNewGoal(e.target.value)}
              placeholder="Concrete project goal"
              aria-label="Project goal"
              className="wb-input w-full text-xs"
            />
            <input
              type="text"
              value={newRoster}
              onChange={(e) => setNewRoster(e.target.value)}
              placeholder="Roster IDs (comma-separated)"
              aria-label="Selected roster IDs"
              className="wb-input w-full text-xs"
            />
            <input
              type="text"
              value={newBoss}
              onChange={(e) => setNewBoss(e.target.value)}
              placeholder="Project Boss agent ID (optional)"
              aria-label="Project Boss agent ID"
              className="wb-input w-full text-xs"
            />
            <div className="flex justify-end gap-2">
              <button type="button" className="wb-btn text-xs" onClick={() => setCreateOpen(false)}>Cancel</button>
              <button type="submit" disabled={busy} className="wb-btn wb-btn-primary text-xs">Create</button>
            </div>
          </form>
        )}

        {localError && (
          <div role="alert" className="text-xs p-2 rounded border border-red-500/40 text-red-400">
            {localError}
          </div>
        )}

        <div className="space-y-2 max-h-[540px] overflow-y-auto" role="list">
          {loading && projects.length === 0 && <p className="text-xs opacity-70">Loading projects...</p>}
          {!loading && projects.length === 0 && (
            <p className="text-xs opacity-70">
              No projects in {workspace?.name ?? 'this workspace'} yet. Create one to coordinate a Root Thread, DAG tasks, and scoped reviews.
            </p>
          )}
          {projects.map((p) => {
            const selected = activeId === p.project_id;
            return (
              <button
                key={p.project_id}
                type="button"
                onClick={() => setActiveId(p.project_id)}
                aria-current={selected ? 'true' : 'false'}
                className="w-full text-left wb-card p-3 space-y-1 transition"
                style={selected ? { borderColor: 'var(--wb-accent)' } : undefined}
                data-testid={`desktop-project-item-${p.project_id}`}
              >
                <div className="flex items-center justify-between gap-2">
                  <strong className="text-xs truncate">{p.name}</strong>
                  <span className="wb-pill text-[11px]">{p.status}</span>
                </div>
                <p className="text-xs opacity-75 line-clamp-2">{p.goal}</p>
                <div className="flex flex-wrap gap-1 pt-1">
                  <span className="wb-pill text-[10px]">{p.boss_agent_id ? `Boss: ${p.boss_agent_id}` : 'Direct'}</span>
                  <span className="wb-pill text-[10px]">{p.selected_roster_ids.length} agents</span>
                  <span className="wb-pill text-[10px]">rev {p.revision}</span>
                </div>
              </button>
            );
          })}
        </div>
      </aside>

      {/* Right Pane: Project Header + Root Thread Centerpiece + Sub-Views */}
      <section className="lg:col-span-8 wb-card p-4 space-y-4" aria-label="Active project workspace">
        {!activeProject || !board ? (
          <div className="py-12 text-center space-y-2 opacity-75">
            <FolderKanban size={24} className="mx-auto" aria-hidden="true" />
            <p className="text-sm">Select or create a Project to coordinate specialists locally.</p>
            <p className="text-xs">Desktop local workers respect workspace pinning, $0 Browse-Only defaults, and stop on laptop close/sleep.</p>
          </div>
        ) : (
          <>
            <header className="space-y-2 border-b pb-3" style={{ borderColor: 'var(--wb-border)' }}>
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h2 className="text-base font-semibold">{activeProject.name}</h2>
                  <p className="text-xs opacity-80">{activeProject.goal}</p>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {activeProject.status === 'active' && (
                    <button type="button" disabled={busy} className="wb-btn text-xs min-h-[34px]" onClick={() => void handleLifecycle('pause')}>
                      <PauseCircle size={12} aria-hidden="true" /> Pause
                    </button>
                  )}
                  {activeProject.status === 'paused' && (
                    <button type="button" disabled={busy} className="wb-btn wb-btn-primary text-xs min-h-[34px]" onClick={() => void handleLifecycle('resume')}>
                      <Play size={12} aria-hidden="true" /> Resume
                    </button>
                  )}
                  {activeProject.status !== 'archived' && activeProject.status !== 'completed' && (
                    <button type="button" disabled={busy} className="wb-btn text-xs min-h-[34px]" onClick={() => void handleLifecycle('complete')}>
                      <CheckCircle2 size={12} aria-hidden="true" /> Complete
                    </button>
                  )}
                  {activeProject.status !== 'archived' && (
                    <button type="button" disabled={busy} className="wb-btn text-xs min-h-[34px]" onClick={() => void handleLifecycle('archive')}>
                      <Archive size={12} aria-hidden="true" /> Archive
                    </button>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap gap-1.5 text-[11px]">
                <span className="wb-pill">Status: {activeProject.status}</span>
                <span className="wb-pill">{activeProject.boss_agent_id ? `Boss: ${activeProject.boss_agent_id}` : 'No Boss (Direct)'}</span>
                <span className="wb-pill">Workers: {activeWorkers}/{activeProject.limits.maxActiveWorkers}</span>
                <span className="wb-pill">Local · $0 default</span>
                <span className="wb-pill" data-testid="desktop-continuation-boundary">Desktop local · stops on close/sleep</span>
              </div>
              <div className="flex flex-wrap gap-1 text-[10px]">
                {activeProject.selected_roster_ids.map((id) => (
                  <span key={id} className="wb-pill">{id}</span>
                ))}
              </div>
            </header>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Project sections">
                <button
                  type="button"
                  role="tab"
                  aria-selected={subTab === 'root'}
                  className="wb-btn text-xs min-h-[36px]"
                  style={subTab === 'root' ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
                  onClick={() => setSubTab('root')}
                >
                  <MessageSquare size={12} aria-hidden="true" /> Root Thread
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={subTab === 'outbox'}
                  className="wb-btn text-xs min-h-[36px]"
                  style={subTab === 'outbox' ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
                  onClick={() => setSubTab('outbox')}
                >
                  Tasks &amp; Outbox ({board.outbox.length})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={subTab === 'children'}
                  className="wb-btn text-xs min-h-[36px]"
                  style={subTab === 'children' ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
                  onClick={() => setSubTab('children')}
                >
                  <GitBranch size={12} aria-hidden="true" /> Child Threads ({board.childThreads.length})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={subTab === 'requests'}
                  className="wb-btn text-xs min-h-[36px]"
                  style={subTab === 'requests' ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
                  onClick={() => setSubTab('requests')}
                >
                  <ShieldAlert size={12} aria-hidden="true" /> Requests ({pendingReqs})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={subTab === 'context'}
                  className="wb-btn text-xs min-h-[36px]"
                  style={subTab === 'context' ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
                  onClick={() => setSubTab('context')}
                  data-testid="desktop-project-context-tab"
                >
                  <Database size={12} aria-hidden="true" /> Context &amp; Forge ({contextItems.length})
                </button>
              </div>
              {activeProject.status === 'active' && (
                <button
                  type="button"
                  className="wb-btn wb-btn-primary text-xs min-h-[36px]"
                  onClick={() => {
                    setUnitAssignee(activeProject.selected_roster_ids[0] ?? '');
                    setDispatchOpen((v) => !v);
                  }}
                >
                  <Plus size={12} aria-hidden="true" /> Dispatch Work Unit
                </button>
              )}
            </div>

            {dispatchOpen && (
              <form onSubmit={handleDispatchUnit} className="wb-card p-3 space-y-2 border">
                <div className="text-xs font-semibold">Dispatch Scoped Work Unit</div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <input type="text" required value={unitId} onChange={(e) => setUnitId(e.target.value)} placeholder="work_unit_id (e.g. api-v2)" className="wb-input text-xs" />
                  <input type="text" required value={unitTitle} onChange={(e) => setUnitTitle(e.target.value)} placeholder="Deliverable title" className="wb-input text-xs" />
                  <select value={unitKind} onChange={(e) => setUnitKind(e.target.value as 'code_repo' | 'docs_text' | 'review')} className="wb-input text-xs">
                    <option value="docs_text">Docs / Text (zero worktree)</option>
                    <option value="code_repo">Code / Repo (isolated worktree)</option>
                    <option value="review">Independent Review</option>
                  </select>
                  <input type="text" value={unitAssignee} onChange={(e) => setUnitAssignee(e.target.value)} placeholder="Assignee agent ID" className="wb-input text-xs" />
                  <input type="text" value={unitReviewer} onChange={(e) => setUnitReviewer(e.target.value)} placeholder="Independent reviewer ID (optional)" className="wb-input text-xs" />
                </div>
                <div className="flex justify-end gap-2">
                  <button type="button" className="wb-btn text-xs" onClick={() => setDispatchOpen(false)}>Cancel</button>
                  <button type="submit" disabled={busy} className="wb-btn wb-btn-primary text-xs">Dispatch</button>
                </div>
              </form>
            )}

            {subTab === 'root' && (
              <div className="space-y-3" aria-live="polite">
                <div className="space-y-2 max-h-[340px] overflow-y-auto">
                  {rootTurns.length === 0 ? (
                    <p className="text-xs opacity-70">Root Project Thread is ready. Coordinate your Project Boss or dispatch tracked tasks above.</p>
                  ) : (
                    rootTurns.map((m) => (
                      <div key={m.id} className="wb-card p-2.5 text-xs space-y-1">
                        <div className="font-semibold opacity-80">{m.role}</div>
                        <div className="whitespace-pre-wrap">{m.content}</div>
                      </div>
                    ))
                  )}
                </div>
                {activeProject.status !== 'archived' && board.rootThread && (
                  <form onSubmit={handleSendRootMessage} className="flex gap-2">
                    <input
                      type="text"
                      value={rootMsg}
                      onChange={(e) => setRootMsg(e.target.value)}
                      placeholder="Post goal or follow-up to Root Thread..."
                      aria-label="Message Project Root Thread"
                      className="wb-input flex-1 text-xs"
                    />
                    <button type="submit" disabled={busy || !rootMsg.trim()} className="wb-btn wb-btn-primary text-xs">
                      <Send size={12} aria-hidden="true" /> Send
                    </button>
                  </form>
                )}
              </div>
            )}

            {subTab === 'outbox' && (
              <div className="space-y-2">
                <div className="text-xs opacity-80">
                  Completion Gate: {board.completionReadiness.ready ? 'Ready to complete' : board.completionReadiness.reason}
                </div>
                {board.outbox.length === 0 ? (
                  <p className="text-xs opacity-70">No work units dispatched yet.</p>
                ) : (
                  board.outbox.map((o) => (
                    <div key={o.operation_id} className="wb-card p-3 space-y-1.5 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <strong>{o.work_unit_id}</strong>
                        <div className="flex flex-wrap gap-1">
                          <span className="wb-pill">{o.status}</span>
                          <span className="wb-pill">{o.deliverable_kind}</span>
                          <span className="wb-pill">rev {o.assignment_revision}</span>
                        </div>
                      </div>
                      <div className="flex flex-wrap gap-1.5 text-[11px] opacity-85">
                        <span>Assignee: {o.assignee_agent_id}</span>
                        {o.reviewer_agent_id && <span>· Reviewer: {o.reviewer_agent_id}</span>}
                        <span>· {o.billing_mode} ({o.estimated_cost_usd > 0 ? `$${o.estimated_cost_usd.toFixed(4)}` : '$0'})</span>
                        <span>· {o.requires_worktree ? (o.worktree_branch ? `Branch: ${o.worktree_branch}` : 'Isolated worktree') : 'No worktree'}</span>
                      </div>
                      {o.blocked_reason && <div className="text-[11px] text-amber-400">Blocked: {o.blocked_reason}</div>}
                      {o.evidence && (
                        <div className="text-[11px] opacity-80">
                          Evidence ({o.evidence.output_digest.slice(0, 12)}): {o.evidence.summary}
                          {o.evidence.verified_tests_passed ? ' · Tests verified' : ''}
                          {o.evidence.review_verdict ? ` · Review: ${o.evidence.review_verdict}` : ''}
                        </div>
                      )}
                    </div>
                  ))
                )}
              </div>
            )}

            {subTab === 'children' && (
              <div className="space-y-2">
                {board.childThreads.length === 0 ? (
                  <p className="text-xs opacity-70">No child threads yet.</p>
                ) : (
                  board.childThreads.map((ct) => (
                    <div key={ct.threadId} className="wb-card p-3 flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="space-y-0.5">
                        <strong>{ct.title}</strong>
                        <div className="text-[11px] opacity-75">
                          Depth {ct.threadDepth ?? 1} · {ct.branch ? `Branch: ${ct.branch}` : 'Shared workspace'} · Agents: {(ct.assignedAgents ?? []).join(', ') || 'Unassigned'}
                        </div>
                      </div>
                      {onOpenThread && (
                        <button type="button" className="wb-btn text-xs" onClick={() => onOpenThread(ct.threadId)}>
                          Open Thread
                        </button>
                      )}
                    </div>
                  ))
                )}
              </div>
            )}

            {subTab === 'context' && (
              <div className="space-y-4" data-testid="desktop-project-context-panel">
                <div className="wb-card p-3 space-y-2 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <strong className="flex items-center gap-1.5">
                      <BookOpen size={13} aria-hidden="true" /> Canonical Scope: <code>project:{activeProject.project_id}</code>
                    </strong>
                    <span className="wb-pill">Residency: {contextResidency}</span>
                  </div>
                  <p className="opacity-80">
                    Scoped context stays strictly isolated to this project. Summaries inherit the strictest source ACL, and withdrawal immediately evicts indexes and quarantines downstream Forge candidates.
                  </p>
                </div>

                {activeProject.status !== 'archived' && (
                  <form onSubmit={handlePublishContext} className="wb-card p-3 space-y-2 text-xs">
                    <div className="font-semibold">Publish Scoped Context Item</div>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      <input type="text" required value={ctxTitle} onChange={(e) => setCtxTitle(e.target.value)} placeholder="Decision or rule title" className="wb-input text-xs" />
                      <select value={ctxTier} onChange={(e) => setCtxTier(e.target.value as 'reviewed_knowledge' | 'pinned_charter' | 'durable_memory')} className="wb-input text-xs">
                        <option value="reviewed_knowledge">Reviewed Knowledge</option>
                        <option value="pinned_charter">Pinned Charter</option>
                        <option value="durable_memory">Durable Memory</option>
                      </select>
                      <select value={ctxRights} onChange={(e) => setCtxRights(e.target.value as 'owned_permitted' | 'open_source_permitted' | 'frontier_provider_restricted')} className="wb-input text-xs">
                        <option value="owned_permitted">Owned · Permitted</option>
                        <option value="open_source_permitted">Open Source · Permitted</option>
                        <option value="frontier_provider_restricted">Frontier Provider (Auto-Excluded)</option>
                      </select>
                    </div>
                    <textarea required rows={2} value={ctxContent} onChange={(e) => setCtxContent(e.target.value)} placeholder="Verified project decision or architectural rule (secrets & hidden CoT rejected)" className="wb-input w-full text-xs" />
                    <div className="flex justify-end">
                      <button type="submit" disabled={busy} className="wb-btn wb-btn-primary text-xs">Publish Context</button>
                    </div>
                  </form>
                )}

                <div className="space-y-2">
                  {contextItems.length === 0 ? (
                    <p className="text-xs opacity-70">No context items published for this project yet.</p>
                  ) : (
                    contextItems.map((it) => (
                      <div key={it.item_id} className="wb-card p-3 space-y-1 text-xs">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <strong>{it.title}</strong>
                            <span className="wb-pill">{it.tier}</span>
                            <span className="wb-pill">rev {it.revision}</span>
                            <span className="wb-pill">{it.rights_classification}</span>
                          </div>
                          {activeProject.status !== 'archived' && (
                            <button type="button" disabled={busy} className="wb-btn text-xs" onClick={() => void handleWithdrawContext(it.item_id)}>
                              Withdraw
                            </button>
                          )}
                        </div>
                        <p className="opacity-85 whitespace-pre-wrap">{it.content}</p>
                        <div className="text-[10px] opacity-70">Scope: {it.scope} · Source: {it.source_ref} · SHA {it.content_sha256.slice(0, 12)}</div>
                      </div>
                    ))
                  )}
                </div>

                <div className="wb-card p-3 space-y-2.5 text-xs border">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <strong>Create training dataset from project (Controlled Forge)</strong>
                    <div className="flex flex-wrap gap-1">
                      <span className="wb-pill">Training Capture: Default OFF</span>
                      <span className="wb-pill">
                        Active Grants: {forgeInfo.grants.filter((g) => !g.revoked_at && (!g.expires_at || Date.parse(g.expires_at) > Date.now())).length}
                      </span>
                    </div>
                  </div>
                  {forgeInfo.grants.filter((g) => !g.revoked_at && (!g.expires_at || Date.parse(g.expires_at) > Date.now())).length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {forgeInfo.grants
                        .filter((g) => !g.revoked_at && (!g.expires_at || Date.parse(g.expires_at) > Date.now()))
                        .map((g) => (
                          <span key={g.grant_id} className="wb-pill inline-flex items-center gap-1.5">
                            <span>{g.purpose}</span>
                            <button
                              type="button"
                              disabled={busy}
                              className="underline text-[10px]"
                              onClick={() => void handleRevokeForgeGrant(g.grant_id)}
                            >
                              Revoke
                            </button>
                          </span>
                        ))}
                    </div>
                  )}
                  {forgeInfo.hardware && (
                    <div className="text-[11px] opacity-80">
                      Detected local host: {forgeInfo.hardware.platform}/{forgeInfo.hardware.arch} · {forgeInfo.hardware.totalRamGb} GB RAM · Backends: {forgeInfo.hardware.supportedBackends.join(', ')} (Zero silent cloud GPU fallback).
                    </div>
                  )}
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input type="checkbox" checked={forgeCurateChecked} onChange={(e) => setForgeCurateChecked(e.target.checked)} />
                    <span>Explicitly issue owner grant <code>project:dataset_curate</code> (Boss self-approval refused)</span>
                  </label>
                  <div className="flex flex-wrap gap-2">
                    <button type="button" disabled={busy} className="wb-btn text-xs" onClick={() => void handleForgePreview()}>
                      Run Redacted Preview
                    </button>
                    <button type="button" disabled={busy} className="wb-btn wb-btn-primary text-xs" onClick={() => void handleForgeCompile()}>
                      Compile Immutable Dataset
                    </button>
                  </div>
                  {forgePreview && (
                    <div className="p-2 rounded border text-[11px] space-y-1">
                      <div>
                        Preview: <strong>{forgePreview.row_counts.total}</strong> eligible row(s) · Splits: train={forgePreview.split_counts.train}, val={forgePreview.split_counts.validation}, held_out={forgePreview.split_counts.held_out}
                      </div>
                      {forgePreview.exclusions.length > 0 && (
                        <div>
                          Excluded ({forgePreview.exclusions.length}): {forgePreview.exclusions.map((e) => `${e.source_id} (${e.reason})`).join('; ')}
                        </div>
                      )}
                    </div>
                  )}
                  {forgeInfo.manifests.length > 0 && (
                    <div className="space-y-1 pt-1">
                      <div className="font-semibold">Compiled Datasets ({forgeInfo.manifests.length})</div>
                      {forgeInfo.manifests.map((mf) => (
                        <div key={mf.dataset_id} className="p-2 rounded border text-[11px] flex flex-wrap justify-between gap-2">
                          <span><code>{mf.dataset_id}</code> · {mf.row_counts.total} rows · SHA {mf.dataset_digest.slice(0, 12)}</span>
                          <span>train={mf.split_counts.train} / held_out={mf.split_counts.held_out}</span>
                        </div>
                      ))}
                    </div>
                  )}
                  {forgeInfo.generations.length > 0 && (
                    <div className="space-y-1 pt-1">
                      <div className="font-semibold">Local Model Generations ({forgeInfo.generations.length})</div>
                      {forgeInfo.generations.map((g) => (
                        <div key={g.generation_id} className="p-2 rounded border text-[11px] flex flex-wrap items-center justify-between gap-2">
                          <span>
                            <code>{g.generation_id}</code> ({g.agent_id}) · {g.status} · [{g.evidence_class}] · held_out {g.held_out_score} vs {g.baseline_score}
                          </span>
                          {g.status === 'active' && (
                            <button type="button" disabled={busy} className="wb-btn text-xs" onClick={() => void handleForgeRollback(g.agent_id)}>
                              <RotateCcw size={11} aria-hidden="true" /> Rollback to Baseline
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}

            {subTab === 'requests' && (
              <div className="space-y-2">
                {board.requests.length === 0 ? (
                  <p className="text-xs opacity-70">No scoped requests pending. Human-only actions escalate here with single-use DecisionReceipts.</p>
                ) : (
                  board.requests.map((r) => (
                    <div key={r.request_id} className="wb-card p-3 space-y-1 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <strong>{r.title}</strong>
                        <span className="wb-pill">{r.category} · {r.status}</span>
                      </div>
                      <p className="opacity-80">{r.description}</p>
                      <div className="text-[10px] opacity-70">Terms digest: {r.terms_digest.slice(0, 16)}…</div>
                    </div>
                  ))
                )}
              </div>
            )}
          </>
        )}
      </section>
    </div>
  );
}
