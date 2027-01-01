// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 40 Sprint 40.0.2 — Unified 11-Workspace Desktop Shell (`v6.3.0` Target).
 *
 * 4 Navigation Groups · 11 Workspaces:
 * - Workspace: Home, My Agents, Teams, Work
 * - Create:    Learning Studio, My Services, Marketplace
 * - Control:   Wallet, Approvals
 * - System:    Advanced (Worktree review, MCP gateway, Terminal & isolation, Model provenance, Diagnostics), Settings
 *
 * Every capability lives natively in the unified shell (zero classic tab jump links).
 * Preserves persistent global EmergencyControlBar (`Ctrl/Cmd+Shift+T` / `Y`), `Pause local jobs`,
 * Command Palette (`Ctrl/Cmd+K`), and `960x640` minimum viewport resilience.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Bot,
  Box,
  Brain,
  Briefcase,
  CalendarClock,
  CheckSquare,
  Command,
  Fingerprint,
  Flame,
  FlaskConical,
  FolderKanban,
  FolderOpen,
  GanttChart,
  GitBranch,
  Globe,
  Home,
  Lock,
  MessageSquare,
  Monitor,
  Moon,
  MousePointerClick,
  PauseCircle,
  Play,
  RefreshCw,
  Settings,
  Share2,
  Smartphone,
  Sparkles,
  Sun,
  Terminal,
  Users,
  Wallet,
  Wrench,
} from 'lucide-react';
import {
  DEFAULT_DESKTOP_PREFERENCES,
  createWorkbenchThread,
  extractErrorMessage,
  getWorkbenchThread,
  loadWorkbenchPreferences,
  fetchJson,
  compositorLabel,
  fetchWorkbenchPhase60Status,
  listWorkbenchThreadsPage,
  loadWorkbenchSnapshot,
  saveWorkbenchPreferences,
  type AgentSummary,
  type DesktopPreferences,
  type DesktopWorkspaceId,
  type LobbyStatusSummary,
  type PermissionModeId,
  type TaskSummary,
  type WorkbenchCapabilities,
  type WorkbenchThreadSummary,
  type WorkspaceInfo,
  type WorkspaceModeId,
} from './api';
import {
  ACTIVE_WORKSPACE_ID,
  PERMISSION_MODES,
  describePermissionMode,
  describeWorkspace,
  threadOptionLabel,
} from './workbench-state';
import { CommandPalette, type CommandItem } from './components/CommandPalette';
import { AgentOsBrandMark } from './components/AgentOsBrandMark';
import { Toaster } from './components/Toast';
import { WorktreeReviewPane } from './components/WorktreeReviewPane';
import { McpGatewayPane } from './components/McpGatewayPane';
import { PtyAndCompanionPane } from './components/PtyAndCompanionPane';
import { LiveViewport } from './views/LiveViewport';
import { SwarmFeast } from './views/SwarmFeast';
import { ForgeStudio } from './views/ForgeStudio';
import { WatercoolerPanel } from './views/WatercoolerPanel';
import { TeamsLobbyView } from './views/TeamsLobbyView';
import { JobTrials } from './views/JobTrials';
import { JobServiceConsole } from './views/JobServiceConsole';
import {
  ScheduledAndLoopView,
  SprintAndGanttView,
  WorkspaceFilesView,
} from './views/WorkOperationsViews';
import {
  AgentsRuntimeView,
  LocalAppsHubView,
  MemoryAndKbView,
  SkillsStudioView,
} from './views/KnowledgeAndAppsViews';
import {
  AgentIdentityCardView,
  BlueprintsAndVoiceSection,
  UiAssistAndOpsView,
  UnifiedRequestsInboxView,
} from './views/SystemParityViews';
import { LaborMarket } from './views/LaborMarket';
import { HomeView, type SampleRunResult } from './views/HomeView';
import { FirstLaunchWizard } from './views/FirstLaunchWizard';
import { SettingsView } from './views/SettingsView';
import { DeviceAndModelView } from './views/DeviceAndModelView';
import { MachinesAndEnvironmentsView } from './views/MachinesAndEnvironmentsView';
import { MyAgentsView } from './views/MyAgentsView';
import { WorkView } from './views/WorkView';
import { ProjectsWorkspaceView } from './views/ProjectsWorkspaceView';
import { ThreadWorkspaceView } from './views/ThreadWorkspaceView';
import { SwarmBlackboardPanel } from './views/SwarmBlackboardPanel';
import { SecurityLabView } from './views/SecurityLabView';
import { AgentSreView } from './views/AgentSreView';
import { ShootoutArenaView } from './views/ShootoutArenaView';
import { LearningStudioView } from './views/LearningStudioView';
import { MyServicesView } from './views/MyServicesView';
import { ApprovalsView, WalletView } from './views/WalletAndApprovalsView';
import { PresenterOverlay, type PresenterChapter } from './views/PresenterOverlay';
import {
  EmergencyControlBar,
  IsolationControlProvider,
  TAKEOVER_ALT_SHORTCUT,
  TAKEOVER_SHORTCUT,
  useIsolationControl,
} from './isolation/IsolationControl';

type AdvancedToolTab = 'worktree' | 'gateway' | 'isolation' | 'pty' | 'uiassist' | 'security-lab' | 'agent-sre' | 'shootout-arena' | 'diagnostics';
type ServicesSubTab = 'drafts' | 'console' | 'trials';

const NAV_GROUPS: ReadonlyArray<{
  group: string;
  items: ReadonlyArray<{ id: DesktopWorkspaceId; label: string }>;
}> = [
  {
    group: 'Workspace',
    items: [
      { id: 'home', label: 'Home' },
      { id: 'agents', label: 'My Agents' },
      { id: 'teams', label: 'Teams & Lobbies' },
      { id: 'work', label: 'Work & Threads' },
    ],
  },
  {
    group: 'Create',
    items: [
      { id: 'learning', label: 'Learning Studio' },
      { id: 'services', label: 'My Services' },
      { id: 'marketplace', label: 'Marketplace' },
    ],
  },
  {
    group: 'Control',
    items: [
      { id: 'wallet', label: 'Wallet' },
      { id: 'approvals', label: 'Approvals' },
    ],
  },
  {
    group: 'System',
    items: [
      { id: 'advanced', label: 'Advanced' },
      { id: 'settings', label: 'Settings' },
    ],
  },
];

function navIcon(id: DesktopWorkspaceId) {
  switch (id) {
    case 'home': return <Home size={14} aria-hidden="true" />;
    case 'agents': return <Bot size={14} aria-hidden="true" />;
    case 'teams': return <Users size={14} aria-hidden="true" />;
    case 'work': return <Activity size={14} aria-hidden="true" />;
    case 'learning': return <Flame size={14} aria-hidden="true" />;
    case 'services': return <Share2 size={14} aria-hidden="true" />;
    case 'marketplace': return <Briefcase size={14} aria-hidden="true" />;
    case 'wallet': return <Wallet size={14} aria-hidden="true" />;
    case 'approvals': return <CheckSquare size={14} aria-hidden="true" />;
    case 'advanced': return <Wrench size={14} aria-hidden="true" />;
    case 'settings': return <Settings size={14} aria-hidden="true" />;
  }
}

function resolveEffectiveTheme(mode: DesktopPreferences['theme']): 'dark' | 'light' {
  if (mode === 'light' || mode === 'dark') return mode;
  if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: light)').matches) {
    return 'light';
  }
  return 'dark';
}

export function App() {
  return (
    <IsolationControlProvider>
      <WorkbenchApp />
      <Toaster />
    </IsolationControlProvider>
  );
}

