// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Bot,
  Command,
  ExternalLink,
  Flame,
  GitBranch,
  Lock,
  Monitor,
  Moon,
  RefreshCw,
  Search,
  ShieldCheck,
  Smartphone,
  Sun,
  Wallet,
  Wrench,
} from 'lucide-react';
import {
  createWorkbenchThread,
  extractErrorMessage,
  loadWorkbenchSnapshot,
  type AgentSummary,
  type LobbyStatusSummary,
  type TaskSummary,
  type WorkbenchCapabilities,
  type WorkbenchThreadSummary,
} from './api';
import { CommandPalette, type CommandItem } from './components/CommandPalette';
import { Toaster } from './components/Toast';
import { WorktreeReviewPane } from './components/WorktreeReviewPane';
import { McpGatewayPane } from './components/McpGatewayPane';
import { PtyAndCompanionPane } from './components/PtyAndCompanionPane';
import { ForgeStudio } from './views/ForgeStudio';
import { LiveViewport } from './views/LiveViewport';
import { SwarmFeast } from './views/SwarmFeast';
import {
  EmergencyControlBar,
  IsolationControlProvider,
  TAKEOVER_ALT_SHORTCUT,
  TAKEOVER_SHORTCUT,
  useIsolationControl,
} from './isolation/IsolationControl';

type ThemeMode = 'dark' | 'light';
type PermissionModeId = 'supervised' | 'auto-accept-edits' | 'policy-auto' | 'full-access';
type WorkbenchSection = 'threads' | 'forge' | 'isolation' | 'feast' | 'gateway' | 'pty' | 'roster' | 'tasks';

const PERMISSION_MODES: ReadonlyArray<{ id: PermissionModeId; label: string; hint: string }> = [
  { id: 'supervised', label: 'Supervised', hint: 'Ask before edits and commands' },
  { id: 'auto-accept-edits', label: 'Auto-Edits', hint: 'Auto-apply worktree edits; gate shell and PRs' },
  { id: 'policy-auto', label: 'Policy-Auto', hint: 'Policy-gated edits and checks; receipt required to publish' },
  { id: 'full-access', label: 'Full Access', hint: 'Worktree autonomy; DecisionReceipts remain enforced' },
];

const LEGACY_SHORTCUTS: ReadonlyArray<{ id: string; label: string; tab: string }> = [
  { id: 'agents', label: 'Agents & Skill Studio', tab: 'agents' },
  { id: 'lobby', label: 'Swarm Lobby', tab: 'lobby' },
  { id: 'tasks', label: 'Tasks & DAG', tab: 'tasks' },
  { id: 'requests', label: 'Approvals & Receipts', tab: 'requests' },
  { id: 'memory', label: 'Memory & Self-Learning', tab: 'memory' },
  { id: 'identity', label: 'Agent ID & Wallets', tab: 'identity' },
];

export function App() {
  return (
    <IsolationControlProvider>
      <WorkbenchApp />
      {/* Outside the (possibly inert) shell so `toast.error` notices stay reachable and announced. */}
      <Toaster />
    </IsolationControlProvider>
  );
}

