// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Native Work Operations Views — zero-orphan ports of classic agent-os-panel tabs:
 * - Sprint & Gantt (sprint.js, gantt.js, coordination handoffs)
 * - Scheduled & Loop (scheduled.js, loop.js)
 * - Workspace Files Explorer (files.js + file leases)
 */

import { useCallback, useEffect, useState } from 'react';
import {
  CalendarClock,
  FileCode2,
  FolderOpen,
  GanttChart,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Repeat,
  Save,
  Search,
  Square,
} from 'lucide-react';
import { extractErrorMessage, fetchJson } from '../api';

// ── 1. Sprint & Gantt ────────────────────────────────────────────────────────────────────

interface SprintTask {
  id?: string;
  task_id?: string;
  title?: string;
  status?: string;
  assigned_to?: string;
  assignee?: string;
  priority?: string;
  wave?: string | number;
}

interface GanttPhase {
  id?: string;
  name?: string;
  title?: string;
  status?: string;
  progress?: number;
  tasks?: number;
}

export function SprintAndGanttView() {
  const [tasks, setTasks] = useState<SprintTask[]>([]);
  const [phases, setPhases] = useState<GanttPhase[]>([]);
  const [handoffs, setHandoffs] = useState<Array<{ id?: string; from?: string; to?: string; summary?: string; status?: string }>>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [tasksRes, ganttRes, handoffsRes] = await Promise.all([
        fetchJson<{ tasks?: SprintTask[] }>('/api/tasks').catch(() => ({ tasks: [] })),
        fetchJson<{ phases?: GanttPhase[] }>('/api/gantt/phases').catch(() => ({ phases: [] })),
        fetchJson<{ handoffs?: Array<{ id?: string; from?: string; to?: string; summary?: string; status?: string }> }>('/api/coordination/handoffs').catch(() => ({ handoffs: [] })),
      ]);
      setTasks(Array.isArray(tasksRes.tasks) ? tasksRes.tasks : []);
      setPhases(Array.isArray(ganttRes.phases) ? ganttRes.phases : []);
      setHandoffs(Array.isArray(handoffsRes.handoffs) ? handoffsRes.handoffs : []);
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const buckets = {
    pending: tasks.filter((t) => !['in_progress', 'running', 'done', 'completed', 'blocked'].includes((t.status || '').toLowerCase())),
    active: tasks.filter((t) => ['in_progress', 'running'].includes((t.status || '').toLowerCase())),
    blocked: tasks.filter((t) => (t.status || '').toLowerCase() === 'blocked'),
    done: tasks.filter((t) => ['done', 'completed'].includes((t.status || '').toLowerCase())),
  };

  return (
    <section className="space-y-4" data-testid="desktop-sprint-gantt-view">
      {error && <div role="alert" className="wb-alert wb-alert-danger">{error}</div>}

      <div className="wb-panel rounded-xl border p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="flex items-center gap-2 text-sm font-semibold">
              <GanttChart size={15} style={{ color: 'var(--wb-accent)' }} aria-hidden="true" />
              Sprint Board, DAG Waves &amp; Gantt Timeline
            </h3>
            <p className="wb-muted mt-0.5 text-xs">
              Live Kanban columns, phase waves, and agent handoff queue backed by `/api/tasks`, `/api/gantt/phases`, and `/api/coordination/handoffs`.
            </p>
          </div>
          <button type="button" className="wb-btn min-h-[38px]" onClick={() => void refresh()} disabled={loading}>
            <RefreshCw size={13} className={loading ? 'animate-spin' : ''} aria-hidden="true" />
            Refresh
          </button>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
          {([
            { key: 'pending', label: 'Backlog / Queued', items: buckets.pending },
            { key: 'active', label: 'In Progress', items: buckets.active },
            { key: 'blocked', label: 'Needs Review / Blocked', items: buckets.blocked },
            { key: 'done', label: 'Completed', items: buckets.done },
          ] as const).map((col) => (
            <div key={col.key} className="wb-panel-alt rounded-lg border p-3">
              <div className="mb-2 flex items-center justify-between text-xs font-semibold">
                <span>{col.label}</span>
                <span className="wb-badge">{col.items.length}</span>
              </div>
              <div className="space-y-1.5">
                {col.items.length === 0 ? (
                  <p className="wb-muted py-3 text-center text-[11px]">No items</p>
                ) : (
                  col.items.slice(0, 12).map((t, idx) => (
                    <div key={t.id ?? t.task_id ?? idx} className="wb-panel rounded border p-2 text-xs">
                      <div className="font-medium leading-snug">{t.title || t.id || 'Untitled task'}</div>
                      <div className="wb-muted mt-1 flex items-center justify-between text-[10px]">
                        <span>{t.assigned_to || t.assignee || 'unassigned'}</span>
                        {t.priority && <span className="font-mono">{t.priority}</span>}
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
          ))}
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="wb-panel rounded-xl border p-4">
          <h4 className="text-sm font-semibold">Gantt Phases ({phases.length})</h4>
          {phases.length === 0 ? (
            <p className="wb-muted mt-2 text-xs">No Gantt phases recorded yet for this workspace.</p>
          ) : (
            <div className="mt-3 space-y-2">
              {phases.slice(0, 12).map((p, idx) => (
                <div key={p.id ?? idx} className="wb-panel-alt rounded-lg border px-3 py-2 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium">{p.title || p.name || p.id || `Phase ${idx + 1}`}</span>
                    <span className="wb-badge">{p.status || 'planned'}</span>
                  </div>
                  {typeof p.progress === 'number' && (
                    <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full" style={{ background: 'var(--wb-border)' }}>
                      <div className="h-full" style={{ width: `${Math.max(0, Math.min(100, p.progress))}%`, background: 'var(--wb-accent)' }} />
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="wb-panel rounded-xl border p-4">
          <h4 className="text-sm font-semibold">Coordination Handoffs ({handoffs.length})</h4>
          {handoffs.length === 0 ? (
            <p className="wb-muted mt-2 text-xs">No active agent-to-agent handoffs pending review.</p>
          ) : (
            <div className="mt-3 space-y-2">
              {handoffs.slice(0, 10).map((h, idx) => (
                <div key={h.id ?? idx} className="wb-panel-alt rounded-lg border px-3 py-2 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="font-mono text-[11px]">{h.from || 'agent'} → {h.to || 'reviewer'}</span>
                    <span className="wb-badge">{h.status || 'open'}</span>
                  </div>
                  {h.summary && <p className="wb-muted mt-1 text-[11px]">{h.summary}</p>}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

// ── 2. Scheduled Tasks & Loop Mode ───────────────────────────────────────────────────────

interface ScheduledItem {
  name: string;
  schedule?: string;
  enabled?: boolean;
  description?: string;
  lastRun?: string;
}

interface LoopRunItem {
  id?: string;
  run_id?: string;
  status?: string;
  goal?: string;
  iteration?: number;
  maxIterations?: number;
  budgetCapUsd?: number;
}

export function ScheduledAndLoopView() {
  const [scheduled, setScheduled] = useState<ScheduledItem[]>([]);
  const [loops, setLoops] = useState<LoopRunItem[]>([]);
  const [v2Runs, setV2Runs] = useState<LoopRunItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [schedRes, loopsRes, v2Res] = await Promise.all([
        fetchJson<{ tasks?: ScheduledItem[]; scheduled?: ScheduledItem[] }>('/api/scheduled').catch(() => ({ tasks: [] as ScheduledItem[], scheduled: [] as ScheduledItem[] })),
        fetchJson<{ loops?: LoopRunItem[]; runs?: LoopRunItem[] }>('/api/loops').catch(() => ({ loops: [] as LoopRunItem[], runs: [] as LoopRunItem[] })),
        fetchJson<{ runs?: LoopRunItem[] }>('/api/loop/v2/runs').catch(() => ({ runs: [] })),
      ]);
      setScheduled(Array.isArray(schedRes.tasks) ? schedRes.tasks : Array.isArray(schedRes.scheduled) ? schedRes.scheduled : []);
      setLoops(Array.isArray(loopsRes.loops) ? loopsRes.loops : Array.isArray(loopsRes.runs) ? loopsRes.runs : []);
      setV2Runs(Array.isArray(v2Res.runs) ? v2Res.runs : []);
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const triggerScheduled = async (name: string) => {
    setBusy(true);
    setError(null);
    try {
      await fetchJson(`/api/scheduled/${encodeURIComponent(name)}/trigger`, { method: 'POST' });
      setNotice(`Triggered scheduled prompt "${name}".`);
      await refresh();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const toggleScheduled = async (name: string) => {
    setBusy(true);
    setError(null);
    try {
      await fetchJson(`/api/scheduled/${encodeURIComponent(name)}/toggle`, { method: 'POST' });
      setNotice(`Updated schedule state for "${name}".`);
      await refresh();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const controlLoop = async (action: 'pause' | 'resume' | 'stop') => {
    setBusy(true);
    setError(null);
    try {
      await fetchJson(`/api/loops/${action}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      setNotice(`Loop control "${action}" applied.`);
      await refresh();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="space-y-4" data-testid="desktop-scheduled-loop-view">
      {error && <div role="alert" className="wb-alert wb-alert-danger">{error}</div>}
      {notice && <div role="status" aria-live="polite" className="wb-alert wb-alert-success">{notice}</div>}

      {/* Loop Mode Controls */}
      <div className="wb-panel rounded-xl border p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="flex items-center gap-2 text-sm font-semibold">
              <Repeat size={15} style={{ color: 'var(--wb-accent)' }} aria-hidden="true" />
              Loop Mode &amp; Durable Autonomous Runs
            </h3>
            <p className="wb-muted mt-0.5 text-xs">
              Pause, resume, or halt local agent loops with budget caps and checkpoint gates preserved.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="wb-btn min-h-[38px]" onClick={() => void controlLoop('pause')} disabled={busy}>
              <Pause size={13} aria-hidden="true" /> Pause Loop
            </button>
            <button type="button" className="wb-btn min-h-[38px]" onClick={() => void controlLoop('resume')} disabled={busy}>
              <Play size={13} aria-hidden="true" /> Resume Loop
            </button>
            <button type="button" className="wb-btn wb-btn-danger min-h-[38px]" onClick={() => void controlLoop('stop')} disabled={busy}>
              <Square size={13} aria-hidden="true" /> Stop Loop
            </button>
            <button type="button" className="wb-btn min-h-[38px]" onClick={() => void refresh()} disabled={loading}>
              <RefreshCw size={13} className={loading ? 'animate-spin' : ''} aria-hidden="true" />
            </button>
          </div>
        </div>

        <div className="mt-3 space-y-2">
          {[...v2Runs, ...loops].length === 0 ? (
            <p className="wb-panel-alt wb-muted rounded-lg border px-3 py-4 text-center text-xs">
              No active loop runs. All autonomous loops stay idle with $0 spend until explicitly started.
            </p>
          ) : (
            [...v2Runs, ...loops].slice(0, 10).map((r, idx) => (
              <div key={r.id ?? r.run_id ?? idx} className="wb-panel-alt flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs">
                <div>
                  <div className="font-medium">{r.goal || r.id || r.run_id || `Loop #${idx + 1}`}</div>
                  <div className="wb-muted font-mono text-[10px]">
                    iter {r.iteration ?? 0}{r.maxIterations ? `/${r.maxIterations}` : ''}
                    {typeof r.budgetCapUsd === 'number' ? ` · cap $${r.budgetCapUsd}` : ''}
                  </div>
                </div>
                <span className="wb-badge">{r.status || 'idle'}</span>
              </div>
            ))
          )}
        </div>
      </div>

      {/* Scheduled Recurring Prompts */}
      <div className="wb-panel rounded-xl border p-4">
        <h3 className="flex items-center gap-2 text-sm font-semibold">
          <CalendarClock size={15} style={{ color: 'var(--wb-accent)' }} aria-hidden="true" />
          Scheduled Recurring Jobs ({scheduled.length})
        </h3>
        <p className="wb-muted mt-0.5 text-xs">
          UTC cron-backed recurring agent prompts (`agent-os/scheduled/`). Toggle or trigger on demand.
        </p>

        <div className="mt-3 space-y-2">
          {scheduled.length === 0 ? (
            <p className="wb-panel-alt wb-muted rounded-lg border px-3 py-4 text-center text-xs">
              No scheduled prompt files found in this workspace.
            </p>
          ) : (
            scheduled.map((s) => (
              <div key={s.name} className="wb-panel-alt flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2.5 text-xs">
                <div className="min-w-0">
                  <div className="font-medium">{s.name}</div>
                  <div className="wb-muted font-mono text-[10px]">
                    {s.schedule || 'manual'}{s.description ? ` · ${s.description}` : ''}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <span className="wb-badge">{s.enabled === false ? 'Paused' : 'Active'}</span>
                  <button type="button" className="wb-btn min-h-[34px]" onClick={() => void toggleScheduled(s.name)} disabled={busy}>
                    {s.enabled === false ? 'Enable' : 'Pause'}
                  </button>
                  <button type="button" className="wb-btn min-h-[34px]" onClick={() => void triggerScheduled(s.name)} disabled={busy}>
                    Run now
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </section>
  );
}

// ── 3. Workspace Files Explorer ──────────────────────────────────────────────────────────

interface FileEntry {
  name: string;
  path: string;
  type: 'file' | 'directory' | string;
  size?: number;
}

export function WorkspaceFilesView() {
  const [currentDir, setCurrentDir] = useState('');
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [fileContent, setFileContent] = useState('');
  const [leases, setLeases] = useState<Array<{ path?: string; holder?: string; agent?: string }>>([]);
  const [newFileName, setNewFileName] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadDirectory = useCallback(async (dirPath: string) => {
    setLoading(true);
    setError(null);
    try {
      const qs = dirPath ? `?path=${encodeURIComponent(dirPath)}` : '';
      const [dirRes, leaseRes] = await Promise.all([
        fetchJson<{ entries?: FileEntry[]; files?: FileEntry[] }>(`/api/files${qs}`),
        fetchJson<{ leases?: Array<{ path?: string; holder?: string; agent?: string }> }>('/api/coordination/leases').catch(() => ({ leases: [] })),
      ]);
      setEntries(Array.isArray(dirRes.entries) ? dirRes.entries : Array.isArray(dirRes.files) ? dirRes.files : []);
      setLeases(Array.isArray(leaseRes.leases) ? leaseRes.leases : []);
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadDirectory(currentDir);
  }, [currentDir, loadDirectory]);

  const openFile = async (filePath: string) => {
    setError(null);
    setNotice(null);
    try {
      const res = await fetchJson<{ content?: string; text?: string }>(`/api/files?path=${encodeURIComponent(filePath)}`);
      setSelectedPath(filePath);
      setFileContent(typeof res.content === 'string' ? res.content : typeof res.text === 'string' ? res.text : '');
    } catch (err) {
      setError(extractErrorMessage(err));
    }
  };

  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!searchQuery.trim()) {
      await loadDirectory(currentDir);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await fetchJson<{ results?: FileEntry[]; matches?: FileEntry[] }>(`/api/files/search?q=${encodeURIComponent(searchQuery.trim())}`);
      const list = Array.isArray(res.results) ? res.results : Array.isArray(res.matches) ? res.matches : [];
      setEntries(list);
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  const handleSaveFile = async () => {
    if (!selectedPath) return;
    setSaving(true);
    setError(null);
    try {
      await fetchJson('/api/files', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: selectedPath, content: fileContent }),
      });
      setNotice(`Saved ${selectedPath}.`);
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const handleCreateFile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newFileName.trim()) return;
    const target = currentDir ? `${currentDir.replace(/\/+$/, '')}/${newFileName.trim()}` : newFileName.trim();
    setSaving(true);
    setError(null);
    try {
      await fetchJson('/api/files/create', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: target, type: 'file', content: '' }),
      });
      setNewFileName('');
      setNotice(`Created ${target}.`);
      await loadDirectory(currentDir);
      await openFile(target);
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="space-y-4" data-testid="desktop-files-view">
      {error && <div role="alert" className="wb-alert wb-alert-danger">{error}</div>}
      {notice && <div role="status" aria-live="polite" className="wb-alert wb-alert-success">{notice}</div>}

      <div className="wb-panel rounded-xl border p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="flex items-center gap-2 text-sm font-semibold">
              <FolderOpen size={15} style={{ color: 'var(--wb-accent)' }} aria-hidden="true" />
              Workspace Files Explorer &amp; File Leases
            </h3>
            <p className="wb-muted mt-0.5 text-xs">
              Path-scoped workspace browsing, search, editing, and active agent file-lease visibility (`{currentDir || '/'}`).
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {currentDir && (
              <button
                type="button"
                className="wb-btn min-h-[36px]"
                onClick={() => {
                  const parts = currentDir.split('/').filter(Boolean);
                  parts.pop();
                  setCurrentDir(parts.join('/'));
                }}
              >
                ↑ Up
              </button>
            )}
            <button type="button" className="wb-btn min-h-[36px]" onClick={() => void loadDirectory(currentDir)} disabled={loading}>
              <RefreshCw size={13} className={loading ? 'animate-spin' : ''} aria-hidden="true" />
            </button>
          </div>
        </div>

        <form onSubmit={(e) => void handleSearch(e)} className="mt-3 flex flex-wrap gap-2">
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search workspace files…"
            className="wb-input min-h-[38px] min-w-[200px] flex-1"
          />
          <button type="submit" className="wb-btn min-h-[38px]">
            <Search size={13} aria-hidden="true" /> Search
          </button>
        </form>

        <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-[280px_minmax(0,1fr)]">
          <div className="wb-panel-alt max-h-96 space-y-1 overflow-y-auto rounded-lg border p-2">
            {entries.length === 0 ? (
              <p className="wb-muted py-6 text-center text-xs">No files matched.</p>
            ) : (
              entries.slice(0, 120).map((entry) => {
                const isDir = entry.type === 'directory' || entry.type === 'dir';
                const leased = leases.find((l) => l.path === entry.path);
                return (
                  <button
                    key={entry.path || entry.name}
                    type="button"
                    className="wb-btn min-h-[34px] w-full justify-between text-left"
                    style={selectedPath === entry.path ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
                    onClick={() => (isDir ? setCurrentDir(entry.path || entry.name) : void openFile(entry.path || entry.name))}
                  >
                    <span className="flex min-w-0 items-center gap-1.5 truncate">
                      {isDir ? <FolderOpen size={12} aria-hidden="true" /> : <FileCode2 size={12} aria-hidden="true" />}
                      <span className="truncate">{entry.name || entry.path}</span>
                    </span>
                    {leased && <span className="wb-badge">Leased</span>}
                  </button>
                );
              })
            )}

            <form onSubmit={(e) => void handleCreateFile(e)} className="mt-2 flex gap-1.5 border-t pt-2" style={{ borderColor: 'var(--wb-border)' }}>
              <input
                type="text"
                value={newFileName}
                onChange={(e) => setNewFileName(e.target.value)}
                placeholder="new-file.md"
                className="wb-input min-h-[34px] flex-1"
              />
              <button type="submit" className="wb-btn min-h-[34px]" disabled={saving || !newFileName.trim()} title="Create file">
                <Plus size={12} aria-hidden="true" />
              </button>
            </form>
          </div>

          <div className="wb-panel-alt flex flex-col rounded-lg border p-3">
            {selectedPath ? (
              <>
                <div className="mb-2 flex items-center justify-between gap-2">
                  <code className="truncate font-mono text-xs">{selectedPath}</code>
                  <button type="button" className="wb-btn wb-btn-accent min-h-[34px]" onClick={() => void handleSaveFile()} disabled={saving}>
                    <Save size={12} aria-hidden="true" />
                    {saving ? 'Saving…' : 'Save File'}
                  </button>
                </div>
                <textarea
                  value={fileContent}
                  onChange={(e) => setFileContent(e.target.value)}
                  rows={14}
                  className="wb-input w-full flex-1 font-mono text-xs leading-relaxed"
                  aria-label={`Editor for ${selectedPath}`}
                />
              </>
            ) : (
              <p className="wb-muted py-12 text-center text-xs">
                Select a file from the left tree to inspect or edit it safely within the active workspace boundary.
              </p>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
