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
  CheckCircle2,
  FolderKanban,
  GitBranch,
  MessageSquare,
  PauseCircle,
  Play,
  Plus,
  RefreshCw,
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
  const [subTab, setSubTab] = useState<'root' | 'outbox' | 'children' | 'requests'>('root');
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