function WorkbenchApp() {
  // Global Human Take Over (Ctrl/Cmd+Shift+T and Ctrl/Cmd+Shift+Y) is registered by the
  // provider for every section; the modal layer makes this shell inert except the emergency bar.
  const { modalOpen, announcement: isolationAnnouncement, takeOverAll, killAll } = useIsolationControl();
  const [theme, setTheme] = useState<ThemeMode>(() => {
    try {
      const saved = window.localStorage.getItem('agent-os-workbench-theme');
      return saved === 'light' ? 'light' : 'dark';
    } catch {
      return 'dark';
    }
  });
  const [section, setSection] = useState<WorkbenchSection>('threads');
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [agentQuery, setAgentQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState('Initializing local workbench connection…');
  const [capabilities, setCapabilities] = useState<WorkbenchCapabilities | null>(null);
  const [agents, setAgents] = useState<AgentSummary[]>([]);
  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  const [threads, setThreads] = useState<WorkbenchThreadSummary[]>([]);
  const [activeThreadId, setActiveThreadId] = useState<string>('active-workspace');
  const [creatingThread, setCreatingThread] = useState(false);
  const [newThreadTitle, setNewThreadTitle] = useState('');
  const [newThreadProvider, setNewThreadProvider] = useState('claude-cli');
  const [newThreadModel, setNewThreadModel] = useState('claude-sonnet-4');
  const [newThreadMode, setNewThreadMode] = useState<PermissionModeId>('supervised');
  const [lobby, setLobby] = useState<LobbyStatusSummary | null>(null);
  const [lastRefreshed, setLastRefreshed] = useState<string | null>(null);
  const activeAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      window.localStorage.setItem('agent-os-workbench-theme', theme);
    } catch {
      // Ignore storage errors in restricted contexts
    }
  }, [theme]);

  const refreshSnapshot = useCallback(async () => {
    activeAbortRef.current?.abort();
    const controller = new AbortController();
    activeAbortRef.current = controller;
    setLoading(true);
    setErrorMsg(null);
    setStatusNote('Loading workbench capabilities and workspace snapshot…');
    try {
      const snap = await loadWorkbenchSnapshot(controller.signal);
      setCapabilities(snap.capabilities);
      setAgents(snap.agents);
      setTasks(snap.tasks);
      setThreads(snap.threads);
      setLobby(snap.lobby);
      setLastRefreshed(new Date().toLocaleTimeString());
      setStatusNote(
        `Connected (${snap.capabilities.surface} surface) · ${snap.agents.length} specialists loaded · legacy fallback ready`,
      );
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        setStatusNote('Refresh cancelled.');
        return;
      }
      const message = extractErrorMessage(err);
      setErrorMsg(`Operation failed: ${message}`);
      setStatusNote(`Could not refresh workbench state: ${message}`);
    } finally {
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
        setPaletteOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const filteredAgents = useMemo(() => {
    const q = agentQuery.trim().toLowerCase();
    if (!q) return agents.slice(0, 36);
    return agents
      .filter(
        (a) =>
          a.slug.toLowerCase().includes(q)
          || a.name.toLowerCase().includes(q)
          || (a.role ?? '').toLowerCase().includes(q)
          || (a.description ?? '').toLowerCase().includes(q),
      )
      .slice(0, 36);
  }, [agents, agentQuery]);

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
      });
      setThreads((prev) => [created, ...prev]);
      setActiveThreadId(created.threadId);
      setNewThreadTitle('');
      setStatusNote(`Created thread ${created.title} (${created.threadId}).`);
    } catch (err) {
      setErrorMsg(`Operation failed: ${extractErrorMessage(err)}`);
    } finally {
      setCreatingThread(false);
    }
  }, [newThreadModel, newThreadMode, newThreadProvider, newThreadTitle]);

  const legacyHref = capabilities?.legacyFallbackPath ?? '/?legacy=1';

  const commands: CommandItem[] = useMemo(
    () => [
      { id: 'view-threads', label: 'Show Worktree Threads', group: 'View', action: () => setSection('threads') },
      { id: 'view-forge', label: 'Open Forge Studio (Local LLM)', group: 'View', action: () => setSection('forge') },
      { id: 'view-isolation', label: 'Open Live Viewport & Isolation', group: 'View', action: () => setSection('isolation') },
      { id: 'view-feast', label: 'Open Swarm Feast, Watercooler & Red/Blue', group: 'View', action: () => setSection('feast') },
      { id: 'view-gateway', label: 'Open Unified MCP Gateway', group: 'View', action: () => setSection('gateway') },
      { id: 'view-pty', label: 'Open Scoped PTY & Companion Grants', group: 'View', action: () => setSection('pty') },
      { id: 'view-roster', label: 'Search Specialist Roster', group: 'View', action: () => setSection('roster') },
      { id: 'view-tasks', label: 'Show Workspace Tasks', group: 'View', action: () => setSection('tasks') },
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
      { id: 'refresh', label: 'Refresh Workbench Snapshot', group: 'Actions', hint: 'GET', action: () => void refreshSnapshot() },
      {
        id: 'theme',
        label: theme === 'dark' ? 'Switch to Light Theme' : 'Switch to Dark Theme',
        group: 'Preferences',
        action: () => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark')),
      },
      {
        id: 'legacy',
        label: 'Open Legacy Panel (?legacy=1)',
        group: 'Fallback',
        hint: 'legacy=1',
        action: () => {
          window.location.assign(legacyHref);
        },
      },
    ],
    [killAll, legacyHref, refreshSnapshot, takeOverAll, theme],
  );

  const surfaceBadge = capabilities?.surface ?? 'local';

  return (
    <>
    <div className="flex h-full flex-col" inert={modalOpen}>
      {/* Top Bar */}
      <header
        className="wb-panel flex shrink-0 items-center justify-between gap-3 border-b px-4 py-2.5"
        aria-label="Workbench header"
      >
        <div className="flex min-w-0 items-center gap-3">
          <div
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg"
            style={{ background: 'linear-gradient(135deg, #00e5d4, #318cff 55%, #9b5cff)' }}
            aria-hidden="true"
          >
            <ShieldCheck size={16} color="#04131c" strokeWidth={2.4} />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h1 className="truncate text-sm font-semibold tracking-tight">Agent OS Workbench</h1>
              <span
                className="rounded px-1.5 py-0.5 font-mono text-[10px] font-medium uppercase"
                style={{
                  background: 'var(--wb-surface-2)',
                  color: 'var(--wb-accent)',
                  border: '1px solid var(--wb-border)',
                }}
              >
                {surfaceBadge} · PR 1
              </span>
            </div>
            <p className="wb-muted truncate text-[11px]">
              Zero-CDN offline build · strict script CSP · legacy default preserved
            </p>
          </div>
        </div>

        {/* Permission mode preview bar (enforced/wired to publication in PR 2) */}
        <div
          className="hidden items-center gap-1 rounded-lg border p-0.5 xl:flex"
          role="group"
          aria-label="Permission modes preview (wired to publication in Sprint 37.1.0 PR 2)"
          style={{ borderColor: 'var(--wb-border)', background: 'var(--wb-surface-2)' }}
        >
          {PERMISSION_MODES.map((mode) => {
            const active = mode.id === 'supervised';
            return (
              <span
                key={mode.id}
                title={mode.hint}
                className="rounded-md px-2 py-1 text-[11px] font-medium"
                style={{
                  background: active ? 'var(--wb-surface)' : 'transparent',
                  color: active ? 'var(--wb-text)' : 'var(--wb-text-muted)',
                  border: active ? '1px solid var(--wb-border-strong)' : '1px solid transparent',
                }}
              >
                {mode.label}
              </span>
            );
          })}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            className="wb-btn"
            onClick={() => setPaletteOpen(true)}
            aria-label="Open command palette"
          >
            <Command size={13} aria-hidden="true" />
            <span className="hidden sm:inline">Commands</span>
            <kbd className="wb-muted font-mono text-[10px]">Ctrl+K</kbd>
          </button>

          <button
            type="button"
            className="wb-btn"
            onClick={() => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))}
            aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
          >
            {theme === 'dark' ? <Sun size={14} aria-hidden="true" /> : <Moon size={14} aria-hidden="true" />}
          </button>

          <a className="wb-btn" href={legacyHref}>
            <ExternalLink size={13} aria-hidden="true" />
            <span className="hidden md:inline">Legacy Panel</span>
          </a>
        </div>
      </header>

      {/* Screen-reader live status & error banner */}
      <div className="sr-only" aria-live="polite" role="status">
        {statusNote}
      </div>
      {errorMsg && (
        <div
          role="alert"
          className="flex shrink-0 items-center justify-between border-b px-4 py-2 text-xs"
          style={{
            borderColor: 'var(--wb-border)',
            background: 'rgba(251, 113, 133, 0.12)',
            color: 'var(--wb-danger)',
          }}
        >
          <span>{errorMsg}</span>
          <button type="button" className="wb-btn px-2 py-1" onClick={() => setErrorMsg(null)}>
            Dismiss
          </button>
        </div>
      )}

      {/* Main 3-pane layout */}
      <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[248px_minmax(0,1fr)_310px]">
        {/* Left Navigation Sidebar */}
        <nav
          className="wb-panel flex min-h-0 flex-col border-b p-3 lg:border-r lg:border-b-0"
          aria-label="Workbench navigation"
        >
          <div className="mb-2 flex items-center justify-between">
            <span className="wb-muted text-[11px] font-semibold tracking-wider uppercase">Workspace</span>
            <button
              type="button"
              className="wb-btn px-1.5 py-1"
              onClick={() => void refreshSnapshot()}
              aria-label="Refresh workspace snapshot"
              title="Refresh snapshot"
            >
              <RefreshCw size={12} className={loading ? 'animate-spin' : ''} aria-hidden="true" />
            </button>
          </div>

          <div className="space-y-1">
            <button
              type="button"
              className="wb-btn w-full justify-start"
              aria-current={section === 'threads' ? 'page' : undefined}
              style={section === 'threads' ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
              onClick={() => setSection('threads')}
            >
              <GitBranch size={14} aria-hidden="true" />
              Worktree Threads
            </button>
            <button
              type="button"
              className="wb-btn w-full justify-start"
              aria-current={section === 'gateway' ? 'page' : undefined}
              style={section === 'gateway' ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
              onClick={() => setSection('gateway')}
            >
              <Wrench size={14} aria-hidden="true" />
              MCP Gateway
            </button>
            <button
              type="button"
              className="wb-btn w-full justify-start"
              aria-current={section === 'pty' ? 'page' : undefined}
              style={section === 'pty' ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
              onClick={() => setSection('pty')}
            >
              <Smartphone size={14} aria-hidden="true" />
              PTY &amp; Companion
            </button>
            <button
              type="button"
              className="wb-btn w-full justify-start"
              aria-current={section === 'forge' ? 'page' : undefined}
              style={section === 'forge' ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
              onClick={() => setSection('forge')}
            >
              <Flame size={14} aria-hidden="true" />
              Forge Studio
            </button>
            <button
              type="button"
              className="wb-btn w-full justify-start"
              aria-current={section === 'isolation' ? 'page' : undefined}
              style={section === 'isolation' ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
              onClick={() => setSection('isolation')}
            >
              <Monitor size={14} aria-hidden="true" />
              Live Viewport
            </button>
            <button
              type="button"
              className="wb-btn w-full justify-start"
              aria-current={section === 'feast' ? 'page' : undefined}
              style={section === 'feast' ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
              onClick={() => setSection('feast')}
            >
              <Activity size={14} aria-hidden="true" />
              Swarm Feast
            </button>
            <button
              type="button"
              className="wb-btn w-full justify-start"
              aria-current={section === 'roster' ? 'page' : undefined}
              style={section === 'roster' ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
              onClick={() => setSection('roster')}
            >
              <Bot size={14} aria-hidden="true" />
              Specialists ({agents.length})
            </button>
            <button
              type="button"
              className="wb-btn w-full justify-start"
              aria-current={section === 'tasks' ? 'page' : undefined}
              style={section === 'tasks' ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
              onClick={() => setSection('tasks')}
            >
              <Activity size={14} aria-hidden="true" />
              Tasks ({tasks.length})
            </button>
          </div>

          <div className="mt-6">
            <div className="wb-muted mb-2 text-[11px] font-semibold tracking-wider uppercase">
              Full Legacy Drawers
            </div>
            <ul className="space-y-1">
              {LEGACY_SHORTCUTS.map((link) => (
                <li key={link.id}>
                  <a
                    href={`${legacyHref}#${link.tab}`}
                    className="flex items-center justify-between rounded-md px-2.5 py-1.5 text-xs transition-colors hover:underline"
                    style={{ color: 'var(--wb-text-muted)' }}
                  >
                    <span>{link.label}</span>
                    <ExternalLink size={11} aria-hidden="true" />
                  </a>
                </li>
              ))}
            </ul>
          </div>

          <div className="wb-panel-alt mt-auto rounded-lg border p-2.5 text-[11px]">
            <div className="flex items-center gap-1.5 font-medium">
              <Lock size={12} style={{ color: 'var(--wb-success)' }} aria-hidden="true" />
              <span>Legacy Default Active</span>
            </div>
            <p className="wb-muted mt-1 leading-relaxed">
              <code>/</code> continues serving the verified legacy panel until installed offline checks complete.
            </p>
          </div>
        </nav>

        {/* Center Main Stage */}
        <main className="min-h-0 overflow-y-auto p-5" aria-label="Workbench main view">
          <div className="mx-auto max-w-4xl space-y-5 pb-20">
            <section className="wb-panel rounded-xl border p-5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h2 className="text-lg font-semibold tracking-tight">
                    Sprint 37.1.0 Foundation — Packaged Workbench Shell
                  </h2>
                  <p className="wb-muted mt-1 max-w-2xl text-sm leading-relaxed">
                    Compiled offline React 19 UI with bundled Inter &amp; JetBrains Mono fonts, strict{' '}
                    <code className="font-mono text-xs">script-src &apos;self&apos;</code> CSP, and server-resolved
                    capabilities.
                  </p>
                </div>
                <button
                  type="button"
                  className="wb-btn wb-btn-accent"
                  disabled={loading}
                  onClick={() => void refreshSnapshot()}
                >
                  <RefreshCw size={13} className={loading ? 'animate-spin' : ''} aria-hidden="true" />
                  {loading ? 'Refreshing…' : 'Sync State'}
                </button>
              </div>

              <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="wb-panel-alt rounded-lg border p-3">
                  <div className="wb-muted text-[11px]">Surface</div>
                  <div className="mt-1 font-mono text-sm font-medium">
                    {capabilities?.surface ?? 'connecting…'}
                  </div>
                </div>
                <div className="wb-panel-alt rounded-lg border p-3">
                  <div className="wb-muted text-[11px]">Specialists Loaded</div>
                  <div className="mt-1 font-mono text-sm font-medium">{agents.length}</div>
                </div>
                <div className="wb-panel-alt rounded-lg border p-3">
                  <div className="wb-muted text-[11px]">Lobby Mode</div>
                  <div className="mt-1 font-mono text-sm font-medium">
                    {lobby?.mode ?? (lobby?.connected ? 'connected' : 'local')}
                  </div>
                </div>
              </div>
            </section>

            {section === 'threads' && (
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
                        className="wb-panel-alt rounded-lg border px-2.5 py-1.5 text-xs"
                      />
                    </label>
                    <label className="flex flex-col gap-1 text-xs">
                      <span className="wb-muted text-[11px]">Provider</span>
                      <select
                        value={newThreadProvider}
                        onChange={(e) => setNewThreadProvider(e.target.value)}
                        className="wb-panel-alt rounded-lg border px-2 py-1.5 text-xs"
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
                        className="wb-panel-alt rounded-lg border px-2 py-1.5 text-xs"
                      >
                        <option value="claude-sonnet-4">claude-sonnet-4</option>
                        <option value="gpt-5">gpt-5</option>
                        <option value="gemini-2.5-pro">gemini-2.5-pro</option>
                        <option value="grok-4">grok-4</option>
                        <option value="grok-3">grok-3</option>
                        <option value="grok-3-mini">grok-3-mini</option>
                        <option value="local-model">local-model</option>
                      </select>
                    </label>
                    <label className="flex flex-col gap-1 text-xs">
                      <span className="wb-muted text-[11px]">Mode</span>
                      <select
                        value={newThreadMode}
                        onChange={(e) => setNewThreadMode(e.target.value as PermissionModeId)}
                        className="wb-panel-alt rounded-lg border px-2 py-1.5 text-xs"
                      >
                        {PERMISSION_MODES.map((m) => (
                          <option key={m.id} value={m.id}>{m.label}</option>
                        ))}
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

                  <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
                    <span className="wb-muted text-[11px]">Review target:</span>
                    <button
                      type="button"
                      className="wb-btn px-2 py-1"
                      style={activeThreadId === 'active-workspace' ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
                      onClick={() => setActiveThreadId('active-workspace')}
                    >
                      active-workspace
                    </button>
                    {threads.map((t) => (
                      <button
                        key={t.threadId}
                        type="button"
                        className="wb-btn px-2 py-1"
                        style={activeThreadId === t.threadId ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
                        onClick={() => setActiveThreadId(t.threadId)}
                      >
                        {t.title}
                      </button>
                    ))}
                  </div>
                </section>

                <WorktreeReviewPane
                  threadId={activeThreadId}
                  onStatus={setStatusNote}
                  onError={setErrorMsg}
                />
              </div>
            )}

            {section === 'gateway' && (
              <McpGatewayPane onStatus={setStatusNote} onError={setErrorMsg} />
            )}

            {section === 'forge' && (
              <ForgeStudio onStatus={setStatusNote} onError={setErrorMsg} />
            )}

            {section === 'isolation' && (
              <LiveViewport trustedSignerConfigured={capabilities?.trustedSignerConfigured} />
            )}

            {section === 'feast' && (
              <SwarmFeast />
            )}

            {section === 'pty' && (
              <PtyAndCompanionPane
                threadId={activeThreadId}
                onStatus={setStatusNote}
                onError={setErrorMsg}
              />
            )}

            {section === 'roster' && (
              <section className="wb-panel rounded-xl border p-5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold">Specialist Catalog</h3>
                  <div className="wb-panel-alt flex items-center gap-2 rounded-lg border px-2.5 py-1.5">
                    <Search size={13} className="wb-muted" aria-hidden="true" />
                    <input
                      type="search"
                      value={agentQuery}
                      onChange={(e) => setAgentQuery(e.target.value)}
                      placeholder="Filter specialists…"
                      aria-label="Filter specialist catalog"
                      className="bg-transparent text-xs outline-none"
                      style={{ color: 'var(--wb-text)' }}
                    />
                  </div>
                </div>
                <div className="mt-3 grid gap-2 sm:grid-cols-2">
                  {filteredAgents.length === 0 ? (
                    <p className="wb-muted col-span-2 py-6 text-center text-xs">
                      {loading ? 'Loading specialist catalog…' : 'No matching specialists found.'}
                    </p>
                  ) : (
                    filteredAgents.map((agent) => (
                      <div key={agent.slug} className="wb-panel-alt rounded-lg border p-3">
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate text-xs font-semibold">{agent.name}</span>
                          {agent.source && (
                            <span className="wb-muted font-mono text-[10px]">{agent.source}</span>
                          )}
                        </div>
                        <div className="wb-muted mt-0.5 truncate font-mono text-[11px]">{agent.slug}</div>
                      </div>
                    ))
                  )}
                </div>
              </section>
            )}

            {section === 'tasks' && (
              <section className="wb-panel rounded-xl border p-5">
                <h3 className="text-sm font-semibold">Workspace Tasks</h3>
                <div className="mt-3 space-y-2">
                  {tasks.length === 0 ? (
                    <p className="wb-muted py-6 text-center text-xs">
                      {loading ? 'Loading tasks…' : 'No tasks recorded yet in this workspace.'}
                    </p>
                  ) : (
                    tasks.map((task) => (
                      <div
                        key={task.id}
                        className="wb-panel-alt flex items-center justify-between gap-3 rounded-lg border px-3 py-2.5"
                      >
                        <div className="min-w-0">
                          <div className="truncate text-xs font-medium">{task.title}</div>
                          <div className="wb-muted font-mono text-[10px]">{task.id}</div>
                        </div>
                        <span className="wb-muted shrink-0 rounded border px-2 py-0.5 font-mono text-[10px]" style={{ borderColor: 'var(--wb-border)' }}>
                          {task.status}
                        </span>
                      </div>
                    ))
                  )}
                </div>
              </section>
            )}
          </div>
        </main>

        {/* Right Inspector Sidebar */}
        <aside
          className="wb-panel flex min-h-0 flex-col gap-4 border-t p-4 lg:border-t-0 lg:border-l"
          aria-label="Capabilities and security posture"
        >
          <section>
            <h2 className="wb-muted text-[11px] font-semibold tracking-wider uppercase">
              Server-Resolved Capabilities
            </h2>
            <dl className="mt-2.5 space-y-2 text-xs">
              <div className="flex items-center justify-between">
                <dt className="wb-muted">Default Surface</dt>
                <dd className="font-mono">{capabilities?.defaultSurface ?? 'legacy'}</dd>
              </div>
              <div className="flex items-center justify-between">
                <dt className="wb-muted">Workbench Bundle</dt>
                <dd className="font-mono" style={{ color: capabilities?.workbenchUiAvailable ? 'var(--wb-success)' : 'var(--wb-warn)' }}>
                  {capabilities?.workbenchUiAvailable ? 'ready' : 'unavailable'}
                </dd>
              </div>
              <div className="flex items-center justify-between">
                <dt className="wb-muted">Local Execution</dt>
                <dd className="font-mono">{capabilities?.localExecutionAllowed ? 'scoped' : 'denied'}</dd>
              </div>
              <div className="flex items-center justify-between">
                <dt className="wb-muted">Exact-Tree Review</dt>
                <dd className="font-mono" style={{ color: capabilities?.exactTreePublishAllowed ? 'var(--wb-success)' : 'var(--wb-muted)' }}>
                  {capabilities?.exactTreePublishAllowed ? 'enabled' : 'unavailable'}
                </dd>
              </div>
              <div className="flex items-center justify-between">
                <dt className="wb-muted">PTY Access (PR 3)</dt>
                <dd className="font-mono">{capabilities?.ptyAllowed ? 'enabled' : 'gated'}</dd>
              </div>
              <div className="flex items-center justify-between">
                <dt className="wb-muted">CLI Config Writes (PR 3)</dt>
                <dd className="font-mono">{capabilities?.cliConfigWriteAllowed ? 'enabled' : 'gated'}</dd>
              </div>
              <div className="flex items-center justify-between">
                <dt className="wb-muted">Strict Script CSP</dt>
                <dd className="font-mono" style={{ color: 'var(--wb-success)' }}>
                  script-src &apos;self&apos;
                </dd>
              </div>
            </dl>
          </section>

          <section className="wb-panel-alt rounded-lg border p-3 text-xs">
            <div className="flex items-center gap-1.5 font-semibold">
              <Wallet size={13} style={{ color: 'var(--wb-accent)' }} aria-hidden="true" />
              <span>Governance &amp; Fallback</span>
            </div>
            <p className="wb-muted mt-1.5 leading-relaxed">
              Hosted and legacy routes never grant local PTY, filesystem, or signing authority. Every irreversible
              publish action stays receipt-gated.
            </p>
            <div className="mt-2.5 flex items-center justify-between text-[11px]">
              <span className="wb-muted">Last sync</span>
              <span className="font-mono">{lastRefreshed ?? 'pending'}</span>
            </div>
          </section>

          <div className="mt-auto">
            <a className="wb-btn w-full" href={legacyHref}>
              <ExternalLink size={13} aria-hidden="true" />
              Return to Legacy Panel
            </a>
          </div>
        </aside>
      </div>

      <CommandPalette open={paletteOpen} items={commands} onClose={() => setPaletteOpen(false)} />
    </div>

    {/* Outside the inert region: isolation announcements and the always-reachable emergency bar. */}
    <div className="sr-only" aria-live="polite" role="status">
      {isolationAnnouncement}
    </div>
    <EmergencyControlBar forceVisible={section === 'isolation'} />
    </>
  );
}
