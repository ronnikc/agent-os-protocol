// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * T3-style 2-pane Thread List + Thread Detail Workspace.
 *
 * Left pane:
 *  - "+ New Thread" button & inline worktree composer
 *  - Filterable vertical Thread List (Shared workspace + all dedicated/shared threads with branch & model badges)
 *
 * Right pane (Thread Detail View):
 *  - Active thread header (title, branch, worktree path, provider/model, permission mode)
 *  - 3 integrated working tabs inside the thread:
 *      1. Conversation & Prompt (persisted per-thread turn log + prompt composer)
 *      2. Terminal (PTY)        (live interactive PTY shell scoped to this thread's exact worktree)
 *      3. Diff & Review         (exact-tree hunk staging, commit & receipt-gated PR publish)
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FileDiff,
  GitBranch,
  MessageSquare,
  Plus,
  RefreshCw,
  Search,
  Send,
  Terminal,
} from 'lucide-react';
import {
  extractErrorMessage,
  fetchJson,
  type DesktopRuntimeProfile,
  type PermissionModeId,
  type ThreadBossMode,
  type WorkbenchThreadSummary,
  type WorkspaceInfo,
  type WorkspaceModeId,
} from '../api';
import { ACTIVE_WORKSPACE_ID, PERMISSION_MODES, threadOptionLabel } from '../workbench-state';
import { PtyAndCompanionPane } from '../components/PtyAndCompanionPane';
import { WorktreeReviewPane } from '../components/WorktreeReviewPane';

interface ThreadTurn {
  id: string;
  threadId: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  provider?: string;
  model?: string;
  createdAt: string;
}

export interface ThreadWorkspaceViewProps {
  workspace: WorkspaceInfo | null;
  threads: WorkbenchThreadSummary[];
  activeThreadId: string;
  activeThread: WorkbenchThreadSummary | null;
  creatingThread: boolean;
  newThreadTitle: string;
  newThreadProvider: string;
  newThreadModel: string;
  newThreadMode: PermissionModeId;
  effectiveNewWorkspace: WorkspaceModeId;
  canUseDedicated: boolean;
  onSelectThread: (threadId: string) => void;
  onNewThreadTitleChange: (val: string) => void;
  onNewThreadProviderChange: (val: string) => void;
  onNewThreadModelChange: (val: string) => void;
  onNewThreadModeChange: (val: PermissionModeId) => void;
  onNewThreadWorkspaceChange: (val: WorkspaceModeId) => void;
  onCreateThread: (e: React.FormEvent) => Promise<void>;
  onStatus: (msg: string) => void;
  onError: (msg: string | null) => void;
  onThreadUpdated: (thread: WorkbenchThreadSummary) => void;
  onRecoverableCount: (n: number) => void;
  onNavigateWorkTab?: (tab: 'sprint' | 'files') => void;
}

const STARTER_PROMPTS = [
  'Inspect modified files in this worktree and summarize changes.',
  'Review current branch diff for regressions and edge cases.',
  'Outline the smallest verification test suite for this thread.',
];

