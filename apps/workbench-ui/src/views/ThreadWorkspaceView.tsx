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
  listWorkbenchThreadsPage,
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
import { InlineImageMarkupModal, type MarkedScreenshot } from '../components/InlineImageMarkupModal';
import { QuickDictateWidget } from '../components/QuickDictateWidget';
import {
  DesktopArtifactPreviewPane,
  DesktopCollaborationToolbar,
  useDesktopThreadCollaboration,
  type DesktopAttachmentMeta,
} from '../components/ThreadCollaborationAndPreview';

interface ThreadTurn {
  id: string;
  threadId: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  inlineMarkup?: MarkedScreenshot;
  inputSource?: 'voice';
  provider?: string;
  model?: string;
  createdAt: string;
  replyId?: string;
  replyToRequestId?: string;
}

export interface ThreadWorkspaceViewProps {
  workspace: WorkspaceInfo | null;
  threads: WorkbenchThreadSummary[];
  threadsTotal?: number;
  threadsHasMore?: boolean;
  loadingMoreThreads?: boolean;
  onLoadMoreThreads?: () => Promise<void>;
  trayDictation?: { visible: boolean } | null;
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
  threadsTotal,
  threadsHasMore = false,
  loadingMoreThreads = false,
  onLoadMoreThreads,
  activeThreadId, trayDictation,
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
  const [editor, setEditor] = useState<{ threadId: string; source?: string } | null>(null);
  const [screens, setScreens] = useState<Record<string, MarkedScreenshot | undefined>>({});
  const screenshot = screens[activeThreadId];
  const annotate = (source?: string) => {
    setDetailTab('conversation');
    setEditor({ threadId: activeThreadId, source });
  };
  useEffect(() => { setEditor(null); }, [activeThreadId]);
  const [quickDictateVisible, setQuickDictateVisible] = useState(false);
  useEffect(() => {
    if (trayDictation) {
      setQuickDictateVisible(trayDictation.visible);
      if (trayDictation.visible) setDetailTab('conversation');
    }
  }, [trayDictation]);
  const [voiceDrafts, setVoiceDrafts] = useState<Record<string, boolean>>({});
  const [search, setSearch] = useState('');
  const [detailTab, setDetailTab] = useState<'conversation' | 'terminal' | 'diff'>('conversation');
  const [activePreviewAttachment, setActivePreviewAttachment] = useState<DesktopAttachmentMeta | null>(null);
  const collab = useDesktopThreadCollaboration(activeThreadId);
  useEffect(() => {
    setActivePreviewAttachment(null);
  }, [activeThreadId]);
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
  const [sandboxThread, setSandboxThread] = useState<string | null>(null);
  const sandboxOpen = sandboxThread === activeThreadId;
  const sandboxRequest = useRef(0);
  const [sandboxFailed, setSandboxFailed] = useState(false);
  const [sandboxData, setSandboxData] = useState<{
    threadId: string;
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
  const [selectedWorkflowId, setSelectedWorkflowId] = useState<string | null>(null);
  const wfRequestSeq = useRef(0);
  const [creatingWorkflow, setCreatingWorkflow] = useState(false);
  const [showWorkflowDrawer, setShowWorkflowDrawer] = useState(false);
  const [wfScopeDraft, setWfScopeDraft] = useState('');
  const [wfPathsDraft, setWfPathsDraft] = useState('');
  const [wfCmdsDraft, setWfCmdsDraft] = useState('');
  const [wfReceiptDraft, setWfReceiptDraft] = useState('');
  const [wfCommitShaDraft, setWfCommitShaDraft] = useState('');
  const [wfBusyAction, setWfBusyAction] = useState<string | null>(null);

  const [serverSearchItems, setServerSearchItems] = useState<WorkbenchThreadSummary[] | null>(null);
  const [serverSearchTotal, setServerSearchTotal] = useState<number>(0);
  const [serverSearchPage, setServerSearchPage] = useState<number>(1);
  const [serverSearchHasMore, setServerSearchHasMore] = useState<boolean>(false);
  const [searchingThreads, setSearchingThreads] = useState<boolean>(false);
  const searchReqSeq = useRef(0);

  const currentThreadLinkId = activeThread?.threadId ?? null;

  const threadWorkflows = useMemo(
    () => (currentThreadLinkId ? deliveryWorkflows.filter((w) => w.linkedThreadId === currentThreadLinkId) : []),
    [deliveryWorkflows, currentThreadLinkId],
  );
  const workspaceOnlyWorkflows = useMemo(
    () => deliveryWorkflows.filter((w) => !w.linkedThreadId),
    [deliveryWorkflows],
  );
  const selectableWorkflows = useMemo(
    () => (currentThreadLinkId ? [...threadWorkflows, ...workspaceOnlyWorkflows] : workspaceOnlyWorkflows),
    [currentThreadLinkId, threadWorkflows, workspaceOnlyWorkflows],
  );
  const activeWorkflow = useMemo(() => {
    if (selectedWorkflowId) {
      const exact = selectableWorkflows.find((w) => w.workflowId === selectedWorkflowId);
      if (exact) return exact;
    }
    return currentThreadLinkId ? (threadWorkflows[0] ?? null) : (workspaceOnlyWorkflows[0] ?? null);
  }, [selectedWorkflowId, selectableWorkflows, currentThreadLinkId, threadWorkflows, workspaceOnlyWorkflows]);

  const resetWorkflowFormDrafts = useCallback((wf: any | null) => {
    setWfScopeDraft('');
    setWfReceiptDraft('');
    setWfCommitShaDraft('');
    setWfPathsDraft((wf?.inception?.affectedPaths || []).join(', '));
    setWfCmdsDraft((wf?.inception?.verificationCommands || []).join(', '));
  }, []);

  const loadDeliveryWorkflows = useCallback(async (preferredWorkflowId?: string | null) => {
    const reqId = ++wfRequestSeq.current;
    try {
      const r = await fetchJson<{ workflows?: any[] }>('/api/workbench/workflows');
      if (reqId !== wfRequestSeq.current) return;
      const list = Array.isArray(r.workflows)
        ? [...r.workflows].sort((a, b) => Date.parse(b.updatedAt || b.createdAt || '0') - Date.parse(a.updatedAt || a.createdAt || '0'))
        : [];
      setDeliveryWorkflows(list);
      if (preferredWorkflowId !== undefined) {
        setSelectedWorkflowId(preferredWorkflowId);
      }
    } catch {
      /* optional */
    }
  }, []);

  useEffect(() => {
    // Switching threads MUST immediately clear any prior thread's workflow selection and form inputs
    // and invalidate any in-flight workflow fetch so reversed A -> B -> A responses are ignored.
    ++wfRequestSeq.current;
    setSelectedWorkflowId(null);
    resetWorkflowFormDrafts(null);
    void loadDeliveryWorkflows(null);
    return () => {
      ++wfRequestSeq.current;
    };
  }, [activeThreadId, loadDeliveryWorkflows, resetWorkflowFormDrafts]);

  useEffect(() => {
    resetWorkflowFormDrafts(activeWorkflow);
  }, [activeWorkflow?.workflowId, activeWorkflow?.planRevision, resetWorkflowFormDrafts]);

  const handleStartDeliveryWorkflow = async () => {
    setCreatingWorkflow(true);
    const createdForThreadId = activeThread?.threadId;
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
          linkedThreadId: createdForThreadId,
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
        setDeliveryWorkflows((prev) => [enriched, ...prev.filter((w) => w.workflowId !== enriched.workflowId)]);
        setSelectedWorkflowId(enriched.workflowId);
        resetWorkflowFormDrafts(enriched);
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
    if (!wf || !activeWorkflow || activeWorkflow.workflowId !== wf.workflowId) {
      onError('Select a current delivery workflow target before saving, approving, or dispatching.');
      return;
    }
    if (currentThreadLinkId && wf.linkedThreadId && wf.linkedThreadId !== currentThreadLinkId) {
      onError(`Refused workflow action: plan "${wf.workflowId}" belongs to another thread.`);
      return;
    }
    setWfBusyAction(endpointAction);
    try {
      await fetchJson(`/api/workbench/workflows/${encodeURIComponent(wf.workflowId)}/${endpointAction}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...body, expectedStateRevision: wf.stateRevision }),
      });
      await loadDeliveryWorkflows(wf.workflowId);
      onError('');
      onStatus(successMsg);
    } catch (err) {
      onError(extractErrorMessage(err));
    } finally {
      setWfBusyAction(null);
    }
  };

  // The first Windows policy inspection can launch an AppContainer probe.
  // Inspect on demand and never display another thread's policy while loading.
  useEffect(() => {
    const id = ++sandboxRequest.current;
    setSandboxData(null);
    setSandboxFailed(false);
    setSavingSandbox(false);
    if (!sandboxOpen) {
      setSandboxThread(null);
      return;
    }
    const controller = new AbortController();
    void fetchJson<{ policy?: any; explain?: any }>(
      `/api/workbench/threads/${encodeURIComponent(activeThreadId)}/sandbox-policy`,
      { signal: controller.signal },
    ).then(r => {
      if (id !== sandboxRequest.current) return;
      if (!r.policy) setSandboxFailed(true);
      else setSandboxData({ threadId: activeThreadId, policy: r.policy, explain: r.explain });
    }).catch(() => {
      if (id === sandboxRequest.current) setSandboxFailed(true);
    });
    return () => { ++sandboxRequest.current; controller.abort(); };
  }, [activeThreadId, sandboxOpen]);

  const handleUpdateSandboxProfile = async (profile: 'strict' | 'workspace' | 'network-readonly') => {
    const id = ++sandboxRequest.current;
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
      if (id !== sandboxRequest.current) return;
      setSandboxData({ threadId: activeThreadId, policy: r.policy, explain: r.explain });
      onStatus(`Updated sandbox policy for thread to "${profile}" (${r.explain?.driver ?? 'os-native'}).`);
    } catch (err) {
      if (id === sandboxRequest.current) onError(extractErrorMessage(err));
    } finally {
      if (id === sandboxRequest.current) setSavingSandbox(false);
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

  const totalThreadsCount = Math.max(threads.length, threadsTotal ?? threads.length);
  const needsServerSearch = threadsHasMore || totalThreadsCount > threads.length;

  useEffect(() => {
    const q = search.trim();
    if (!q || !needsServerSearch) {
      ++searchReqSeq.current;
      setServerSearchItems(null);
      setServerSearchTotal(0);
      setServerSearchPage(1);
      setServerSearchHasMore(false);
      setSearchingThreads(false);
      return;
    }
    const reqId = ++searchReqSeq.current;
    const controller = new AbortController();
    setSearchingThreads(true);
    const timer = window.setTimeout(() => {
      void listWorkbenchThreadsPage({ page: 1, pageSize: 200, q, signal: controller.signal })
        .then((pageData) => {
          if (reqId !== searchReqSeq.current) return;
          setServerSearchItems(pageData.items);
          setServerSearchTotal(pageData.total);
          setServerSearchPage(pageData.page);
          setServerSearchHasMore(pageData.hasMore);
        })
        .catch(() => {
          if (reqId === searchReqSeq.current) setServerSearchItems(null);
        })
        .finally(() => {
          if (reqId === searchReqSeq.current) setSearchingThreads(false);
        });
    }, 150);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [search, needsServerSearch]);

  const handleLoadMoreSearchResults = async () => {
    const q = search.trim();
    if (!q || searchingThreads || !serverSearchHasMore) return;
    const reqId = ++searchReqSeq.current;
    setSearchingThreads(true);
    try {
      const pageData = await listWorkbenchThreadsPage({ page: serverSearchPage + 1, pageSize: 200, q });
      if (reqId !== searchReqSeq.current) return;
      setServerSearchItems((prev) => {
        const base = prev ?? [];
        const seen = new Set(base.map((t) => t.threadId));
        return [...base, ...pageData.items.filter((i) => !seen.has(i.threadId))];
      });
      setServerSearchTotal(pageData.total);
      setServerSearchPage(pageData.page);
      setServerSearchHasMore(pageData.hasMore);
    } finally {
      if (reqId === searchReqSeq.current) setSearchingThreads(false);
    }
  };

  const filteredThreads = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return threads;
    if (serverSearchItems !== null) return serverSearchItems;
    return threads.filter((t) =>
      `${t.threadId} ${t.title} ${t.branch ?? ''} ${t.provider} ${t.model} ${t.permissionMode}`.toLowerCase().includes(q),
    );
  }, [search, threads, serverSearchItems]);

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
          body: JSON.stringify({ prompt: text, inlineMarkup: screenshot, ...(voiceDrafts[activeThreadId] ? { inputSource: 'voice' } : {}) }),
        },
      );
      if (requestId !== turnRequest.current) return;
      if (Array.isArray(res.turns)) setTurns(res.turns);
      setNextBefore(res.nextBefore ?? null);
      setScreens(prev => ({...prev, [activeThreadId]: undefined}));
      setVoiceDrafts(prev => ({...prev, [activeThreadId]: false}));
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
                  onClick={() => {
                    if (!threads.some((existing) => existing.threadId === t.threadId)) {
                      onThreadUpdated(t);
                    }
                    onSelectThread(t.threadId);
                  }}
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

            {threads.length === 0 && !searchingThreads && (
              <p className="wb-muted px-2 py-3 text-center text-[11px]">
                No dedicated worktree threads yet. Click <strong>+ New</strong> above to create one.
              </p>
            )}

            {searchingThreads && (
              <p className="wb-muted px-2 py-2 text-center text-[11px]" role="status">
                Searching all {totalThreadsCount} threads…
              </p>
            )}

            {!search.trim() && threadsHasMore && onLoadMoreThreads && (
              <button
                type="button"
                className="wb-btn w-full min-h-[34px] justify-center text-xs"
                disabled={loadingMoreThreads}
                onClick={() => void onLoadMoreThreads()}
                data-testid="load-more-threads-btn"
              >
                {loadingMoreThreads
                  ? 'Loading more threads…'
                  : `Load more threads (showing ${threads.length} of ${totalThreadsCount})`}
              </button>
            )}

            {search.trim() && serverSearchHasMore && (
              <button
                type="button"
                className="wb-btn w-full min-h-[34px] justify-center text-xs"
                disabled={searchingThreads}
                onClick={() => void handleLoadMoreSearchResults()}
                data-testid="load-more-search-threads-btn"
              >
                {searchingThreads
                  ? 'Loading more matches…'
                  : `Load more matches (${filteredThreads.length} of ${serverSearchTotal})`}
              </button>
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
                      onClick={() => setSandboxThread(sandboxOpen ? null : activeThreadId)}
                      aria-expanded={sandboxOpen}
                      data-testid="desktop-thread-sandbox-btn"
                    >
                      Sandbox{sandboxOpen && sandboxData?.threadId === activeThreadId && sandboxData.policy ? ' · ' + sandboxData.policy.profile : ''}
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

            {sandboxOpen && (!sandboxData || sandboxData.threadId !== activeThreadId) && (
              <p role="status" className="wb-muted text-xs">
                {sandboxFailed ? 'Sandbox policy unavailable. Reopen to retry.' : 'Checking sandbox policy…'}
              </p>
            )}
            {sandboxOpen && sandboxData?.threadId === activeThreadId && sandboxData.policy && (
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
              {(threadWorkflows.length > 0 || workspaceOnlyWorkflows.length > 0) && (
                <div className="flex flex-wrap items-center gap-2">
                  {(threadWorkflows.length > 1 || workspaceOnlyWorkflows.length > 0) && (
                    <select
                      aria-label="Select Delivery Workflow Plan"
                      className="wb-input min-h-[28px] max-w-[260px] text-[11px]"
                      value={activeWorkflow?.workflowId ?? ''}
                      onChange={(e) => {
                        const nextId = e.target.value || null;
                        setSelectedWorkflowId(nextId);
                        const nextWf = selectableWorkflows.find((w) => w.workflowId === nextId) ?? null;
                        resetWorkflowFormDrafts(nextWf);
                      }}
                      data-testid="desktop-workflow-selector"
                    >
                      {!activeWorkflow && <option value="">No linked plan for this thread</option>}
                      {threadWorkflows.length > 0 && (
                        <optgroup label="Thread Plans">
                          {threadWorkflows.map((w) => (
                            <option key={w.workflowId} value={w.workflowId}>
                              {w.title} (rev {w.planRevision})
                            </option>
                          ))}
                        </optgroup>
                      )}
                      {workspaceOnlyWorkflows.length > 0 && (
                        <optgroup label="Workspace-Only Plans (Unlinked)">
                          {workspaceOnlyWorkflows.map((w) => (
                            <option key={w.workflowId} value={w.workflowId}>
                              [Workspace] {w.title} (rev {w.planRevision})
                            </option>
                          ))}
                        </optgroup>
                      )}
                    </select>
                  )}
                  {activeWorkflow ? (
                    <>
                      <span className="wb-badge" data-testid="desktop-active-workflow-badge">
                        {activeWorkflow.linkedThreadId ? '' : 'Workspace-Only · '}
                        {activeWorkflow.track} · {activeWorkflow.stage} · rev {activeWorkflow.planRevision} ({activeWorkflow.planApproval?.status ?? 'pending'})
                      </span>
                      <button
                        type="button"
                        className="wb-btn min-h-[28px] text-[11px]"
                        onClick={() => setShowWorkflowDrawer((v) => !v)}
                        data-testid="desktop-toggle-workflow-drawer-btn"
                      >
                        {showWorkflowDrawer ? 'Hide Workflow Lifecycle' : 'Manage Workflow'}
                      </button>
                    </>
                  ) : (
                    <span className="wb-muted text-[11px]" data-testid="desktop-no-thread-workflow-note">
                      No delivery workflow linked to this thread yet.
                    </span>
                  )}
                </div>
              )}
            </div>

            {showWorkflowDrawer && activeWorkflow && (() => {
              const wf = activeWorkflow;
              const approvalStatus = wf.planApproval?.status ?? 'pending';
              return (
                <div className="mt-2 space-y-2 rounded-lg border p-3 text-xs" style={{ borderColor: 'var(--wb-border)', background: 'var(--wb-surface-2)' }} data-testid="desktop-workflow-lifecycle-panel" data-workflow-id={wf.workflowId}>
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

              <DesktopCollaborationToolbar
                threadId={activeThreadId}
                isSaved={collab.isSaved}
                notificationMode={collab.notificationMode}
                savedThreads={collab.savedThreads}
                mentions={collab.mentions}
                searchQuery={collab.searchQuery}
                searchHits={collab.searchHits}
                searchTotal={collab.searchTotal}
                attachments={collab.attachments}
                activeAttachmentId={activePreviewAttachment?.attachment_id ?? null}
                onToggleSaved={() => void collab.toggleSaved().catch((err) => onError(extractErrorMessage(err)))}
                onChangeNotificationMode={(mode) => void collab.updateNotificationMode(mode).catch((err) => onError(extractErrorMessage(err)))}
                onSearch={(q) => void collab.runMessageSearch(q)}
                onSelectThread={(tid) => onSelectThread(tid)}
                onOpenPreview={(att) => setActivePreviewAttachment((prev) => (prev?.attachment_id === att.attachment_id ? null : att))}
              />

              <div className={`p57-preview-split${activePreviewAttachment ? ' has-preview' : ''}`}>
                <div className="space-y-3 min-w-0">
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
                  turns.map((turn) => {
                    const turnReactions = collab.reactionsByTurn[turn.id] ?? [];
                    const quickEmojis = ['👍', '✅', '👀'];
                    return (
                    <div
                      key={turn.id}
                      className="wb-panel rounded-lg border p-3 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold">
                          {turn.role === 'user' ? 'You' : turn.role === 'system' ? 'Thread log' : `${turn.provider ?? 'Thread Assistant'}${turn.model ? ` · ${turn.model}` : ''}`}
                        </span>
                        <span className="wb-muted font-mono text-[10px]">
                          {new Date(turn.createdAt).toLocaleTimeString()}
                        </span>
                      </div>
                      {turn.inputSource === 'voice' && <span className="wb-badge">Voice draft · no signing authority</span>}
                      {turn.replyToRequestId && (
                        <span className="wb-badge" data-testid={`desktop-turn-clarif-link-${turn.replyToRequestId}`}>
                          Decision reply · {turn.replyToRequestId}
                        </span>
                      )}
                      <p className="mt-1.5 whitespace-pre-wrap leading-relaxed">{turn.content}</p>
                      {turn.inlineMarkup?.threadId === activeThreadId && (
                        <button type="button" className="wb-btn" data-testid="saved-markup" disabled={sendingTurn}
                          onClick={() => annotate(turn.inlineMarkup?.annotatedPngBase64)}>
                          <img className="max-h-60 max-w-full" alt="Annotated screenshot" src={'data:image/png;base64,' + turn.inlineMarkup.annotatedPngBase64} />
                          Annotate this image
                        </button>
                      )}
                      {!activeThread?.archived && (
                        <div className="mt-2 flex flex-wrap items-center gap-1" data-testid={`desktop-turn-reactions-${turn.id}`}>
                          {quickEmojis.map((em) => {
                            const match = turnReactions.find((r) => r.emoji === em);
                            return (
                              <button
                                key={em}
                                type="button"
                                className={`p57-reaction-pill${match?.reacted_by_me ? ' is-active' : ''}`}
                                aria-pressed={Boolean(match?.reacted_by_me)}
                                onClick={() => void collab.toggleReaction(turn.id, em).catch((err) => onError(extractErrorMessage(err)))}
                              >
                                <span>{em}</span>
                                {match && match.count > 0 && <span>{match.count}</span>}
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                    );
                  })
                )}
              </div>
                </div>
                {activePreviewAttachment && (
                  <DesktopArtifactPreviewPane
                    threadId={activeThreadId}
                    attachment={activePreviewAttachment}
                    onClose={() => setActivePreviewAttachment(null)}
                  />
                )}
              </div>

              {activeThread?.archived ? (
                <div role="status" className="wb-panel rounded-lg border p-3 text-xs">
                  <strong>Archived thread (read-only audit).</strong> Historical notes and diffs remain preserved; new writes are disabled.
                </div>
              ) : (
                <form onSubmit={(e) => void handleSendTurn(e)} className="space-y-2">
                  <QuickDictateWidget key={activeThreadId}
                    visible={quickDictateVisible && !sendingTurn}
                    onHide={() => setQuickDictateVisible(false)}
                    onInsertDraft={(draftText, downgradedWarning) => {
                      setVoiceDrafts(prev => ({...prev, [activeThreadId]: true}));
                      setPromptInput(promptInput ? promptInput + '\n' + draftText : draftText);
                      onStatus(downgradedWarning || 'Inserted local dictation draft (VOICE_CANNOT_SIGN).');
                    }}
                    onCancelPreservingDraft={() => {
                      setQuickDictateVisible(false);
                      onStatus('Cancelled dictation; existing composer draft preserved.');
                    }}
                  />
                  <InlineImageMarkupModal
                    threadId={activeThreadId}
                    open={editor?.threadId === activeThreadId}
                    source={editor?.source}
                    onCancel={() => { setEditor(null); onStatus('Cancelled. Draft preserved.'); }}
                    onSubmitAnnotated={item => {
                      setEditor(null);
                      setScreens(prev => ({...prev, [activeThreadId]: item}));
                      if (!screenshot) setPromptInput((promptInput ? promptInput + '\n' : '') + '[Annotated Screenshot]');
                      onStatus('PNG attached. Review before saving.');
                    }}
                  />
                  {screenshot && <div data-testid="markup-preview" className="flex gap-2">
                    <img className="max-h-36 max-w-full" alt="Pending annotated screenshot" src={'data:image/png;base64,' + screenshot.annotatedPngBase64} />
                    <button type="button" disabled={sendingTurn} onClick={() => setScreens(prev => ({...prev, [activeThreadId]:undefined}))}>Remove PNG</button>
                  </div>}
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
                        disabled={sendingTurn} onClick={() => annotate(screenshot?.annotatedPngBase64)}
                        data-testid="thread-open-markup-btn"
                      >
                        Annotate Screenshot
                      </button>
                      <button
                        type="button"
                        className="wb-btn min-h-[36px]"
                        onClick={() => setQuickDictateVisible((v) => !v)}
                        data-testid="thread-toggle-quick-dictate-btn"
                      >
                        {quickDictateVisible ? 'Hide Quick-Dictate' : 'Quick-Dictate'}
                      </button>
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
            <>
            <div className="flex flex-wrap gap-2" data-testid="review-markup-actions">
              <button type="button" className="wb-btn" disabled={sendingTurn} onClick={() => annotate()}>Annotate a review screenshot</button>
              {turns.filter(t => t.inlineMarkup?.threadId === activeThreadId).map(t =>
                <button type="button" className="wb-btn" key={t.id} onClick={() => annotate(t.inlineMarkup?.annotatedPngBase64)}>
                  <img className="max-h-16" src={'data:image/png;base64,'+ t.inlineMarkup?.annotatedPngBase64} alt="Annotate thread image" />
                </button>)}
            </div>
            <WorktreeReviewPane
              threadId={activeThreadId}
              thread={activeThread}
              onStatus={onStatus}
              onError={onError}
              onThreadUpdated={onThreadUpdated}
              onRecoverableCount={onRecoverableCount}
            />
            </>
          )}
        </section>
      </div>
    </div>
  );
}