function WorkbenchApp() {
  const { modalOpen, announcement: isolationAnnouncement, takeOverAll, killAll } = useIsolationControl();
  const [preferences, setPreferences] = useState<DesktopPreferences>(() => {
    try {
      const savedTheme = window.localStorage.getItem('agent-os-workbench-theme');
      const savedStart = window.localStorage.getItem('agent-os-desktop-start') as DesktopWorkspaceId | null;
      return {
        ...DEFAULT_DESKTOP_PREFERENCES,
        theme: savedTheme === 'light' || savedTheme === 'dark' || savedTheme === 'system' ? savedTheme : 'dark',
        preferredStartWorkspace: savedStart ?? 'home',
      };
    } catch {
      return { ...DEFAULT_DESKTOP_PREFERENCES };
    }
  });
  const [savingPrefs, setSavingPrefs] = useState(false);
  const navigated = useRef(new URLSearchParams(window.location.search).get('view') === 'flow');
  const [activeWorkspace, showWorkspace] = useState<DesktopWorkspaceId>(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('view') === 'flow') return 'work';
    return preferences.preferredStartWorkspace;
  });
  const setActiveWorkspace = useCallback((id: DesktopWorkspaceId) => {
    navigated.current = true;
    showWorkspace(id);
  }, []);
  const [advancedTab, setAdvancedTab] = useState<AdvancedToolTab>('worktree');
  const [agentsTab, setAgentsTab] = useState<'agents' | 'runtime' | 'skills'>('agents');
  const [workTab, setWorkTab] = useState<'projects' | 'threads' | 'blackboard' | 'jobs' | 'sprint' | 'scheduled' | 'files'>(() => {
    const params = new URLSearchParams(window.location.search);
    const t = params.get('tab');
    if (t === 'projects' || params.get('view') === 'flow') return 'projects';
    return 'threads';
  });
  const [projectsSurfaceView, setProjectsSurfaceView] = useState<'workspace' | 'flow'>(() => {
    const params = new URLSearchParams(window.location.search);
    return params.get('view') === 'flow' ? 'flow' : 'workspace';
  });
  const [teamsTab, setTeamsTab] = useState<'lobbies' | 'messages' | 'watercooler' | 'feast'>('lobbies');
  const [learningTab, setLearningTab] = useState<'consent' | 'memory' | 'skills' | 'forge'>('consent');
  const [servicesTab, setServicesTab] = useState<ServicesSubTab>('drafts');
  const [marketplaceTab, setMarketplaceTab] = useState<'market' | 'apps'>('market');
  const [walletTab, setWalletTab] = useState<'vault' | 'identity'>('vault');
  const [approvalsTab, setApprovalsTab] = useState<'queue' | 'receipts'>('queue');
  const [wizardOpen, setWizardOpen] = useState(false);
  const [presenterOpen, setPresenterOpen] = useState(false);
  const [presenterChapters, setPresenterChapters] = useState<PresenterChapter[]>([]);
  const [presenterPill, setPresenterPill] = useState('• SAMPLE REPLAY');
  const [sampleResult, setSampleResult] = useState<SampleRunResult | null>(null);
  const [workPaused, setWorkPaused] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState('Initializing unified desktop workspace…');
  const [capabilities, setCapabilities] = useState<WorkbenchCapabilities | null>(null);
  const [projectDraft, setProjectDraft] = useState<{ workspace?: string; name: string; goal: string; assigned: boolean } | null>(null);
  const [agents, setAgents] = useState<AgentSummary[]>([]);
  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  const [recentJobs, setRecentJobs] = useState<TaskSummary[]>([]);
  const [pendingRequests, setPendingRequests] = useState<number | null>(null);
  const [threads, setThreads] = useState<WorkbenchThreadSummary[]>([]);
  const [threadsTotal, setThreadsTotal] = useState<number>(0);
  const [threadsPage, setThreadsPage] = useState<number>(1);
  const [threadsHasMore, setThreadsHasMore] = useState<boolean>(false);
  const [loadingMoreThreads, setLoadingMoreThreads] = useState<boolean>(false);
  const [activeThreadId, setActiveThreadId] = useState<string>(ACTIVE_WORKSPACE_ID);
  const activeThreadIdRef = useRef<string>(ACTIVE_WORKSPACE_ID);
  useEffect(() => {
    activeThreadIdRef.current = activeThreadId;
  }, [activeThreadId]);
  const [workspace, setWorkspace] = useState<WorkspaceInfo | null>(null);
  const initialWorkspaceDirRef = useRef<string | null>(null);
  if (workspace?.workspaceDir && initialWorkspaceDirRef.current === null) {
    initialWorkspaceDirRef.current = workspace.workspaceDir;
  }
  const projectsWorkspaceKey =
    workspace?.workspaceDir &&
    initialWorkspaceDirRef.current &&
    workspace.workspaceDir !== initialWorkspaceDirRef.current
      ? workspace.workspaceDir
      : 'initial';
  const [, setRecoverableCount] = useState(0);
  const [creatingThread, setCreatingThread] = useState(false);
  const [newThreadTitle, setNewThreadTitle] = useState('');
  const [newThreadProvider, setNewThreadProvider] = useState('claude-cli');
  const [newThreadModel, setNewThreadModel] = useState('claude-sonnet-4');
  const [newThreadMode, setNewThreadMode] = useState<PermissionModeId>('supervised');
  const [newThreadWorkspace, setNewThreadWorkspace] = useState<WorkspaceModeId | null>(null);
  const [lobby, setLobby] = useState<LobbyStatusSummary | null>(null);
  const [lastRefreshed, setLastRefreshed] = useState<string | null>(null);
  const activeAbortRef = useRef<AbortController | null>(null);

  const effectiveTheme = resolveEffectiveTheme(preferences.theme);

  useEffect(() => {
    document.documentElement.dataset.theme = effectiveTheme;
    document.documentElement.dataset.contrast = preferences.highContrast ? 'high' : 'normal';
    document.documentElement.dataset.type = preferences.largeType ? 'large' : 'normal';
    document.documentElement.dataset.motion = preferences.reducedMotion ? 'reduced' : 'normal';
    try {
      window.localStorage.setItem('agent-os-workbench-theme', preferences.theme);
      window.localStorage.setItem('agent-os-desktop-start', preferences.preferredStartWorkspace);
    } catch {
      // Ignore restricted storage contexts
    }
  }, [effectiveTheme, preferences.highContrast, preferences.largeType, preferences.preferredStartWorkspace, preferences.reducedMotion, preferences.theme]);

  const updatePreferences = useCallback(async (patch: Partial<DesktopPreferences>) => {
    setSavingPrefs(true);
    setPreferences((prev) => ({ ...prev, ...patch }));
    try {
      const saved = await saveWorkbenchPreferences(patch);
      setPreferences(saved);
      setStatusNote('Desktop preferences saved.');
    } catch (err) {
      setStatusNote(`Saved locally (server preference sync unavailable: ${extractErrorMessage(err)})`);
    } finally {
      setSavingPrefs(false);
    }
  }, []);

  useEffect(() => {
    // Only a view identifier is portable. Never forward query data or replay an action.
    const url = new URL(window.location.href);
    const tab = (url.searchParams.get('tab') ?? (url.hash.slice(1) || url.pathname.match(/^\/tab\/([^/]+)/)?.[1] || '')).toLowerCase();
    if (!tab) return;
    if (url.searchParams.has('tab')) window.history.replaceState(null, '', url.pathname);
    switch (tab) {
      case 'projects': setActiveWorkspace('work'); setWorkTab('projects'); break;
      case 'tasks': setActiveWorkspace('work'); setWorkTab('jobs'); break;
      case 'gantt': case 'sprint': setActiveWorkspace('work'); setWorkTab('sprint'); break;
      case 'files': case 'threads': setActiveWorkspace('work'); setWorkTab(tab); break;
      case 'lobby': setActiveWorkspace('teams'); break;
      case 'messages': setActiveWorkspace('teams'); setTeamsTab('messages'); break;
      case 'requests': setActiveWorkspace('approvals'); break;
      case 'identity': setActiveWorkspace('wallet'); setWalletTab('identity'); break;
      case 'memory': case 'kb': setActiveWorkspace('learning'); setLearningTab('memory'); break;
      case 'skills': setActiveWorkspace('learning'); setLearningTab('skills'); break;
      case 'apps': setActiveWorkspace('marketplace'); setMarketplaceTab('apps'); break;
      case 'ops': setActiveWorkspace('advanced'); setAdvancedTab('diagnostics'); break;
      default: {
        const target = NAV_GROUPS.flatMap(group => group.items).find(item => item.id === tab);
        if (target) setActiveWorkspace(target.id);
      }
    }
  }, [setActiveWorkspace]);

  const refreshSnapshot = useCallback(async () => {
    activeAbortRef.current?.abort();
    const controller = new AbortController();
    activeAbortRef.current = controller;
    const timeout = window.setTimeout(() => controller.abort(), 8000);
    setLoading(true);
    setErrorMsg(null);
    setStatusNote('Loading unified desktop capabilities and workspace snapshot…');
    try {
      const [snap, prefs] = await Promise.all([
        loadWorkbenchSnapshot(controller.signal, page => {
          if (controller.signal.aborted || activeAbortRef.current !== controller) return;
          // Only hydrate the initial empty list here. The complete snapshot owns refreshes and pagination.
          setThreads(previous => previous.length ? previous : page.items);
        }),
        loadWorkbenchPreferences(controller.signal).catch(() => null),
      ]);
      controller.signal.throwIfAborted();
      setCapabilities(snap.capabilities);
      setAgents(snap.agents);
      setTasks(snap.tasks);
      setThreadsTotal(snap.threadsTotal);
      setThreadsPage(snap.threadsPage);
      setThreadsHasMore(snap.threadsHasMore);
      const selectedId = activeThreadIdRef.current;
      let nextThreads = snap.threads;
      if (selectedId && selectedId !== ACTIVE_WORKSPACE_ID && !nextThreads.some((t) => t.threadId === selectedId)) {
        const fetchedSelected = await getWorkbenchThread(selectedId, controller.signal).catch(() => null);
        if (fetchedSelected) {
          nextThreads = [fetchedSelected, ...nextThreads];
        }
      }
      setThreads(nextThreads);
      setWorkspace(snap.workspace);
      setLobby(snap.lobby);
      if (prefs) {
        setPreferences(prefs);
        if (!navigated.current && NAV_GROUPS.some(group => group.items.some(i => i.id === prefs.preferredStartWorkspace))) {
          navigated.current = true;
          showWorkspace(prefs.preferredStartWorkspace);
        }
      }
      setLastRefreshed(new Date().toLocaleTimeString());
      setStatusNote(
        `Connected (${snap.capabilities.surface} surface) · ${snap.agents.length} specialists loaded · Browse only · $0`,
      );
    } catch (err) {
      if (activeAbortRef.current !== controller) return;
      if (controller.signal.aborted) {
        setErrorMsg('Workspace refresh timed out. Retry when the local service is ready.');
        setStatusNote('Offline · Refresh timed out.');
        return;
      }
      const message = extractErrorMessage(err);
      setErrorMsg(`Operation failed: ${message}`);
      setStatusNote(`Working offline — could not refresh server state: ${message}`);
    } finally {
      window.clearTimeout(timeout);
      if (activeAbortRef.current === controller) {
        activeAbortRef.current = null;
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void refreshSnapshot();
    return () => activeAbortRef.current?.abort();
  }, [refreshSnapshot]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (!presenterOpen) setPaletteOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [presenterOpen]);

  useEffect(() => {
    if (activeWorkspace !== 'home') return;
    const controller = new AbortController();
    const { signal } = controller;
    setPendingRequests(null);
    setRecentJobs([]);
    void fetchJson<{ items: TaskSummary[] }>('/api/desktop/tasks', { signal }).then(response => {
      if (!signal.aborted && Array.isArray(response.items)) {
        setRecentJobs(response.items.map(({ id, title, status }) => ({ id, title, status })));
      }
    }).catch(() => {});
    void fetchJson<{ items: unknown[] }>('/api/approvals/unified', { signal }).then(response => {
      if (!signal.aborted && Array.isArray(response.items)) setPendingRequests(response.items.length);
    }).catch(() => {});
    return () => controller.abort();
  }, [activeWorkspace, lastRefreshed]);

  const runOfflineSample = useCallback(() => {
    setSampleResult({
      id: `sample-${Date.now()}`,
      ranAt: new Date().toLocaleTimeString(),
      title: 'Private Supplier Quote Check — Offline Sample',
      summary: 'Completed locally with zero model download, zero wallet activity, and zero network calls.',
      deliverable:
        '• Checked 2 sample vendor quotes against a 14-day delivery SLA.\n• Flagged Supplier B (+6 days freight risk) and recommended holding approval until lead time is confirmed.\n• No external data left this device ($0 spent).',
      provenance: 'Sample data · Offline · $0',
      networkCallsMade: 0,
    });
    setStatusNote('Offline sample completed (0 network calls, $0 spend).');
  }, []);

  const handleCreateThread = useCallback(async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newThreadTitle.trim()) return;
    setCreatingThread(true);
    setErrorMsg(null);
    try {
      const created = await createWorkbenchThread({
        title: newThreadTitle.trim(),
        provider: newThreadProvider,
        model: newThreadModel,
        permissionMode: newThreadMode,
        workspaceMode: newThreadWorkspace ?? workspace?.defaultWorkspaceMode ?? 'shared',
      });
      setThreads((prev) => [created, ...prev.filter((t) => t.threadId !== created.threadId)]);
      setThreadsTotal((prev) => prev + 1);
      setActiveThreadId(created.threadId);
      setNewThreadTitle('');
      setStatusNote(
        created.workspaceMode === 'dedicated'
          ? `Created thread ${created.title} in its own worktree ${created.worktreePath} on ${created.branch}.`
          : `Created thread ${created.title} in the shared project directory ${created.projectDir}.`,
      );
    } catch (err) {
      setErrorMsg(`Operation failed: ${extractErrorMessage(err)}`);
    } finally {
      setCreatingThread(false);
    }
  }, [newThreadModel, newThreadMode, newThreadProvider, newThreadTitle, newThreadWorkspace, workspace?.defaultWorkspaceMode]);

  const upsertThread = useCallback((thread: WorkbenchThreadSummary) => {
    setThreads((prev) => {
      const idx = prev.findIndex((t) => t.threadId === thread.threadId);
      if (idx < 0) return [thread, ...prev];
      const next = prev.slice();
      next[idx] = thread;
      return next;
    });
  }, []);

  useEffect(() => {
    setRecoverableCount(0);
    if (activeThreadId === ACTIVE_WORKSPACE_ID) return;
    const controller = new AbortController();
    getWorkbenchThread(activeThreadId, controller.signal)
      .then(upsertThread)
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setErrorMsg(`Operation failed: ${extractErrorMessage(err)}`);
      });
    return () => controller.abort();
  }, [activeThreadId, upsertThread]);

  const activeThread = activeThreadId === ACTIVE_WORKSPACE_ID
    ? null
    : threads.find((t) => t.threadId === activeThreadId) ?? null;
  const permissionDisplay = describePermissionMode(activeThreadId, activeThread);
  const workspaceDisplay = describeWorkspace(activeThreadId, activeThread, workspace);
  const projectName = workspace?.name ?? 'Workspace';
  const defaultWorkspaceMode = workspace?.defaultWorkspaceMode ?? 'shared';
  const effectiveNewWorkspace = newThreadWorkspace ?? defaultWorkspaceMode;
  const canUseDedicated = Boolean(workspace?.isGitRepo && workspace?.hasCommits);

  const pauseBusy = useRef(false);
  const pauseRevision = useRef(0);
  useEffect(() => {
    const controller = new AbortController();
    const revision = pauseRevision.current;
    void fetchJson<{ paused: boolean }>('/api/desktop/pause', { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted && revision === pauseRevision.current) setWorkPaused(result.paused === true);
    }).catch(() => {});
    return () => controller.abort();
  }, []);
  const togglePauseAll = useCallback(async () => {
    if (pauseBusy.current) return;
    pauseBusy.current = true;
    pauseRevision.current++;
    try {
      const result = await fetchJson<{paused: boolean}>('/api/desktop/pause', {
        method: 'PUT', body: JSON.stringify({ paused: !workPaused }), signal: AbortSignal.timeout(8000),
      });
      if (typeof result.paused !== 'boolean') throw new Error('Missing pause state');
      setWorkPaused(result.paused);
      setStatusNote(result.paused ? 'Local jobs and service trials paused.' : 'Local jobs enabled. Retry interrupted tasks individually.');
    } catch {
      setErrorMsg('Could not confirm local pause state. Reopen the workspace to check before continuing.');
    } finally {
      pauseBusy.current = false;
    }
  }, [workPaused]);

  const [trayDictation, setTrayDictation] = useState<{ visible: boolean } | null>(null);

  // Keep the native tray synchronized even when Home is unmounted.
  useEffect(() => {
    const native = (window as unknown as { __TAURI__?: {
      core?: { invoke: (command: string, data: object) => Promise<unknown> };
      event?: { listen: (event: string, cb: (event: { payload: unknown }) => void) => Promise<() => void> };
    } }).__TAURI__;
    if (!native?.core?.invoke) return;
    const controller = new AbortController();
    const { signal } = controller;
    const refresh = async () => {
      const revision = pauseRevision.current;
      try {
        const [{ tray }, local] = await Promise.all([
          fetchJson<{ tray?: Record<string, unknown> }>('/api/workbench/decision-summary', { signal }),
          fetchWorkbenchPhase60Status().then(compositorLabel).catch(() => null),
        ]);
        if (tray && !signal.aborted && revision === pauseRevision.current && !pauseBusy.current) {
          await native.core?.invoke('set_tray_decision_cockpit', { input: { ...tray, local_compositor_label: local } });
        }
      } catch { /* The web-only Workbench and older shells have no native menu. */ }
    };
    void refresh();
    const id = window.setInterval(() => void refresh(), 15_000);
    const listen = (event: string, action: (payload: unknown) => void) => {
      void native.event?.listen(event, e => { if (!signal.aborted) action(e.payload); })
        .then(off => { if (signal.aborted) off(); else signal.addEventListener('abort', off, { once: true }); })
        .catch(() => {});
    };
    listen('open-approvals-modal', () => { setApprovalsTab('queue'); setActiveWorkspace('approvals'); });
    listen('open-desktop-wallet', () => { setWalletTab('vault'); setActiveWorkspace('wallet'); });
    listen('open-stalled-work', () => { setWorkTab('projects'); setActiveWorkspace('work'); });
    listen('tray-toggle-quick-dictate', visible => {
      if (typeof visible !== 'boolean') return;
      setTrayDictation({ visible });
      if (visible) { setActiveWorkspace('work'); setWorkTab('threads'); }
    });
    listen('tray-toggle-background-agents', requested => {
      if (typeof requested === 'boolean' && requested !== workPaused) void togglePauseAll().finally(refresh);
      else void refresh();
    });
    return () => { controller.abort(); window.clearInterval(id); };
  }, [setActiveWorkspace, togglePauseAll, workPaused]);

  const commands: CommandItem[] = useMemo(
    () => [
      { id: 'ws-home', label: 'Go to Home', group: 'Workspace', action: () => setActiveWorkspace('home') },
      { id: 'ws-agents', label: 'Go to My Agents', group: 'Workspace', action: () => setActiveWorkspace('agents') },
      { id: 'ws-teams', label: 'Teams & Lobbies → Connect / Create / Invite', group: 'Workspace', action: () => { setActiveWorkspace('teams'); setTeamsTab('lobbies'); } },
      { id: 'ws-messages', label: 'Teams & Lobbies → Rooms & Messages', group: 'Workspace', action: () => { setActiveWorkspace('teams'); setTeamsTab('messages'); } },
      { id: 'ws-watercooler', label: 'Teams & Lobbies → Watercooler Recall', group: 'Workspace', action: () => { setActiveWorkspace('teams'); setTeamsTab('watercooler'); } },
      { id: 'ws-work-projects', label: 'Work & Threads → First-Class Projects Workspace', group: 'Workspace', action: () => { setActiveWorkspace('work'); setWorkTab('projects'); } },
      { id: 'ws-work-threads', label: 'Work & Threads → Worktree Coding Threads', group: 'Workspace', action: () => { setActiveWorkspace('work'); setWorkTab('threads'); } },
      { id: 'ws-work-sprint', label: 'Work & Threads → Sprint & Gantt', group: 'Workspace', action: () => { setActiveWorkspace('work'); setWorkTab('sprint'); } },
      { id: 'ws-work-scheduled', label: 'Work & Threads → Scheduled & Loop Mode', group: 'Workspace', action: () => { setActiveWorkspace('work'); setWorkTab('scheduled'); } },
      { id: 'ws-work-files', label: 'Work & Threads → Workspace Files Explorer', group: 'Workspace', action: () => { setActiveWorkspace('work'); setWorkTab('files'); } },
      { id: 'ws-learning', label: 'Learning Studio → Consent, Evals & Rollback', group: 'Create', action: () => { setActiveWorkspace('learning'); setLearningTab('consent'); } },
      { id: 'ws-memory-kb', label: 'Learning Studio → Living Memory & Knowledge Base', group: 'Create', action: () => { setActiveWorkspace('learning'); setLearningTab('memory'); } },
      { id: 'ws-skills', label: 'Learning Studio → Skills Studio', group: 'Create', action: () => { setActiveWorkspace('learning'); setLearningTab('skills'); } },
      { id: 'ws-forge', label: 'Learning Studio → Forge Studio (Local Training)', group: 'Create', action: () => { setActiveWorkspace('learning'); setLearningTab('forge'); } },
      { id: 'ws-services', label: 'Open My Services, Console & Trials', group: 'Create', action: () => setActiveWorkspace('services') },
      { id: 'ws-marketplace', label: 'Open Marketplace & Local Apps Hub', group: 'Create', action: () => setActiveWorkspace('marketplace') },
      { id: 'ws-wallet', label: 'Wallet → Agent Wallet & Identity DIDs', group: 'Control', action: () => setActiveWorkspace('wallet') },
      { id: 'ws-approvals', label: 'Approvals → Queue & Live Decision Receipts', group: 'Control', action: () => setActiveWorkspace('approvals') },
      { id: 'adv-worktree', label: 'Advanced → Worktree Review', group: 'Advanced', action: () => { setActiveWorkspace('advanced'); setAdvancedTab('worktree'); } },
      { id: 'adv-gateway', label: 'Advanced → MCP Gateway', group: 'Advanced', action: () => { setActiveWorkspace('advanced'); setAdvancedTab('gateway'); } },
      { id: 'adv-isolation', label: 'Advanced → Live Viewport & Isolation', group: 'Advanced', action: () => { setActiveWorkspace('advanced'); setAdvancedTab('isolation'); } },
      { id: 'adv-pty', label: 'Advanced → Terminal & Companion', group: 'Advanced', action: () => { setActiveWorkspace('advanced'); setAdvancedTab('pty'); } },
      { id: 'adv-uiassist', label: 'Advanced → UI Assist Sessions', group: 'Advanced', action: () => { setActiveWorkspace('advanced'); setAdvancedTab('uiassist'); } },
      { id: 'adv-shootout', label: 'Advanced → Shootout Arena & Snapshot Pool', group: 'Advanced', action: () => { setActiveWorkspace('advanced'); setAdvancedTab('shootout-arena'); } },
      { id: 'adv-ops', label: 'Advanced → Ops Cockpit, FinOps & Secret-Free Backup', group: 'Advanced', action: () => { setActiveWorkspace('advanced'); setAdvancedTab('diagnostics'); } },
      { id: 'ws-settings', label: 'Open Settings & Device Controls', group: 'System', action: () => setActiveWorkspace('settings') },
      { id: 'act-sample', label: 'Try Offline Sample Task ($0)', group: 'Actions', action: () => { setActiveWorkspace('home'); runOfflineSample(); } },
      { id: 'act-wizard', label: 'Open First Launch Wizard', group: 'Actions', action: () => setWizardOpen(true) },
      { id: 'act-present', label: 'Open Privacy-Safe Presenter Mode (45s)', group: 'Actions', action: () => { setPresenterPill('• SAMPLE REPLAY'); setPresenterOpen(true); } },
      { id: 'act-pause', label: workPaused ? 'Resume local jobs' : 'Pause local jobs', group: 'Emergency', action: togglePauseAll },
      {
        id: 'takeover-all',
        label: 'Human Take Over: suspend every active controller session',
        group: 'Emergency',
        hint: `${TAKEOVER_SHORTCUT} / ${TAKEOVER_ALT_SHORTCUT}`,
        action: () => void takeOverAll('keyboard'),
      },
      {
        id: 'kill-all',
        label: 'Emergency Kill: terminate every live controller session',
        group: 'Emergency',
        action: () => void killAll(),
      },
      { id: 'refresh', label: 'Refresh Desktop Snapshot', group: 'Actions', hint: 'GET', action: () => void refreshSnapshot() },
      {
        id: 'theme',
        label: effectiveTheme === 'dark' ? 'Switch to Light Theme' : 'Switch to Dark Theme',
        group: 'Preferences',
        action: () => void updatePreferences({ theme: effectiveTheme === 'dark' ? 'light' : 'dark' }),
      },
    ],
    [effectiveTheme, killAll, refreshSnapshot, runOfflineSample, takeOverAll, togglePauseAll, updatePreferences, workPaused],
  );

  const surfaceBadge = capabilities?.surface ?? 'desktop';

  return (
    <>
    <div className="flex h-full flex-col" inert={modalOpen}>
      {/* Top Bar */}
      <header
        className="wb-panel flex shrink-0 items-center justify-between gap-3 border-b px-4 py-2.5"
        aria-label="Desktop workspace header"
      >
        <div className="flex min-w-0 items-center gap-3">
          <div
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border"
            style={{ background: 'var(--wb-surface-2)', borderColor: 'var(--wb-border)' }}
            aria-hidden="true"
            data-testid="agent-os-brand-mark"
          >
            <AgentOsBrandMark size={22} />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h1 className="truncate text-sm font-semibold tracking-tight">Agent OS Protocol</h1>
              <span
                className="rounded px-1.5 py-0.5 font-mono text-[10px] font-medium uppercase"
                style={{
                  background: 'var(--wb-surface-2)',
                  color: 'var(--wb-accent)',
                  border: '1px solid var(--wb-border)',
                }}
              >
                {surfaceBadge}
              </span>
              {workPaused && (
                <span className="wb-badge" style={{ borderColor: 'var(--wb-warn)', color: 'var(--wb-warn)' }}>
                  Local jobs paused
                </span>
              )}
            </div>
            <p className="wb-muted truncate text-[11px]" data-testid="workbench-header-target" title={workspaceDisplay.path ?? undefined}>
              <span className="font-medium" style={{ color: 'var(--wb-text)' }}>{projectName}</span>
              {' · '}
              {workspaceDisplay.kindLabel}
              {' · '}
              <span className="font-mono">{workspaceDisplay.branchLabel}</span>
            </p>
          </div>
        </div>

        <div
          className="wb-status-indicator hidden min-w-0 items-center gap-1.5 text-[11px] xl:flex"
          role="status"
          aria-live="polite"
          aria-label={
            permissionDisplay.state === 'known'
              ? `Permission mode for the selected thread: ${permissionDisplay.label} (read-only)`
              : `Permission mode: ${permissionDisplay.label} (read-only). ${permissionDisplay.hint}`
          }
          data-permission-state={permissionDisplay.state}
          data-permission-mode={permissionDisplay.state === 'known' ? permissionDisplay.modeId : ''}
          title={permissionDisplay.hint}
        >
          <Lock size={11} aria-hidden="true" />
          <span className="wb-muted">Thread · {permissionDisplay.label}</span>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            className="wb-btn min-h-[38px]"
            onClick={() => setPaletteOpen(true)}
            aria-label="Open command palette"
          >
            <Command size={13} aria-hidden="true" />
            <span className="hidden sm:inline">Commands</span>
            <kbd className="wb-muted font-mono text-[10px]">Ctrl+K</kbd>
          </button>

          <button
            type="button"
            className="wb-btn min-h-[38px]"
            onClick={() => void updatePreferences({ theme: effectiveTheme === 'dark' ? 'light' : 'dark' })}
            aria-label={effectiveTheme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
          >
            {effectiveTheme === 'dark' ? <Sun size={14} aria-hidden="true" /> : <Moon size={14} aria-hidden="true" />}
          </button>

          <button
            type="button"
            className="wb-btn min-h-[38px]"
            onClick={() => void refreshSnapshot()}
            disabled={loading}
            aria-label="Refresh workspace snapshot"
          >
            <RefreshCw size={13} className={loading ? 'animate-spin' : ''} aria-hidden="true" />
          </button>
        </div>
      </header>

      <div className="sr-only" aria-live="polite" role="status">
        {statusNote}
      </div>
      {errorMsg && (
        <div
          role="alert"
          className="flex shrink-0 items-center justify-between border-b px-4 py-2 text-xs"
          style={{
            borderColor: 'var(--wb-border)',
            background: 'var(--wb-danger-bg)',
            color: 'var(--wb-danger)',
          }}
        >
          <span>{errorMsg}</span>
          <button type="button" className="wb-btn px-2 py-1" onClick={() => setErrorMsg(null)}>
            Dismiss
          </button>
        </div>
      )}

      {/* Main 2-pane unified desktop layout (resilient down to 960x640) */}
      <div className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[224px_minmax(0,1fr)]">
        {/* Left Navigation Sidebar — 4 Groups, 11 Workspaces */}
        <nav
          className="wb-panel flex min-h-0 flex-col overflow-y-auto border-b p-3 md:border-r md:border-b-0"
          aria-label="Desktop workspace navigation"
          data-testid="desktop-nav-sidebar"
        >
          <div className="space-y-4">
            {NAV_GROUPS.map((grp) => (
              <div key={grp.group}>
                <div className="wb-muted mb-1.5 px-2 text-[10px] font-semibold tracking-wider uppercase">
                  {grp.group}
                </div>
                <div className="space-y-1">
                  {grp.items.map((item) => {
                    const active = activeWorkspace === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        data-testid={`nav-${item.id}`}
                        className="wb-btn wb-nav-item min-h-[38px] w-full"
                        aria-current={active ? 'page' : undefined}
                        style={active ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
                        onClick={() => setActiveWorkspace(item.id)}
                      >
                        {navIcon(item.id)}
                        <span className="truncate">{item.label}</span>
                        {item.id === 'agents' && agents.length > 0 && (
                          <span className="wb-muted ml-auto font-mono text-[10px]">{agents.length}</span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>

          {/* Persistent Global Pause Control */}
          <div className="mt-auto space-y-2 pt-4">
            <button
              type="button"
              className="wb-btn wb-nav-item min-h-[44px] w-full"
              style={workPaused ? { borderColor: 'var(--wb-warn)', color: 'var(--wb-warn)' } : undefined}
              onClick={togglePauseAll}
              data-testid="sidebar-pause-all-btn"
            >
              {workPaused ? <Play size={14} aria-hidden="true" /> : <PauseCircle size={14} aria-hidden="true" />}
              {workPaused ? 'Resume local jobs' : 'Pause local jobs'}
            </button>
            <div className="wb-panel-alt rounded-lg border p-2.5 text-[11px]">
              <div className="flex items-center gap-1.5 font-medium">
                <Lock size={11} style={{ color: 'var(--wb-success)' }} aria-hidden="true" />
                <span>Browse only · $0</span>
              </div>
              <p className="wb-muted mt-0.5 text-[10px]">
                Last sync: {lastRefreshed ?? 'offline ready'}
              </p>
            </div>
          </div>
        </nav>

        {/* Center Main Workspace Stage */}
        <main className="min-h-0 overflow-y-auto p-5" aria-label="Workspace main view">
          <div className="mx-auto max-w-5xl space-y-5 pb-20">
            {activeWorkspace === 'home' && (
              <HomeView
                workspace={workspace}
                tasks={[...recentJobs, ...tasks]}
                threads={threads}
                agentCount={agents.length}
                pendingApprovalsCount={pendingRequests}
                preferredStartWorkspace={preferences.preferredStartWorkspace}
                activeModelMode={preferences.activeModelMode}
                sampleResult={sampleResult}
                onRunSample={runOfflineSample}
                onOpenWizard={() => setWizardOpen(true)}
                onOpenProjects={() => {
                  setProjectsSurfaceView('workspace');
                  setWorkTab('projects');
                  setActiveWorkspace('work');
                }}
                onOpenProcessFlow={() => {
                  setProjectsSurfaceView('flow');
                  setWorkTab('projects');
                  setActiveWorkspace('work');
                }}
                onOpenThreads={() => {
                  setWorkTab('threads');
                  setActiveWorkspace('work');
                }}
                onNavigate={destination => {
                  if (destination === 'work') setWorkTab('jobs');
                  if (destination === 'advanced') setAdvancedTab('worktree');
                  if (destination === 'services') setServicesTab('drafts');
                  if (destination === 'approvals') setApprovalsTab('receipts');
                  setActiveWorkspace(destination);
                }}
                onOpenPresent={() => {
                  setPresenterPill('• SAMPLE REPLAY');
                  setPresenterChapters([]);
                  setPresenterOpen(true);
                  setStatusNote('Entered privacy-safe Presenter Mode.');
                }}
              />
            )}

            {activeWorkspace === 'agents' && (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center gap-2" role="tablist" aria-label="My Agents tools">
                  {([
                    { id: 'agents', label: 'Scoped Agents & Catalog', icon: <Bot size={13} aria-hidden="true" /> },
                    { id: 'runtime', label: 'Agent Runtime & Processes', icon: <Activity size={13} aria-hidden="true" /> },
                    { id: 'skills', label: 'Skills Studio', icon: <Sparkles size={13} aria-hidden="true" /> },
                  ] as const).map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={agentsTab === tab.id}
                      className="wb-btn min-h-[40px]"
                      style={agentsTab === tab.id ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
                      onClick={() => setAgentsTab(tab.id)}
                    >
                      {tab.icon}
                      {tab.label}
                    </button>
                  ))}
                </div>
                {agentsTab === 'agents' && <MyAgentsView catalogAgents={agents} loadingCatalog={loading} />}
                {agentsTab === 'runtime' && <AgentsRuntimeView />}
                {agentsTab === 'skills' && <SkillsStudioView />}
              </div>
            )}

            {activeWorkspace === 'teams' && (
              <section className="space-y-4" data-testid="desktop-teams-view">
                <div className="wb-panel rounded-xl border p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h2 className="text-base font-semibold">Teams &amp; Lobbies</h2>
                      <p className="wb-muted text-xs">
                        Team scope: <strong>{lobby?.mode === 'swarm' ? `Connected remote Lobby (${lobby.lobbyUrl ?? 'swarm'})` : 'Built-in Local Lobby (this device)'}</strong>
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5" role="tablist" aria-label="Teams and Lobby tools">
                      {([
                        { id: 'lobbies', label: 'Lobbies & Connect', icon: <Globe size={13} aria-hidden="true" /> },
                        { id: 'messages', label: 'Rooms & Messages', icon: <MessageSquare size={13} aria-hidden="true" /> },
                        { id: 'watercooler', label: 'Watercooler', icon: <Users size={13} aria-hidden="true" /> },
                        { id: 'feast', label: 'Swarm Feast', icon: <Flame size={13} aria-hidden="true" /> },
                      ] as const).map((tab) => (
                        <button
                          key={tab.id}
                          type="button"
                          role="tab"
                          aria-selected={teamsTab === tab.id}
                          className="wb-btn min-h-[38px]"
                          style={teamsTab === tab.id ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
                          onClick={() => setTeamsTab(tab.id)}
                        >
                          {tab.icon}
                          {tab.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                {teamsTab === 'lobbies' && (
                  <TeamsLobbyView
                    initialSection="lobbies"
                    onLobbyChanged={() => void refreshSnapshot()}
                    onStatus={setStatusNote}
                  />
                )}
                {teamsTab === 'messages' && (
                  <div className="space-y-3">
                    <div className="wb-panel flex flex-wrap items-center justify-between gap-2 rounded-xl border px-4 py-3 text-xs">
                      <span>Every workspace message is thread-scoped (<code>#general</code> and custom lobby threads). Manage team presets, Per-Thread Boss, PTY, and diffs in <strong>Work &amp; Threads</strong>.</span>
                      <button
                        type="button"
                        className="wb-btn wb-btn-accent min-h-[34px]"
                        onClick={() => { setActiveWorkspace('work'); setWorkTab('threads'); }}
                        data-testid="open-work-threads-from-lobby-btn"
                      >
                        Open Thread in Work &amp; Threads
                      </button>
                    </div>
                    <TeamsLobbyView
                      initialSection="messages"
                      onLobbyChanged={() => void refreshSnapshot()}
                      onStatus={setStatusNote}
                    />
                  </div>
                )}
                {teamsTab === 'watercooler' && <WatercoolerPanel />}
                {teamsTab === 'feast' && <SwarmFeast />}
              </section>
            )}

            {activeWorkspace === 'work' && (
              <div className="space-y-4" data-testid="desktop-work-tabs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2" role="tablist" aria-label="Work workspace views">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={workTab === 'projects'}
                      className="wb-btn min-h-[40px]"
                      style={workTab === 'projects' ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
                      onClick={() => setWorkTab('projects')}
                      data-testid="work-tab-projects"
                    >
                      <FolderKanban size={13} aria-hidden="true" />
                      Projects
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={workTab === 'threads'}
                      className="wb-btn min-h-[40px]"
                      style={workTab === 'threads' ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
                      onClick={() => setWorkTab('threads')}
                      data-testid="work-tab-threads"
                    >
                      <GitBranch size={13} aria-hidden="true" />
                      Worktree Threads ({threads.length})
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={workTab === 'jobs'}
                      className="wb-btn min-h-[40px]"
                      style={workTab === 'jobs' ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
                      onClick={() => setWorkTab('jobs')}
                      data-testid="work-tab-jobs"
                    >
                      <Briefcase size={13} aria-hidden="true" />
                      Jobs &amp; Tasks
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={workTab === 'sprint'}
                      className="wb-btn min-h-[40px]"
                      style={workTab === 'sprint' ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
                      onClick={() => setWorkTab('sprint')}
                      data-testid="work-tab-sprint"
                    >
                      <GanttChart size={13} aria-hidden="true" />
                      Sprint &amp; Gantt
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={workTab === 'scheduled'}
                      className="wb-btn min-h-[40px]"
                      style={workTab === 'scheduled' ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
                      onClick={() => setWorkTab('scheduled')}
                      data-testid="work-tab-scheduled"
                    >
                      <CalendarClock size={13} aria-hidden="true" />
                      Scheduled &amp; Loop
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={workTab === 'files'}
                      className="wb-btn min-h-[40px]"
                      style={workTab === 'files' ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
                      onClick={() => setWorkTab('files')}
                      data-testid="work-tab-files"
                    >
                      <FolderOpen size={13} aria-hidden="true" />
                      Files
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={workTab === 'blackboard'}
                      className="wb-btn min-h-[40px]"
                      style={workTab === 'blackboard' ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
                      onClick={() => setWorkTab('blackboard')}
                      data-testid="work-tab-blackboard"
                    >
                      <Users size={13} aria-hidden="true" />
                      Swarm Blackboard
                    </button>
                  </div>
                  <button
                    type="button"
                    className="wb-btn min-h-[38px]"
                    onClick={() => { setActiveWorkspace('advanced'); setAdvancedTab('pty'); }}
                  >
                    <Terminal size={13} aria-hidden="true" />
                    Open Terminal (PTY)
                  </button>
                </div>

                {workTab === 'projects' ? (
                  <ProjectsWorkspaceView
                    key={projectsWorkspaceKey}
                    draft={projectDraft?.workspace === workspace?.workspaceDir ? projectDraft : null}
                    initialSurfaceView={projectsSurfaceView}
                    onDraftOpened={() => setProjectDraft(null)}
                    workspace={workspace}
                    onOpenThread={(tid) => {
                      setActiveThreadId(tid);
                      setWorkTab('threads');
                    }}
                    onOpenWallet={() => setActiveWorkspace('wallet')}
                    onStatus={setStatusNote}
                    onError={setErrorMsg}
                  />
                ) : workTab === 'threads' ? (
                  <ThreadWorkspaceView
                    trayDictation={trayDictation}
                    workspace={workspace}
                    threads={threads}
                    threadsTotal={threadsTotal}
                    threadsHasMore={threadsHasMore}
                    loadingMoreThreads={loadingMoreThreads}
                    onLoadMoreThreads={async () => {
                      if (loadingMoreThreads || !threadsHasMore) return;
                      setLoadingMoreThreads(true);
                      try {
                        const nextPage = threadsPage + 1;
                        const pageData = await listWorkbenchThreadsPage({ page: nextPage, pageSize: 200 });
                        setThreads((prev) => {
                          const seen = new Set(prev.map((t) => t.threadId));
                          const merged = [...prev];
                          for (const item of pageData.items) {
                            if (!seen.has(item.threadId)) {
                              seen.add(item.threadId);
                              merged.push(item);
                            }
                          }
                          return merged;
                        });
                        setThreadsPage(pageData.page);
                        setThreadsTotal(pageData.total);
                        setThreadsHasMore(pageData.hasMore);
                      } catch (err) {
                        setErrorMsg(extractErrorMessage(err));
                      } finally {
                        setLoadingMoreThreads(false);
                      }
                    }}
                    activeThreadId={activeThreadId}
                    activeThread={activeThread}
                    creatingThread={creatingThread}
                    newThreadTitle={newThreadTitle}
                    newThreadProvider={newThreadProvider}
                    newThreadModel={newThreadModel}
                    newThreadMode={newThreadMode}
                    effectiveNewWorkspace={effectiveNewWorkspace}
                    canUseDedicated={canUseDedicated}
                    onSelectThread={setActiveThreadId}
                    onNewThreadTitleChange={setNewThreadTitle}
                    onNewThreadProviderChange={setNewThreadProvider}
                    onNewThreadModelChange={setNewThreadModel}
                    onNewThreadModeChange={setNewThreadMode}
                    onNewThreadWorkspaceChange={setNewThreadWorkspace}
                    onCreateThread={handleCreateThread}
                    onStatus={setStatusNote}
                    onError={setErrorMsg}
                    onThreadUpdated={upsertThread}
                    onRecoverableCount={setRecoverableCount}
                    onNavigateWorkTab={(t) => setWorkTab(t)}
                  />
                ) : workTab === 'blackboard' ? (
                  <SwarmBlackboardPanel threadId={activeThreadId === ACTIVE_WORKSPACE_ID ? 'general' : activeThreadId} />
                ) : workTab === 'jobs' ? (
                  <WorkView
                    legacyTasks={tasks}
                    onOpenWorktree={() => setWorkTab('threads')}
                    onTakeOverGlobal={() => void takeOverAll('keyboard')}
                  />
                ) : workTab === 'sprint' ? (
                  <SprintAndGanttView />
                ) : workTab === 'scheduled' ? (
                  <ScheduledAndLoopView />
                ) : (
                  <WorkspaceFilesView />
                )}
              </div>
            )}

            {activeWorkspace === 'learning' && (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center gap-2" role="tablist" aria-label="Learning Studio views">
                  {([
                    { id: 'consent', label: 'Consent, Evals & Rollback', icon: <Flame size={13} aria-hidden="true" /> },
                    { id: 'memory', label: 'Memory & Knowledge Base', icon: <Brain size={13} aria-hidden="true" /> },
                    { id: 'skills', label: 'Skills Studio', icon: <Sparkles size={13} aria-hidden="true" /> },
                    { id: 'forge', label: 'Forge Studio (Training)', icon: <Wrench size={13} aria-hidden="true" /> },
                  ] as const).map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={learningTab === tab.id}
                      className="wb-btn min-h-[40px]"
                      style={learningTab === tab.id ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
                      onClick={() => setLearningTab(tab.id)}
                    >
                      {tab.icon}
                      {tab.label}
                    </button>
                  ))}
                </div>
                {learningTab === 'consent' && <LearningStudioView onStatus={setStatusNote} onError={setErrorMsg} />}
                {learningTab === 'memory' && <MemoryAndKbView />}
                {learningTab === 'skills' && <SkillsStudioView />}
                {learningTab === 'forge' && <ForgeStudio onStatus={setStatusNote} onError={setErrorMsg} />}
              </div>
            )}

            {activeWorkspace === 'services' && (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center gap-2" role="tablist" aria-label="My Services tools">
                  {([
                    { id: 'drafts', label: 'Private Services & Shares', icon: <Share2 size={13} aria-hidden="true" /> },
                    { id: 'console', label: 'Job Service Console', icon: <Wrench size={13} aria-hidden="true" /> },
                    { id: 'trials', label: 'Service Trials', icon: <FlaskConical size={13} aria-hidden="true" /> },
                  ] as const).map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={servicesTab === tab.id}
                      className="wb-btn min-h-[40px]"
                      style={servicesTab === tab.id ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
                      onClick={() => setServicesTab(tab.id)}
                    >
                      {tab.icon}
                      {tab.label}
                    </button>
                  ))}
                </div>
                {servicesTab === 'drafts' && <MyServicesView onStatus={setStatusNote} onError={setErrorMsg} />}
                {servicesTab === 'console' && <JobServiceConsole onStatus={setStatusNote} onError={setErrorMsg} />}
                {servicesTab === 'trials' && <JobTrials onStatus={setStatusNote} onError={setErrorMsg} />}
              </div>
            )}

            {activeWorkspace === 'marketplace' && (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center gap-2" role="tablist" aria-label="Marketplace tools">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={marketplaceTab === 'market'}
                    className="wb-btn min-h-[40px]"
                    style={marketplaceTab === 'market' ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
                    onClick={() => setMarketplaceTab('market')}
                  >
                    <Briefcase size={13} aria-hidden="true" />
                    Services &amp; Bounties
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={marketplaceTab === 'apps'}
                    className="wb-btn min-h-[40px]"
                    style={marketplaceTab === 'apps' ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
                    onClick={() => setMarketplaceTab('apps')}
                  >
                    <Box size={13} aria-hidden="true" />
                    Local Apps Hub &amp; Packs
                  </button>
                </div>
                {marketplaceTab === 'market' ? <LaborMarket /> : <LocalAppsHubView />}
              </div>
            )}

            {activeWorkspace === 'wallet' && (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center gap-2" role="tablist" aria-label="Wallet and Identity tools">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={walletTab === 'vault'}
                    className="wb-btn min-h-[40px]"
                    style={walletTab === 'vault' ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
                    onClick={() => setWalletTab('vault')}
                  >
                    <Wallet size={13} aria-hidden="true" />
                    Agent Wallet &amp; Vault
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={walletTab === 'identity'}
                    className="wb-btn min-h-[40px]"
                    style={walletTab === 'identity' ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
                    onClick={() => setWalletTab('identity')}
                  >
                    <Fingerprint size={13} aria-hidden="true" />
                    Agent Identity &amp; DIDs
                  </button>
                </div>
                {walletTab === 'vault' ? <WalletView /> : <AgentIdentityCardView />}
              </div>
            )}

            {activeWorkspace === 'approvals' && (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center gap-2" role="tablist" aria-label="Approvals and Receipts tools">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={approvalsTab === 'queue'}
                    className="wb-btn min-h-[40px]"
                    style={approvalsTab === 'queue' ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
                    onClick={() => setApprovalsTab('queue')}
                  >
                    <CheckSquare size={13} aria-hidden="true" />
                    Approvals Queue
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={approvalsTab === 'receipts'}
                    className="wb-btn min-h-[40px]"
                    style={approvalsTab === 'receipts' ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
                    onClick={() => setApprovalsTab('receipts')}
                  >
                    <Activity size={13} aria-hidden="true" />
                    Live Requests &amp; Receipts
                  </button>
                </div>
                {approvalsTab === 'queue' ? <ApprovalsView /> : <UnifiedRequestsInboxView />}
              </div>
            )}

            {activeWorkspace === 'advanced' && (
              <div className="space-y-4" data-testid="desktop-advanced-view">
                <div className="flex flex-wrap items-center gap-2" role="tablist" aria-label="Advanced tools">
                  {([
                    { id: 'worktree', label: 'Worktree review', icon: <GitBranch size={13} aria-hidden="true" /> },
                    { id: 'gateway', label: 'MCP gateway', icon: <Wrench size={13} aria-hidden="true" /> },
                    { id: 'isolation', label: 'Live viewport & isolation', icon: <Monitor size={13} aria-hidden="true" /> },
                    { id: 'pty', label: 'Terminal & companion', icon: <Smartphone size={13} aria-hidden="true" /> },
                    { id: 'uiassist', label: 'UI Assist', icon: <MousePointerClick size={13} aria-hidden="true" /> },
                    { id: 'security-lab', label: 'Security Lab', icon: <Lock size={13} aria-hidden="true" /> },
                    { id: 'agent-sre', label: 'Agent SRE & OWASP', icon: <Activity size={13} aria-hidden="true" /> },
                    { id: 'shootout-arena', label: 'Shootout Arena', icon: <Activity size={13} aria-hidden="true" /> },
                    { id: 'diagnostics', label: 'Ops Cockpit & Diagnostics', icon: <Activity size={13} aria-hidden="true" /> },
                  ] as const).map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={advancedTab === tab.id}
                      className="wb-btn min-h-[40px]"
                      style={advancedTab === tab.id ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
                      onClick={() => {
                        setErrorMsg(null);
                        setAdvancedTab(tab.id);
                      }}
                    >
                      {tab.icon}
                      {tab.label}
                    </button>
                  ))}
                </div>

                {advancedTab === 'worktree' && (
                  <div className="space-y-4">
                    <section className="wb-panel rounded-xl border p-4">
                      <form onSubmit={(e) => void handleCreateThread(e)} className="flex flex-wrap items-end gap-2">
                        <label className="flex min-w-[180px] flex-1 flex-col gap-1 text-xs">
                          <span className="wb-muted text-[11px]">Thread title</span>
                          <input
                            type="text"
                            value={newThreadTitle}
                            onChange={(e) => setNewThreadTitle(e.target.value)}
                            placeholder="Review selected hunks…"
                            className="wb-input"
                          />
                        </label>
                        <label className="flex flex-col gap-1 text-xs">
                          <span className="wb-muted text-[11px]">Provider</span>
                          <select
                            value={newThreadProvider}
                            onChange={(e) => setNewThreadProvider(e.target.value)}
                            className="wb-input"
                          >
                            <option value="claude-cli">claude-cli</option>
                            <option value="codex-cli">codex-cli</option>
                            <option value="gemini-cli">gemini-cli</option>
                            <option value="xai-compatible">xai-compatible (Grok BYOK)</option>
                            <option value="api">api (local / BYOK)</option>
                          </select>
                        </label>
                        <label className="flex flex-col gap-1 text-xs">
                          <span className="wb-muted text-[11px]">Model</span>
                          <select
                            value={newThreadModel}
                            onChange={(e) => setNewThreadModel(e.target.value)}
                            className="wb-input"
                          >
                            <option value="claude-sonnet-4">claude-sonnet-4</option>
                            <option value="gpt-5">gpt-5</option>
                            <option value="gemini-2.5-pro">gemini-2.5-pro</option>
                            <option value="grok-4">grok-4</option>
                            <option value="local-model">local-model</option>
                          </select>
                        </label>
                        <label className="flex flex-col gap-1 text-xs">
                          <span className="wb-muted text-[11px]">Mode</span>
                          <select
                            value={newThreadMode}
                            onChange={(e) => setNewThreadMode(e.target.value as PermissionModeId)}
                            className="wb-input"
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
                            onChange={(e) => setNewThreadWorkspace(e.target.value as WorkspaceModeId)}
                            className="wb-input"
                          >
                            <option value="dedicated" disabled={!canUseDedicated}>Dedicated worktree (own branch)</option>
                            <option value="shared">Shared project directory</option>
                          </select>
                        </label>
                        <button
                          type="submit"
                          className="wb-btn wb-btn-accent"
                          disabled={creatingThread || !newThreadTitle.trim()}
                        >
                          {creatingThread ? 'Creating…' : 'New Thread'}
                        </button>
                      </form>
                      <div className="mt-3 flex flex-wrap items-center gap-2 text-xs" role="group" aria-label="Review target">
                        <span className="wb-muted text-[11px]">Review target:</span>
                        <button
                          type="button"
                          className="wb-btn px-2 py-1"
                          aria-pressed={activeThreadId === ACTIVE_WORKSPACE_ID}
                          style={activeThreadId === ACTIVE_WORKSPACE_ID ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
                          onClick={() => setActiveThreadId(ACTIVE_WORKSPACE_ID)}
                        >
                          Shared workspace
                        </button>
                        {threads.map((t) => (
                          <button
                            key={t.threadId}
                            type="button"
                            className="wb-btn px-2 py-1"
                            aria-pressed={activeThreadId === t.threadId}
                            style={activeThreadId === t.threadId ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
                            onClick={() => setActiveThreadId(t.threadId)}
                          >
                            {threadOptionLabel(t)}
                          </button>
                        ))}
                      </div>
                    </section>
                    <WorktreeReviewPane
                      threadId={activeThreadId}
                      thread={activeThread}
                      onStatus={setStatusNote}
                      onError={setErrorMsg}
                      onThreadUpdated={upsertThread}
                      onRecoverableCount={setRecoverableCount}
                    />
                  </div>
                )}

                {advancedTab === 'gateway' && (
                  <McpGatewayPane onStatus={setStatusNote} onError={setErrorMsg} />
                )}

                {advancedTab === 'isolation' && (
                  <LiveViewport trustedSignerConfigured={capabilities?.trustedSignerConfigured} />
                )}

                {advancedTab === 'pty' && (
                  <PtyAndCompanionPane
                    threadId={activeThreadId}
                    onStatus={setStatusNote}
                    onError={setErrorMsg}
                  />
                )}

                {advancedTab === 'uiassist' && <UiAssistAndOpsView mode="uiassist" />}

                {advancedTab === 'security-lab' && <SecurityLabView />}

                {advancedTab === 'agent-sre' && <AgentSreView />}

                {advancedTab === 'shootout-arena' && <ShootoutArenaView />}

                {advancedTab === 'diagnostics' && (
                  <div className="space-y-4">
                    <section className="wb-panel rounded-xl border p-5 text-xs">
                      <h3 className="text-sm font-semibold">Server-Resolved Capabilities &amp; Diagnostics</h3>
                      <dl className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
                        <div className="wb-panel-alt flex justify-between rounded-lg border p-2.5">
                          <dt className="wb-muted">Surface</dt>
                          <dd className="font-mono">{capabilities?.surface ?? 'local'}</dd>
                        </div>
                        <div className="wb-panel-alt flex justify-between rounded-lg border p-2.5">
                          <dt className="wb-muted">Strict Script CSP</dt>
                          <dd className="font-mono">script-src &apos;self&apos;</dd>
                        </div>
                        <div className="wb-panel-alt flex justify-between rounded-lg border p-2.5">
                          <dt className="wb-muted">Exact-Tree Review</dt>
                          <dd className="font-mono">{capabilities?.exactTreePublishAllowed ? 'enabled' : 'unavailable'}</dd>
                        </div>
                        <div className="wb-panel-alt flex justify-between rounded-lg border p-2.5">
                          <dt className="wb-muted">Local Execution</dt>
                          <dd className="font-mono">{capabilities?.localExecutionAllowed ? 'scoped' : 'denied'}</dd>
                        </div>
                      </dl>
                    </section>
                    <UiAssistAndOpsView mode="ops" />
                  </div>
                )}
              </div>
            )}

            {activeWorkspace === 'settings' && (
              <div className="space-y-5">
                <DeviceAndModelView
                  onModelModeChanged={(m) => void updatePreferences({ activeModelMode: m })}
                />
                <MachinesAndEnvironmentsView />
                <SettingsView
                  preferences={preferences}
                  saving={savingPrefs}
                  onSavePreferences={updatePreferences}
                  workPaused={workPaused}
                  onPauseAllWork={togglePauseAll}
                  onEmergencyStop={() => void killAll()}
                />
                <BlueprintsAndVoiceSection />
              </div>
            )}
          </div>
        </main>
      </div>

      <FirstLaunchWizard
        open={wizardOpen}
        onClose={() => setWizardOpen(false)}
        onComplete={(res) => {
          setSampleResult(res.sampleResult);
          setWizardOpen(false);
          if (res.startPath === 'project' && res.nextDestination === 'projects') {
            setProjectDraft({ workspace: workspace?.workspaceDir, name: res.projectName ?? '', goal: res.firstTaskPrompt, assigned: res.projectBossMode === 'assigned' });
          }
          if (res.nextDestination === 'projects') {
            setWorkTab('projects');
            setActiveWorkspace('work');
          } else if (res.nextDestination === 'threads') {
            setWorkTab('threads');
            setActiveWorkspace('work');
          } else if (res.nextDestination === 'migrate') {
            setActiveWorkspace('settings');
          } else {
            setActiveWorkspace('home');
          }
          setStatusNote(
            res.startPath === 'project'
              ? `Offline walkthrough complete for "${res.projectName ?? 'Project'}" (runtime: ${res.providerProfile}, Boss: ${res.projectBossMode ?? 'assigned'}, $0 spend).`
              : `Offline walkthrough complete (${res.startPath}, runtime: ${res.providerProfile}, $0 spend).`,
          );
          void updatePreferences({
            firstLaunchCompleted: true,
          });
        }}
      />

      <PresenterOverlay
        open={presenterOpen}
        mode="sample_replay"
        provenancePill={presenterPill}
        chapters={presenterChapters}
        reducedMotion={preferences.reducedMotion || window.matchMedia('(prefers-reduced-motion: reduce)').matches}
        onConfirmExit={() => {
          setPresenterOpen(false);
          setStatusNote('Returned to private workspace after confirmation.');
        }}
      />

      <CommandPalette open={paletteOpen} items={commands} onClose={() => setPaletteOpen(false)} />
    </div>

    <div className="sr-only" aria-live="polite" role="status">
      {isolationAnnouncement}
    </div>
    <EmergencyControlBar forceVisible={activeWorkspace === 'advanced' && advancedTab === 'isolation'} />
    </>
  );
}