export function ThreadWorkspaceView({
  workspace,
  threads,
  activeThreadId,
  activeThread,
  creatingThread,
  newThreadTitle,
  newThreadProvider,
  newThreadModel,
  newThreadMode,
  effectiveNewWorkspace,
  canUseDedicated,
  onSelectThread,
  onNewThreadTitleChange,
  onNewThreadProviderChange,
  onNewThreadModelChange,
  onNewThreadModeChange,
  onNewThreadWorkspaceChange,
  onCreateThread,
  onStatus,
  onError,
  onThreadUpdated,
  onRecoverableCount,
  onNavigateWorkTab,
}: ThreadWorkspaceViewProps) {
  const [composerOpen, setComposerOpen] = useState(threads.length === 0);
  const [search, setSearch] = useState('');
  const [detailTab, setDetailTab] = useState<'conversation' | 'terminal' | 'diff'>('conversation');
  const [turns, setTurns] = useState<ThreadTurn[]>([]);
  const [loadingTurns, setLoadingTurns] = useState(false);
  const [sendingTurn, setSendingTurn] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const promptInput = drafts[activeThreadId] ?? '';
  const setPromptInput = (text: string) => setDrafts(prev => ({ ...prev, [activeThreadId]: text }));
  const [nextBefore, setNextBefore] = useState<string | null>(null);
  const turnRequest = useRef(0);
  const [turnError, setTurnError] = useState<string | null>(null);
  const [runtimeProfiles, setRuntimeProfiles] = useState<DesktopRuntimeProfile[]>([]);
  const [coordOpen, setCoordOpen] = useState(false);
  const [editBossMode, setEditBossMode] = useState<ThreadBossMode>('inherit');
  const [editBossAgent, setEditBossAgent] = useState('');
  const [editAgentsCsv, setEditAgentsCsv] = useState('');
  const [editPresetId, setEditPresetId] = useState('');
  const [savingCoord, setSavingCoord] = useState(false);
  const [sandboxOpen, setSandboxOpen] = useState(false);
  const [sandboxData, setSandboxData] = useState<{
    policy?: {
      profile: 'strict' | 'workspace' | 'network-readonly';
      writablePaths: string[];
      deniedReadPaths: string[];
      allowedNetworkDomains: string[];
      networkMode: string;
    };
    explain?: {
      driver: string;
      enforceable: boolean;
      maskedSecrets: string[];
      detail: string;
    };
  } | null>(null);
  const [savingSandbox, setSavingSandbox] = useState(false);
  const [deliveryTrack, setDeliveryTrack] = useState<'express-fix' | 'prototype' | 'feature-bolt' | 'production-release'>('feature-bolt');
  const [deliveryWorkflows, setDeliveryWorkflows] = useState<Array<any>>([]);
  const [creatingWorkflow, setCreatingWorkflow] = useState(false);
  const [showWorkflowDrawer, setShowWorkflowDrawer] = useState(false);
  const [wfScopeDraft, setWfScopeDraft] = useState('');
  const [wfPathsDraft, setWfPathsDraft] = useState('');
  const [wfCmdsDraft, setWfCmdsDraft] = useState('');
  const [wfReceiptDraft, setWfReceiptDraft] = useState('');
  const [wfCommitShaDraft, setWfCommitShaDraft] = useState('');
  const [wfBusyAction, setWfBusyAction] = useState<string | null>(null);

  const loadDeliveryWorkflows = useCallback(async () => {
    try {
      const r = await fetchJson<{ workflows?: any[] }>('/api/workbench/workflows');
      const list = Array.isArray(r.workflows)
        ? [...r.workflows].sort((a, b) => Date.parse(b.updatedAt || b.createdAt || '0') - Date.parse(a.updatedAt || a.createdAt || '0'))
        : [];
      setDeliveryWorkflows(list);
      if (list[0]) {
        setWfPathsDraft((list[0].inception?.affectedPaths || []).join(', '));
        setWfCmdsDraft((list[0].inception?.verificationCommands || []).join(', '));
      }
    } catch {
      /* optional */
    }
  }, []);

  useEffect(() => {
    void loadDeliveryWorkflows();
  }, [activeThreadId, loadDeliveryWorkflows]);

  const handleStartDeliveryWorkflow = async () => {
    setCreatingWorkflow(true);
    try {
      const title = activeThread?.title || workspace?.name || 'Delivery Workflow';
      // Load real repository-grounded brownfield inception preview first (never pass branch name as path!)
      let preview: any = null;
      try {
        const pr = await fetchJson<{ preview?: any }>(
          `/api/workbench/workflows/inception-preview?title=${encodeURIComponent(title)}&track=${encodeURIComponent(deliveryTrack)}`,
        );
        preview = pr.preview ?? null;
      } catch {
        preview = null;
      }
      const r = await fetchJson<{ workflow?: any; planApprovalTermsDigest?: string }>('/api/workbench/workflows', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: `${title} (${deliveryTrack})`,
          track: deliveryTrack,
          linkedThreadId: activeThread?.threadId,
          repoSummary: preview?.repoSummary || `Brownfield delivery workflow on ${deliveryTrack} track.`,
          affectedPaths: preview?.affectedPaths || [],
          risks: preview?.risks || [],
          acceptanceChecks: preview?.acceptanceChecks || [],
          verificationCommands: preview?.verificationCommands || undefined,
          units: preview?.units || [{ title: `Implement ${title}`, scopeSummary: `Scoped execution unit for ${title}` }],
        }),
      });
      if (r.workflow) {
        const enriched = { ...r.workflow, planApprovalTermsDigest: r.planApprovalTermsDigest };
        setDeliveryWorkflows((prev) => [enriched, ...prev]);
        setWfPathsDraft((enriched.inception?.affectedPaths || []).join(', '));
        setWfCmdsDraft((enriched.inception?.verificationCommands || []).join(', '));
        setShowWorkflowDrawer(true);
        onStatus(`Started ${deliveryTrack} workflow "${enriched.title}" (stage: ${enriched.stage}, rev ${enriched.planRevision}).`);
      }
    } catch (err) {
      onError(extractErrorMessage(err));
    } finally {
      setCreatingWorkflow(false);
    }
  };

  const handleDesktopWorkflowAction = async (wf: any, endpointAction: string, body: Record<string, unknown>, successMsg: string) => {
    setWfBusyAction(endpointAction);
    try {
      await fetchJson(`/api/workbench/workflows/${encodeURIComponent(wf.workflowId)}/${endpointAction}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...body, expectedStateRevision: wf.stateRevision }),
      });
      await loadDeliveryWorkflows();
      onError('');
      onStatus(successMsg);
    } catch (err) {
      onError(extractErrorMessage(err));
    } finally {
      setWfBusyAction(null);
    }
  };

  const loadSandboxPolicy = useCallback(async (tid: string) => {
    try {
      const r = await fetchJson<{ policy?: any; explain?: any }>(
        `/api/workbench/threads/${encodeURIComponent(tid)}/sandbox-policy`,
      );
      setSandboxData({ policy: r.policy, explain: r.explain });
    } catch {
      setSandboxData(null);
    }
  }, []);

  useEffect(() => {
    void loadSandboxPolicy(activeThreadId);
  }, [activeThreadId, loadSandboxPolicy]);

  const handleUpdateSandboxProfile = async (profile: 'strict' | 'workspace' | 'network-readonly') => {
    setSavingSandbox(true);
    try {
      const r = await fetchJson<{ policy?: any; explain?: any }>(
        `/api/workbench/threads/${encodeURIComponent(activeThreadId)}/sandbox-policy`,
        {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ profile }),
        },
      );
      setSandboxData({ policy: r.policy, explain: r.explain });
      onStatus(`Updated sandbox policy for thread to "${profile}" (${r.explain?.driver ?? 'os-native'}).`);
    } catch (err) {
      onError(extractErrorMessage(err));
    } finally {
      setSavingSandbox(false);
    }
  };

  useEffect(() => {
    void fetchJson<{ profiles?: DesktopRuntimeProfile[] }>('/api/workbench/runtime-profiles')
      .then((r) => setRuntimeProfiles(Array.isArray(r.profiles) ? r.profiles : []))
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    setCoordOpen(false);
    setEditBossMode(activeThread?.bossMode ?? 'inherit');
    setEditBossAgent(activeThread?.bossAgentId ?? '');
    setEditAgentsCsv((activeThread?.assignedAgents ?? []).join(', '));
    setEditPresetId(activeThread?.teamPreset?.preset_id ?? '');
  }, [activeThread?.threadId, activeThread?.bossMode, activeThread?.bossAgentId, activeThread?.assignedAgents, activeThread?.teamPreset?.preset_id]);

  const handleSaveCoordination = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeThread || activeThread.archived) return;
    setSavingCoord(true);
    try {
      const assignedAgents = editAgentsCsv
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await fetchJson<{ thread?: WorkbenchThreadSummary }>(
        `/api/workbench/threads/${encodeURIComponent(activeThread.threadId)}/coordination`,
        {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            bossMode: editBossMode,
            bossAgentId: editBossMode === 'assigned' ? editBossAgent.trim() : null,
            assignedAgents,
            ...(editPresetId.trim() !== (activeThread.teamPreset?.preset_id ?? '')
              ? { teamPresetId: editPresetId.trim() || null } : {}),
          }),
        },
      );
      if (res.thread) onThreadUpdated(res.thread);
      setCoordOpen(false);
      onStatus(`Updated team & Boss policy (${editBossMode}) for "${activeThread.title}".`);
    } catch (err) {
      onError(extractErrorMessage(err));
    } finally {
      setSavingCoord(false);
    }
  };

  const handleArchiveThread = async () => {
    if (!activeThread || activeThread.archived) return;
    try {
      const res = await fetchJson<{ thread?: WorkbenchThreadSummary }>(
        `/api/workbench/threads/${encodeURIComponent(activeThread.threadId)}/archive`,
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
      );
      if (res.thread) onThreadUpdated(res.thread);
      onStatus(`Archived thread "${activeThread.title}" (audit history preserved).`);
    } catch (err) {
      onError(extractErrorMessage(err));
    }
  };

  const loadTurns = useCallback(async (tid: string, before?: string) => {
    const requestId = ++turnRequest.current;
    setLoadingTurns(true);
    setTurnError(null);
    try {
      const query = new URLSearchParams({ limit: '100' });
      if (before) query.set('before', before);
      const res = await fetchJson<{ turns: ThreadTurn[]; nextBefore?: string | null }>(
        `/api/workbench/threads/${encodeURIComponent(tid)}/turns?${query}`,
      );
      if (requestId !== turnRequest.current) return;
      setTurns(prev => before ? [...res.turns, ...prev] : res.turns);
      setNextBefore(res.nextBefore ?? null);
    } catch (err) {
      if (requestId === turnRequest.current) setTurnError(extractErrorMessage(err));
    } finally {
      if (requestId === turnRequest.current) setLoadingTurns(false);
    }
  }, []);

  useEffect(() => {
    setTurns([]);
    setNextBefore(null);
    setSendingTurn(false);
    void loadTurns(activeThreadId);
    return () => { ++turnRequest.current; };
  }, [activeThreadId, loadTurns]);

  const filteredThreads = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return threads;
    return threads.filter((t) =>
      `${t.title} ${t.branch ?? ''} ${t.provider} ${t.model} ${t.permissionMode}`.toLowerCase().includes(q),
    );
  }, [search, threads]);

  const handleCreateSubmit = async (e: React.FormEvent) => {
    await onCreateThread(e);
    setComposerOpen(false);
    setDetailTab('conversation');
  };

  const handleSendTurn = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = promptInput.trim();
    if (!text || sendingTurn || loadingTurns) return;
    const requestId = ++turnRequest.current;
    setSendingTurn(true);
    setTurnError(null);
    try {
      const res = await fetchJson<{ turns?: ThreadTurn[]; nextBefore?: string | null }>(
        `/api/workbench/threads/${encodeURIComponent(activeThreadId)}/turns`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ prompt: text }),
        },
      );
      if (requestId !== turnRequest.current) return;
      if (Array.isArray(res.turns)) setTurns(res.turns);
      setNextBefore(res.nextBefore ?? null);
      setPromptInput('');
      onStatus(`Saved note in thread "${activeThread?.title ?? 'Shared workspace'}".`);
    } catch (err) {
      if (requestId === turnRequest.current) setTurnError(extractErrorMessage(err));
    } finally {
      if (requestId === turnRequest.current) setSendingTurn(false);
    }
  };

  return (
    <div className="space-y-4" data-testid="work-threads-experience">
      {/* Inline New Thread Composer (collapsible) */}
      {composerOpen && (
        <section className="wb-panel rounded-xl border p-4" data-testid="new-thread-composer">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold">Start a New Coding Thread</h2>
              <p className="wb-muted text-xs">
                Creates an isolated git worktree branch (or uses the shared checkout) and opens it directly in the thread detail view.
              </p>
            </div>
            {threads.length > 0 && (
              <button type="button" className="wb-btn min-h-[34px]" onClick={() => setComposerOpen(false)}>
                Close
              </button>
            )}
          </div>
          <form onSubmit={(e) => void handleCreateSubmit(e)} className="flex flex-wrap items-end gap-2">
            <label className="flex min-w-[200px] flex-1 flex-col gap-1 text-xs">
              <span className="wb-muted text-[11px]">Thread title</span>
              <input
                type="text"
                value={newThreadTitle}
                onChange={(e) => onNewThreadTitleChange(e.target.value)}
                placeholder="Fix auth flow, refactor sidebar, add tests…"
                className="wb-input min-h-[38px]"
              />
            </label>
            <label className="flex flex-col gap-1 text-xs">
              <span className="wb-muted text-[11px]">Runtime / Provider Profile</span>
              <select
                value={newThreadProvider}
                onChange={(e) => onNewThreadProviderChange(e.target.value)}
                className="wb-input min-h-[38px]"
                data-testid="thread-runtime-profile-select"
              >
                <option value="antigravity-agy">antigravity-agy (Google Antigravity · agy/ACP)</option>
                <option value="meta-muse-compatible">meta-muse-compatible (Meta Muse Standard · BYOK)</option>
                <option value="xai-compatible">xai-compatible (xAI / Grok · BYOK)</option>
                <option value="acp">acp (Generic Agent Client Protocol)</option>
                <option value="claude-cli">claude-cli (Claude Code CLI)</option>
                <option value="codex-cli">codex-cli (OpenAI Codex CLI)</option>
                <option value="gemini-cli">gemini-cli (Legacy Gemini CLI)</option>
                <option value="api">api (BYOK Cloud API)</option>
                <option value="local-offline">local-offline ($0 Local LLM)</option>
              </select>
            </label>
            <label className="flex flex-col gap-1 text-xs">
              <span className="wb-muted text-[11px]">Model</span>
              <select
                value={newThreadModel}
                onChange={(e) => onNewThreadModelChange(e.target.value)}
                className="wb-input min-h-[38px]"
                data-testid="thread-model-select"
              >
                <option value="gemini-4-neon">gemini-4-neon (Antigravity)</option>
                <option value="gemini-4-carbon">gemini-4-carbon (Antigravity)</option>
                <option value="gemini-4-hydrogen">gemini-4-hydrogen (Antigravity)</option>
                <option value="muse-wonder-1.0">muse-wonder-1.0 (Meta Muse Standard)</option>
                <option value="muse-spark-1.3">muse-spark-1.3 (Meta Muse Standard)</option>
                <option value="muse-ember-1.1">muse-ember-1.1 (Meta Muse Standard)</option>
                <option value="grok-4">grok-4 (xAI)</option>
                <option value="grok-3">grok-3 (xAI)</option>
                <option value="claude-sonnet-4">claude-sonnet-4</option>
                <option value="gpt-5">gpt-5</option>
                <option value="gemini-2.5-pro">gemini-2.5-pro</option>
                <option value="local-model">local-model</option>
              </select>
            </label>
            <label className="flex flex-col gap-1 text-xs">
              <span className="wb-muted text-[11px]">Mode</span>
              <select
                value={newThreadMode}
                onChange={(e) => onNewThreadModeChange(e.target.value as PermissionModeId)}
                className="wb-input min-h-[38px]"
              >
                {PERMISSION_MODES.map((m) => (
                  <option key={m.id} value={m.id}>{m.label}</option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1 text-xs">
              <span className="wb-muted text-[11px]">Workspace</span>
              <select
                value={effectiveNewWorkspace}
                onChange={(e) => onNewThreadWorkspaceChange(e.target.value as WorkspaceModeId)}
                className="wb-input min-h-[38px]"
              >
                <option value="dedicated" disabled={!canUseDedicated}>Dedicated worktree (own branch)</option>
                <option value="shared">Shared project directory</option>
              </select>
            </label>
            <button
              type="submit"
              className="wb-btn wb-btn-accent min-h-[38px]"
              disabled={creatingThread || !newThreadTitle.trim()}
            >
              <Plus size={13} aria-hidden="true" />
              {creatingThread ? 'Creating…' : 'New Thread'}
            </button>
          </form>
        </section>
      )}

      {/* 2-Pane T3 Layout: Thread List (Left) + Thread Detail Workspace (Right) */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-[256px_minmax(0,1fr)]">
        {/* Left Pane: Thread List View */}
        <aside className="wb-panel flex flex-col rounded-xl border p-3" aria-label="Coding threads list" data-testid="thread-list-pane">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold">Threads ({threads.length + 1})</span>
            <button
              type="button"
              className="wb-btn wb-btn-accent min-h-[34px] px-2.5"
              onClick={() => setComposerOpen((v) => !v)}
              data-testid="toggle-new-thread-btn"
            >
              <Plus size={13} aria-hidden="true" />
              New
            </button>
          </div>

          <div className="relative mt-2.5">
            <Search size={13} className="wb-muted pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2" aria-hidden="true" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter threads…"
              className="wb-input min-h-[34px] w-full"
              style={{ paddingLeft: '1.85rem' }}
              aria-label="Filter threads"
            />
          </div>

          <div className="mt-2.5 max-h-[540px] space-y-1.5 overflow-x-hidden overflow-y-auto" role="listbox" aria-label="Available coding threads">
            <button
              type="button"
              role="option"
              aria-selected={activeThreadId === ACTIVE_WORKSPACE_ID}
              className="wb-btn wb-nav-item w-full min-w-0 flex-col items-start gap-1 overflow-hidden py-2.5"
              style={activeThreadId === ACTIVE_WORKSPACE_ID ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
              onClick={() => onSelectThread(ACTIVE_WORKSPACE_ID)}
              data-testid="thread-item-shared"
            >
              <div className="flex w-full min-w-0 items-center justify-between gap-2">
                <span className="truncate font-semibold">Shared workspace</span>
                <span className="wb-badge shrink-0">Checkout</span>
              </div>
              <span className="wb-muted flex w-full min-w-0 items-center gap-1 font-mono text-[10px]">
                <GitBranch size={10} className="shrink-0" aria-hidden="true" />
                <span className="truncate">{workspace?.branch ?? 'main'}</span>
              </span>
            </button>

            {filteredThreads.map((t) => {
              const selected = activeThreadId === t.threadId;
              return (
                <button
                  key={t.threadId}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className="wb-btn wb-nav-item w-full flex-col items-start gap-1 py-2.5"
                  style={selected ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
                  onClick={() => onSelectThread(t.threadId)}
                  data-testid={`thread-item-${t.threadId}`}
                >
                  <div className="flex w-full items-center justify-between gap-1.5">
                    <span className="truncate font-semibold">{t.title}</span>
                    <span className="wb-badge shrink-0">{t.workspaceMode === 'dedicated' ? 'Worktree' : 'Shared'}</span>
                  </div>
                  <div className="wb-muted flex w-full items-center justify-between gap-1 font-mono text-[10px]">
                    <span className="flex min-w-0 items-center gap-1 truncate">
                      <GitBranch size={10} aria-hidden="true" />
                      <span className="truncate">{t.branch ?? 'shared'}</span>
                    </span>
                    <span className="shrink-0">{t.provider}</span>
                  </div>
                  <div className="wb-muted flex w-full items-center justify-between text-[10px]">
                    <span className="truncate">{t.model} · {t.bossMode === 'assigned' && t.bossAgentId ? `Boss: ${t.bossAgentId}` : t.bossMode === 'none' ? 'Direct' : 'Inherit Boss'}</span>
                    {t.archived && <span className="wb-badge shrink-0">Archived</span>}
                  </div>
                </button>
              );
            })}

            {threads.length === 0 && (
              <p className="wb-muted px-2 py-3 text-center text-[11px]">
                No dedicated worktree threads yet. Click <strong>+ New</strong> above to create one.
              </p>
            )}
          </div>
        </aside>

        {/* Right Pane: Active Thread Detail View */}
        <section className="space-y-3 min-w-0" aria-label="Active thread detail workspace" data-testid="thread-detail-pane">
          {/* Active Thread Header + Sub-View Tabs */}
          <div className="wb-panel rounded-xl border p-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="truncate text-base font-semibold">
                    {activeThread ? activeThread.title : `Shared workspace · ${workspace?.name ?? 'Repository'}`}
                  </h3>
                  <span className="wb-badge">
                    {activeThread ? `${activeThread.provider} · ${activeThread.model}` : 'Project checkout'}
                  </span>
                  {activeThread && <span className="wb-badge">{activeThread.permissionMode}</span>}
                  {activeThread && (
                    <span className="wb-badge" data-testid="desktop-thread-boss-badge">
                      {activeThread.bossMode === 'assigned' && activeThread.bossAgentId
                        ? `Boss: ${activeThread.bossAgentId}`
                        : activeThread.bossMode === 'none'
                          ? 'Direct · No Boss'
                          : 'Inherit Boss'}
                    </span>
                  )}
                  {activeThread?.archived && <span className="wb-badge">Archived · Read-Only</span>}
                  {activeThread && (() => {
                    const prof = runtimeProfiles.find((p) => p.id === activeThread.provider);
                    return prof ? (
                      <>
                        <span className="wb-badge" title={prof.detail} data-testid="desktop-thread-billing-badge">
                          {prof.billing_mode ?? prof.billingMode} · {prof.quota_status ?? prof.status}
                        </span>
                        {prof.data_boundary && (
                          <span className="wb-badge" data-testid="desktop-thread-boundary-badge">
                            {prof.data_boundary}
                          </span>
                        )}
                      </>
                    ) : null;
                  })()}
                </div>
                <p className="wb-muted mt-1 flex flex-wrap items-center gap-2 font-mono text-[11px]">
                  <span className="inline-flex items-center gap-1">
                    <GitBranch size={11} aria-hidden="true" />
                    {activeThread?.branch ?? workspace?.branch ?? 'HEAD'}
                  </span>
                  <span>·</span>
                  <span className="truncate">
                    {(activeThread?.worktreePath ?? workspace?.workspaceDir ?? 'local workspace')
                      .replace(/^[A-Za-z]:\\Users\\[^\\]+\\AppData\\Local\\Temp\\[^\\]+\\/i, '~/workspaces/')
                      .replace(/^[A-Za-z]:\\Users\\[^\\]+\\/i, '~/')
                      .replace(/^\/(?:Users|home)\/[^/]+\//, '~/')
                      .replace(/\\/g, '/')}
                  </span>
                </p>
                {activeThread && (
                  <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px]">
                    <span className="wb-muted">Team:</span>
                    {(activeThread.assignedAgents?.length ?? 0) > 0
                      ? activeThread.assignedAgents!.map((a) => <span key={a} className="wb-badge">{a}</span>)
                      : <span className="wb-muted">Unassigned</span>}
                    {activeThread.teamPreset && (
                      <span className="wb-badge">Preset: {activeThread.teamPreset.preset_name}</span>
                    )}
                  </div>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {onNavigateWorkTab && (
                  <>
                    <button type="button" className="wb-btn min-h-[34px] text-xs" onClick={() => onNavigateWorkTab('sprint')}>
                      Sprint &amp; Gantt
                    </button>
                    <button type="button" className="wb-btn min-h-[34px] text-xs" onClick={() => onNavigateWorkTab('files')}>
                      Files
                    </button>
                  </>
                )}
                {activeThread && !activeThread.archived && (
                  <>
                    <button
                      type="button"
                      className="wb-btn min-h-[34px] text-xs"
                      onClick={() => setCoordOpen((v) => !v)}
                      data-testid="desktop-thread-manage-boss-btn"
                    >
                      Team &amp; Boss
                    </button>
                    <button
                      type="button"
                      className="wb-btn min-h-[34px] text-xs"
                      onClick={() => setSandboxOpen((v) => !v)}
                      data-testid="desktop-thread-sandbox-btn"
                    >
                      Sandbox: {sandboxData?.policy?.profile ?? 'strict'}
                    </button>
                    <button
                      type="button"
                      className="wb-btn min-h-[34px] text-xs"
                      onClick={() => void handleArchiveThread()}
                      data-testid="desktop-thread-archive-btn"
                    >
                      Archive
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="wb-btn min-h-[34px]"
                  onClick={() => void loadTurns(activeThreadId)}
                  disabled={loadingTurns || sendingTurn}
                  title="Refresh thread history"
                >
                  <RefreshCw size={13} className={loadingTurns ? 'animate-spin' : ''} aria-hidden="true" />
                </button>
              </div>
            </div>

            {coordOpen && activeThread && !activeThread.archived && (
              <form onSubmit={(e) => void handleSaveCoordination(e)} className="mt-3 grid grid-cols-1 gap-3 border-t pt-3 sm:grid-cols-2" style={{ borderColor: 'var(--wb-border)' }} data-testid="desktop-thread-coordination-form">
                <label className="flex flex-col gap-1 text-xs">
                  <span className="wb-muted text-[11px]">Boss Mode</span>
                  <select value={editBossMode} onChange={(e) => setEditBossMode(e.target.value as ThreadBossMode)} className="wb-input min-h-[36px] whitespace-nowrap">
                    <option value="inherit">Inherit Workspace Boss</option>
                    <option value="assigned">Assign Thread Boss</option>
                    <option value="none">No Boss (Direct)</option>
                  </select>
                </label>
                {editBossMode === 'assigned' && (
                  <label className="flex flex-col gap-1 text-xs">
                    <span className="wb-muted text-[11px]">Thread Boss Agent</span>
                    <input value={editBossAgent} onChange={(e) => setEditBossAgent(e.target.value)} required placeholder="e.g. frontend" className="wb-input min-h-[36px]" />
                  </label>
                )}
                <label className="flex flex-col gap-1 text-xs">
                  <span className="wb-muted text-[11px]">Assigned Agents (CSV)</span>
                  <input value={editAgentsCsv} onChange={(e) => setEditAgentsCsv(e.target.value)} placeholder="frontend, backend" className="wb-input min-h-[36px]" />
                </label>
                <label className="flex flex-col gap-1 text-xs">
                  <span className="wb-muted text-[11px]">Team Preset ID (optional)</span>
                  <input value={editPresetId} onChange={(e) => setEditPresetId(e.target.value)} placeholder="starter-squad" className="wb-input min-h-[36px]" />
                </label>
                <div className="sm:col-span-2 flex flex-wrap items-center justify-end gap-2 pt-1">
                  <button type="submit" className="wb-btn wb-btn-accent min-h-[36px] whitespace-nowrap" disabled={savingCoord}>
                    {savingCoord ? 'Saving…' : 'Save Team & Boss'}
                  </button>
                  <button type="button" className="wb-btn min-h-[36px] whitespace-nowrap" onClick={() => setCoordOpen(false)}>Cancel</button>
                </div>
              </form>
            )}

            {sandboxOpen && sandboxData?.policy && (
              <div className="mt-3 space-y-2 border-t pt-3 text-xs" style={{ borderColor: 'var(--wb-border)' }} data-testid="desktop-thread-sandbox-card">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <strong className="text-xs">Per-Thread OS Sandbox Policy</strong>
                    <span className="wb-muted ml-2">
                      Driver: <code>{sandboxData.explain?.driver ?? 'os-native'}</code> · {sandboxData.explain?.enforceable ? 'OS-enforced' : 'Fail-closed (strict unavailable)'}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {(['strict', 'workspace', 'network-readonly'] as const).map((prof) => (
                      <button
                        key={prof}
                        type="button"
                        disabled={savingSandbox}
                        className={`wb-btn min-h-[30px] text-[11px] ${sandboxData.policy?.profile === prof ? 'wb-btn-accent' : ''}`}
                        onClick={() => void handleUpdateSandboxProfile(prof)}
                        data-testid={`sandbox-profile-${prof}`}
                      >
                        {prof}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                  <div>
                    <span className="wb-muted block text-[11px]">Writable Paths</span>
                    <span className="font-mono text-[11px]">{sandboxData.policy.writablePaths.length ? sandboxData.policy.writablePaths.join(', ') : '(read-only)'}</span>
                  </div>
                  <div>
                    <span className="wb-muted block text-[11px]">Masked Secrets &amp; Host Stores</span>
                    <span className="font-mono text-[11px]">{sandboxData.policy.deniedReadPaths.slice(0, 6).join(', ')}</span>
                  </div>
                  <div>
                    <span className="wb-muted block text-[11px]">Allowed Network Domains</span>
                    <span className="font-mono text-[11px]">{sandboxData.policy.allowedNetworkDomains.length ? sandboxData.policy.allowedNetworkDomains.join(', ') : '(none — egress denied)'}</span>
                  </div>
                </div>
                {sandboxData.explain?.detail && (
                  <p className="wb-muted text-[11px]">{sandboxData.explain.detail} Operator exceptions can only narrow parent restrictions.</p>
                )}
              </div>
            )}

            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t pt-3 text-xs" style={{ borderColor: 'var(--wb-border)' }} data-testid="desktop-adaptive-delivery-bar">
              <div className="flex flex-wrap items-center gap-2">
                <span className="wb-muted text-[11px]">Delivery Track:</span>
                <select
                  value={deliveryTrack}
                  onChange={(e) => setDeliveryTrack(e.target.value as any)}
                  className="wb-input min-h-[30px] text-xs"
                  aria-label="Adaptive Delivery Track"
                  data-testid="desktop-delivery-track-select"
                >
                  <option value="express-fix">Express Fix</option>
                  <option value="prototype">Prototype</option>
                  <option value="feature-bolt">Feature Bolt</option>
                  <option value="production-release">Production Release</option>
                </select>
                <button
                  type="button"
                  className="wb-btn min-h-[30px] text-xs"
                  disabled={creatingWorkflow}
                  onClick={() => void handleStartDeliveryWorkflow()}
                  data-testid="desktop-start-workflow-btn"
                >
                  {creatingWorkflow ? 'Starting…' : 'Start Delivery Workflow'}
                </button>
              </div>
              {deliveryWorkflows[0] && (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="wb-badge" data-testid="desktop-active-workflow-badge">
                    {deliveryWorkflows[0].track} · {deliveryWorkflows[0].stage} · rev {deliveryWorkflows[0].planRevision} ({deliveryWorkflows[0].planApproval?.status ?? 'pending'})
                  </span>
                  <button
                    type="button"
                    className="wb-btn min-h-[28px] text-[11px]"
                    onClick={() => setShowWorkflowDrawer((v) => !v)}
                    data-testid="desktop-toggle-workflow-drawer-btn"
                  >
                    {showWorkflowDrawer ? 'Hide Workflow Lifecycle' : 'Manage Workflow'}
                  </button>
                </div>
              )}
            </div>

            {showWorkflowDrawer && deliveryWorkflows[0] && (() => {
              const wf = deliveryWorkflows[0];
              const approvalStatus = wf.planApproval?.status ?? 'pending';
              return (
                <div className="mt-2 space-y-2 rounded-lg border p-3 text-xs" style={{ borderColor: 'var(--wb-border)', background: 'var(--wb-surface-2)' }} data-testid="desktop-workflow-lifecycle-panel">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <strong>{wf.title}</strong>
                      <div className="wb-muted text-[11px]">
                        {wf.inception?.repoSummary} · Grounded files: {wf.inception?.repoFilesSampled ?? 0} · Scope paths: {(wf.inception?.affectedPaths || []).join(', ') || 'none'}
                      </div>
                      {wf.planApprovalTermsDigest && (
                        <div className="wb-muted font-mono text-[10px]">terms_digest: {wf.planApprovalTermsDigest}</div>
                      )}
                    </div>
                    {wf.track === 'prototype' && <span className="wb-badge">Non-Production Prototype</span>}
                  </div>
                  {wf.planApproval?.invalidatedReason && (
                    <div role="alert" className="rounded border px-2 py-1 text-[11px]" style={{ borderColor: 'var(--wb-danger)', color: 'var(--wb-danger)' }}>
                      {wf.planApproval.invalidatedReason}
                    </div>
                  )}
                  <div className="grid gap-2 sm:grid-cols-2">
                    <label className="space-y-1">
                      <span className="wb-muted text-[11px]">Affected Paths (comma-separated)</span>
                      <input className="wb-input w-full text-xs" value={wfPathsDraft} onChange={(e) => setWfPathsDraft(e.target.value)} data-testid="desktop-wf-paths-input" />
                    </label>
                    <label className="space-y-1">
                      <span className="wb-muted text-[11px]">Verification Commands (comma-separated)</span>
                      <input className="wb-input w-full text-xs" value={wfCmdsDraft} onChange={(e) => setWfCmdsDraft(e.target.value)} data-testid="desktop-wf-cmds-input" />
                    </label>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <input className="wb-input min-h-[28px] flex-1 text-xs" placeholder="Scope change reason…" value={wfScopeDraft} onChange={(e) => setWfScopeDraft(e.target.value)} data-testid="desktop-wf-scope-reason" />
                    <button
                      type="button"
                      className="wb-btn min-h-[28px] text-[11px]"
                      disabled={wfBusyAction !== null}
                      onClick={() => void handleDesktopWorkflowAction(wf, 'scope', {
                        affectedPaths: wfPathsDraft.split(',').map((s) => s.trim()).filter(Boolean),
                        verificationCommands: wfCmdsDraft.split(',').map((s) => s.trim()).filter(Boolean),
                        reason: wfScopeDraft.trim() || 'Updated scope in Desktop Workbench',
                      }, 'Updated workflow scope revision.')}
                      data-testid="desktop-wf-save-scope-btn"
                    >
                      Save Scope Revision
                    </button>
                  </div>
                  {approvalStatus !== 'approved' && (
                    <div className="space-y-1 border-t pt-2" style={{ borderColor: 'var(--wb-border)' }}>
                      <label className="block space-y-1">
                        <span className="wb-muted text-[11px]">Approve Plan Rev {wf.planRevision} — Signed DecisionReceipt JSON</span>
                        <textarea className="wb-input w-full font-mono text-[11px]" rows={2} value={wfReceiptDraft} onChange={(e) => setWfReceiptDraft(e.target.value)} placeholder='{"payload":{...},"payload_digest":"...","signer":{...},"signature":"..."}' data-testid="desktop-wf-receipt-input" />
                      </label>
                      <button
                        type="button"
                        className="wb-btn wb-btn-primary min-h-[28px] text-[11px]"
                        disabled={wfBusyAction !== null}
                        onClick={() => {
                          try {
                            const parsed = JSON.parse(wfReceiptDraft);
                            void handleDesktopWorkflowAction(wf, 'approve', { decisionReceipt: parsed }, `Approved plan revision ${wf.planRevision}.`);
                          } catch {
                            onError('DecisionReceipt must be valid JSON.');
                          }
                        }}
                        data-testid="desktop-wf-approve-btn"
                      >
                        Verify &amp; Approve Plan
                      </button>
                    </div>
                  )}
                  {approvalStatus === 'approved' && (
                    <div className="space-y-2 border-t pt-2" style={{ borderColor: 'var(--wb-border)' }}>
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          className="wb-btn wb-btn-primary min-h-[28px] text-[11px]"
                          disabled={wfBusyAction !== null}
                          onClick={() => void handleDesktopWorkflowAction(wf, 'fanout', { retryFailedUnits: (wf.units || []).some((u: any) => u.status === 'failed') }, 'Construction fan-out executed.')}
                          data-testid="desktop-wf-fanout-btn"
                        >
                          Dispatch Construction Fan-Out
                        </button>
                        <input className="wb-input min-h-[28px] w-64 font-mono text-[11px]" placeholder="40-char commit SHA (optional=HEAD)" value={wfCommitShaDraft} onChange={(e) => setWfCommitShaDraft(e.target.value)} data-testid="desktop-wf-commit-sha-input" />
                        <button
                          type="button"
                          className="wb-btn min-h-[28px] text-[11px]"
                          disabled={wfBusyAction !== null}
                          onClick={() => void handleDesktopWorkflowAction(wf, 'operations', { ...(wfCommitShaDraft.trim() ? { commitSha: wfCommitShaDraft.trim() } : {}) }, 'Operations Gate evaluated.')}
                          data-testid="desktop-wf-operations-btn"
                        >
                          Evaluate Operations Gate
                        </button>
                      </div>
                      <div className="space-y-1">
                        {(wf.units || []).map((u: any) => (
                          <div key={u.unitId} className="flex flex-wrap items-center justify-between gap-2 rounded border px-2 py-1" style={{ borderColor: 'var(--wb-border)' }} data-testid={`desktop-wf-unit-${u.unitId}`}>
                            <span>
                              <strong>{u.unitId}</strong>: {u.title} · <span className="wb-muted">{u.status}</span>
                              {u.linkedThreadId ? ` · Thread ${u.linkedThreadId}` : ''}
                              {u.worktreeBranch ? ` · ${u.worktreeBranch}` : ''}
                              {u.providerId ? ` · ${u.providerId}` : ''}
                            </span>
                            <div className="flex flex-wrap items-center gap-1">
                              {u.linkedThreadId && (
                                <button type="button" className="wb-btn min-h-[24px] text-[10px]" onClick={() => onSelectThread(u.linkedThreadId)}>
                                  Open Thread
                                </button>
                              )}
                              <button
                                type="button"
                                className="wb-btn min-h-[24px] text-[10px]"
                                disabled={wfBusyAction !== null}
                                onClick={() => void handleDesktopWorkflowAction(wf, 'switch-provider', { unitId: u.unitId, providerId: u.providerId === 'meta-muse-compatible' ? 'xai-compatible' : 'meta-muse-compatible', modelId: u.providerId === 'meta-muse-compatible' ? 'grok-4' : 'muse-spark-1.3' }, `Switched ${u.unitId} provider.`)}
                              >
                                Switch Provider
                              </button>
                              {(u.status === 'dispatched' || u.status === 'in_progress') && (
                                <button
                                  type="button"
                                  className="wb-btn min-h-[24px] text-[10px]"
                                  disabled={wfBusyAction !== null}
                                  onClick={() => void handleDesktopWorkflowAction(wf, 'complete-unit', { unitId: u.unitId }, `Verified completion of ${u.unitId}.`)}
                                >
                                  Complete Unit
                                </button>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                  {wf.retrospective && (
                    <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-2" style={{ borderColor: 'var(--wb-border)' }} data-testid="desktop-wf-retro-card">
                      <div>
                        <strong>{wf.retrospective.title}</strong> ({wf.retrospective.decision} · {wf.retrospective.redactionsApplied ?? 0} redactions)
                        <div className="wb-muted text-[11px]">{wf.retrospective.sanitizedSummary}</div>
                      </div>
                      {wf.retrospective.decision === 'pending' && (
                        <div className="flex items-center gap-2">
                          <button type="button" className="wb-btn wb-btn-primary min-h-[26px] text-[11px]" disabled={wfBusyAction !== null} onClick={() => void handleDesktopWorkflowAction(wf, 'accept-retrospective', {}, 'Sanitized retrospective accepted to Living Memory.')} data-testid="desktop-wf-accept-retro-btn">
                            Accept to Memory
                          </button>
                          <button type="button" className="wb-btn min-h-[26px] text-[11px]" disabled={wfBusyAction !== null} onClick={() => void handleDesktopWorkflowAction(wf, 'reject-retrospective', { reason: 'Rejected in Desktop Workbench' }, 'Retrospective rejected.')} data-testid="desktop-wf-reject-retro-btn">
                            Reject
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })()}

            <div className="mt-3 flex flex-wrap items-center gap-2 border-t pt-3" style={{ borderColor: 'var(--wb-border)' }} role="tablist" aria-label="Thread detail mode">
              <button
                type="button"
                role="tab"
                aria-selected={detailTab === 'conversation'}
                className="wb-btn min-h-[38px]"
                style={detailTab === 'conversation' ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
                onClick={() => setDetailTab('conversation')}
                data-testid="thread-detail-tab-conversation"
              >
                <MessageSquare size={13} aria-hidden="true" />
                Conversation &amp; Prompt ({turns.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={detailTab === 'terminal'}
                className="wb-btn min-h-[38px]"
                style={detailTab === 'terminal' ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
                onClick={() => setDetailTab('terminal')}
                data-testid="thread-detail-tab-terminal"
              >
                <Terminal size={13} aria-hidden="true" />
                Terminal (PTY)
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={detailTab === 'diff'}
                className="wb-btn min-h-[38px]"
                style={detailTab === 'diff' ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
                onClick={() => setDetailTab('diff')}
                data-testid="thread-detail-tab-diff"
              >
                <FileDiff size={13} aria-hidden="true" />
                Diff &amp; Review
              </button>
            </div>
          </div>

          {/* Detail Tab 1: Conversation & Prompt */}
          {detailTab === 'conversation' && (
            <div className="wb-panel rounded-xl border p-4 space-y-3" data-testid="thread-conversation-panel">
              {turnError && <div role="alert" className="wb-alert wb-alert-danger">{turnError}</div>}

              <div className="wb-panel-alt max-h-[360px] min-h-[200px] space-y-2.5 overflow-y-auto rounded-lg border p-3">
                {nextBefore && (
                  <button type="button" className="wb-btn min-h-[36px]" disabled={loadingTurns || sendingTurn}
                    data-testid="thread-load-older" onClick={() => void loadTurns(activeThreadId, nextBefore)}>
                    Load older notes
                  </button>
                )}
                {turns.length === 0 ? (
                  <div className="py-6 text-center space-y-3">
                    <p className="text-xs font-medium">
                      Ready to work in <strong>{activeThread ? threadOptionLabel(activeThread) : 'Shared workspace'}</strong>
                    </p>
                    <p className="wb-muted text-xs">
                      Save a note below without running a model, open <strong>Terminal (PTY)</strong> for an interactive CLI shell inside this worktree, or inspect changes in <strong>Diff &amp; Review</strong>.
                    </p>
                    <div className="flex flex-wrap justify-center gap-1.5 pt-1">
                      {STARTER_PROMPTS.map((sp) => (
                        <button
                          key={sp}
                          type="button"
                          className="wb-btn min-h-[32px] text-[11px]"
                          onClick={() => setPromptInput(sp)}
                        >
                          {sp}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : (
                  turns.map((turn) => (
                    <div
                      key={turn.id}
                      className="wb-panel rounded-lg border p-3 text-xs"
                      style={turn.role === 'user' ? { borderColor: 'var(--wb-accent)' } : undefined}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold">
                          {turn.role === 'user' ? 'You' : turn.role === 'system' ? 'Thread log' : `${turn.provider ?? 'Thread Assistant'}${turn.model ? ` · ${turn.model}` : ''}`}
                        </span>
                        <span className="wb-muted font-mono text-[10px]">
                          {new Date(turn.createdAt).toLocaleTimeString()}
                        </span>
                      </div>
                      <p className="mt-1.5 whitespace-pre-wrap leading-relaxed">{turn.content}</p>
                    </div>
                  ))
                )}
              </div>

              {activeThread?.archived ? (
                <div role="status" className="wb-panel rounded-lg border p-3 text-xs">
                  <strong>Archived thread (read-only audit).</strong> Historical notes and diffs remain preserved; new writes are disabled.
                </div>
              ) : (
                <form onSubmit={(e) => void handleSendTurn(e)} className="space-y-2">
                  <textarea
                    disabled={sendingTurn}
                    value={promptInput}
                    onChange={(e) => setPromptInput(e.target.value)}
                    onKeyDown={(e) => {
                      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && promptInput.trim() && !sendingTurn) {
                        e.preventDefault();
                        void handleSendTurn(e);
                      }
                    }}
                    rows={3}
                    placeholder={`Add a note to "${activeThread?.title ?? 'Shared workspace'}"… (Ctrl+Enter to save)`}
                    className="wb-input w-full text-xs leading-relaxed"
                    data-testid="thread-prompt-input"
                  />
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        className="wb-btn min-h-[36px]"
                        onClick={() => setDetailTab('terminal')}
                      >
                        <Terminal size={13} aria-hidden="true" />
                        Launch Worktree Terminal
                      </button>
                      <button
                        type="button"
                        className="wb-btn min-h-[36px]"
                        onClick={() => setDetailTab('diff')}
                      >
                        <FileDiff size={13} aria-hidden="true" />
                        Inspect Diff
                      </button>
                    </div>
                    <button
                      type="submit"
                      className="wb-btn wb-btn-accent min-h-[38px] px-4"
                      disabled={loadingTurns || sendingTurn || !promptInput.trim()}
                      data-testid="thread-prompt-send-btn"
                    >
                      <Send size={13} aria-hidden="true" />
                      {sendingTurn ? 'Saving…' : 'Save to thread'}
                    </button>
                  </div>
                </form>
              )}
            </div>
          )}

          {/* Detail Tab 2: Live Interactive PTY Terminal scoped to this Thread */}
          {detailTab === 'terminal' && (
            <PtyAndCompanionPane
              threadId={activeThreadId}
              onStatus={onStatus}
              onError={onError}
            />
          )}

          {/* Detail Tab 3: Exact-Tree Diff & Receipt-Gated Publish */}
          {detailTab === 'diff' && (
            <WorktreeReviewPane
              threadId={activeThreadId}
              thread={activeThread}
              onStatus={onStatus}
              onError={onError}
              onThreadUpdated={onThreadUpdated}
              onRecoverableCount={onRecoverableCount}
            />
          )}
        </section>
      </div>
    </div>
  );
}
