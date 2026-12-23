// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 40 Sprint 40.0.4 — Work View (`D04`).
 * User-authored custom job composer, durable restart-resilient task list, canonical statuses
 * (Planned, In progress, Blocked, Complete, Cancelled), explicit Pause/Cancel/Take over/Recover,
 * and deliverable artifact inspection.
 */

import { useCallback, useEffect, useState } from 'react';
import { Activity, GitBranch, Hand, PauseCircle, Play, RotateCcw, XCircle } from 'lucide-react';
import { extractErrorMessage, fetchJson, type TaskSummary } from '../api';

interface DesktopTaskRecord {
  id: string;
  agentId: string;
  title: string;
  prompt: string;
  status: 'Planned' | 'In progress' | 'Blocked' | 'Complete' | 'Cancelled';
  scopeLabel: string;
  takeoverActive: boolean;
  refusalReason: string | null;
  deliverableArtifact: {
    summary: string;
    content: string;
    digestSha256: string;
    provenance: string;
  } | null;
}

export function WorkView({
  legacyTasks,
  onOpenWorktree,
  onTakeOverGlobal,
}: {
  legacyTasks: TaskSummary[];
  onOpenWorktree: () => void;
  onTakeOverGlobal: () => void;
}) {
  const [agents, setAgents] = useState<Array<{ id: string; name: string; localDraftId: string }>>([]);
  const [agentId, setAgentId] = useState('');
  const [tasks, setTasks] = useState<DesktopTaskRecord[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [usePreferences, setUsePreferences] = useState(false);
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void fetchJson<{ items: typeof agents }>('/api/desktop/agents')
      .then(r => setAgents(r.items)).catch(() => setError('Could not load local agents.'));
  }, []);

  const loadTasks = useCallback(async () => {
    try {
      const res = await fetchJson<{ items?: DesktopTaskRecord[]; data?: DesktopTaskRecord[] }>('/api/desktop/tasks');
      const list = res.items ?? res.data ?? [];
      setTasks(list);
      if (list.length > 0 && !selectedId) setSelectedId(list[0].id);
    } catch {
      setError('Unable to refresh tasks. Reopen Work to retry.');
    }
  }, [selectedId]);

  useEffect(() => {
    void loadTasks();
  }, [loadTasks]);

  useEffect(() => {
    if (busy || !tasks.some(t => t.status === 'In progress' && !t.deliverableArtifact)) return;
    const timer = window.setInterval(() => void loadTasks(), 1500);
    return () => window.clearInterval(timer);
  }, [busy, tasks, loadTasks]);

  const handleRunJob = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!agentId || !title.trim() || !prompt.trim()) {
      setError('Select a named agent and enter a title and instructions.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await fetchJson<{ ok: boolean; task: DesktopTaskRecord }>('/api/desktop/tasks', {
        method: 'POST',
        body: JSON.stringify({ agentId, usePreferences, title: title.trim(), prompt: prompt.trim() }),
      });
      setTasks((prev) => [res.task, ...prev]);
      setSelectedId(res.task.id);
      setTitle('');
      setPrompt('');
      setUsePreferences(false);
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const runAction = async (taskId: string, action: 'pause' | 'cancel' | 'takeover' | 'recover' | 'complete') => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetchJson<{ ok: boolean; task: DesktopTaskRecord }>(`/api/desktop/tasks/${encodeURIComponent(taskId)}/${action}`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      setTasks((prev) => prev.map((t) => (t.id === taskId ? res.task : t)));
      if (action === 'takeover') onTakeOverGlobal();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const selectedTask = tasks.find((t) => t.id === selectedId) ?? tasks[0] ?? null;
  const closed = selectedTask?.status === 'Complete' || selectedTask?.status === 'Cancelled';

  return (
    <div className="space-y-5" data-testid="desktop-work-view">
      <section className="wb-panel rounded-xl border p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="flex items-center gap-2 text-base font-semibold">
              <Activity size={16} style={{ color: 'var(--wb-accent)' }} aria-hidden="true" />
              Run Your Own Local Job
            </h2>
            <p className="wb-muted text-xs">
              Team scope: This device only · Durable across app restarts · Local text only · No tool calls or spending.
            </p>
          </div>
          <button type="button" className="wb-btn min-h-[40px]" onClick={onOpenWorktree}>
            <GitBranch size={13} aria-hidden="true" />
            Worktree Review
          </button>
        </div>

        {error && (
          <div role="alert" className="mt-3 rounded-lg border px-3 py-2 text-xs" style={{ background: 'var(--wb-danger-bg)', color: 'var(--wb-danger)', borderColor: 'var(--wb-danger)' }}>
            {error}
          </div>
        )}

        <form onSubmit={(e) => void handleRunJob(e)} className="mt-4 space-y-3 text-xs">
          <label className="flex flex-col gap-1">
            <span className="wb-muted font-medium">Assigned agent</span>
            <select className="wb-input min-h-[44px]" value={agentId} onChange={e => setAgentId(e.target.value)}>
              <option value="">{agents.length ? 'Choose an agent' : 'Create an agent in My Agents first'}</option>
              {agents.map(a => <option value={a.id} key={a.id}>{a.name} · {a.localDraftId}</option>)}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="wb-muted font-medium">Job title</span>
            <input className="wb-input min-h-[44px]" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Audit Q4 release checklist" />
          </label>
          <label className="flex flex-col gap-1">
            <span className="wb-muted font-medium">Job instructions</span>
            <textarea rows={3} className="wb-input" value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="Describe what deliverable you want this agent to produce…" />
          </label>
          <label className="flex min-h-[40px] items-center gap-2">
            <input type="checkbox" checked={usePreferences} onChange={e => setUsePreferences(e.target.checked)} />
            Apply approved preferences from Learning Studio to this job
          </label>
          <button type="submit" className="wb-btn wb-btn-accent min-h-[44px] px-4" disabled={busy}>
            <Play size={13} aria-hidden="true" />
            {busy ? 'Starting…' : 'Run job'}
          </button>
        </form>
      </section>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <section className="wb-panel rounded-xl border p-4 text-xs">
          <h3 className="text-sm font-semibold">Durable Local Tasks ({tasks.length + legacyTasks.length})</h3>
          <div className="mt-3 space-y-2">
            {tasks.map((task) => (
              <button
                key={task.id}
                type="button"
                onClick={() => setSelectedId(task.id)}
                className="wb-panel-alt flex min-h-[44px] w-full items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left"
                style={selectedTask?.id === task.id ? { borderColor: 'var(--wb-accent)' } : undefined}
              >
                <span className="min-w-0">
                  <strong className="block truncate">{task.title}</strong>
                  <span className="wb-muted font-mono text-[10px]">{task.id} · {task.scopeLabel}</span>
                </span>
                <span className="wb-badge shrink-0">{task.status}</span>
              </button>
            ))}
            {legacyTasks.map((t) => (
              <div key={t.id} className="wb-panel-alt flex items-center justify-between gap-2 rounded-lg border px-3 py-2">
                <span className="truncate">{t.title}</span>
                <span className="wb-badge shrink-0">{t.status}</span>
              </div>
            ))}
            {tasks.length === 0 && legacyTasks.length === 0 && (
              <p className="wb-muted py-4 text-center">No jobs yet — author a custom job above to verify durable restart recovery.</p>
            )}
          </div>
        </section>

        <section className="wb-panel rounded-xl border p-4 text-xs">
          <h3 className="text-sm font-semibold">Task Controls &amp; Deliverable Artifact</h3>
          {selectedTask ? (
            <div className="mt-3 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <strong>{selectedTask.title}</strong>
                <span className="wb-badge">{selectedTask.status}</span>
              </div>
              <p className="wb-muted break-words">{selectedTask.prompt}</p>
              {selectedTask.refusalReason && (
                <div role="alert" className="rounded-lg border px-3 py-2" style={{ background: 'var(--wb-warn-bg)', color: 'var(--wb-warn)', borderColor: 'var(--wb-warn)' }}>
                  {selectedTask.refusalReason}
                </div>
              )}
              <div className="flex flex-wrap gap-2">
                <button type="button" className="wb-btn min-h-[40px]" disabled={busy || closed || !!selectedTask.deliverableArtifact} onClick={() => void runAction(selectedTask.id, 'pause')}>
                  <PauseCircle size={13} aria-hidden="true" /> Pause
                </button>
                <button type="button" className="wb-btn min-h-[40px]" disabled={busy || closed || !!selectedTask.deliverableArtifact} onClick={() => void runAction(selectedTask.id, 'takeover')}>
                  <Hand size={13} aria-hidden="true" /> Take over
                </button>
                <button type="button" className="wb-btn min-h-[40px]" disabled={busy || closed || !!selectedTask.deliverableArtifact || selectedTask.status === 'In progress'} onClick={() => void runAction(selectedTask.id, 'recover')}>
                  <RotateCcw size={13} aria-hidden="true" /> Recover
                </button>
                <button type="button" className="wb-btn min-h-[40px]" disabled={busy || closed} onClick={() => void runAction(selectedTask.id, 'cancel')}>
                  <XCircle size={13} aria-hidden="true" /> Cancel
                </button>
              </div>
              {selectedTask.deliverableArtifact && (
                <div className="wb-panel-alt rounded-lg border p-3">
                  {!closed && <button type="button" className="wb-btn min-h-[44px]" disabled={busy} onClick={() => void runAction(selectedTask.id, 'complete')}>Accept result</button>}
                  <div className="font-semibold">{selectedTask.deliverableArtifact.summary}</div>
                  <pre className="mt-2 whitespace-pre-wrap break-words font-mono text-[11px]">{selectedTask.deliverableArtifact.content}</pre>
                  <div className="wb-muted mt-2 break-all font-mono text-[10px]">
                    SHA-256: {selectedTask.deliverableArtifact.digestSha256.slice(0, 24)}… · {selectedTask.deliverableArtifact.provenance}
                  </div>
                </div>
              )}
            </div>
          ) : (
            <p className="wb-muted mt-3">Select a task to inspect its deliverable artifact and recovery controls.</p>
          )}
        </section>
      </div>
    </div>
  );
}
