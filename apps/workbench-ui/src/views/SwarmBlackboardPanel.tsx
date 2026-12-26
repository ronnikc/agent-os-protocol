// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { useCallback, useEffect, useState } from 'react';
import { fetchJson, extractErrorMessage } from '../api';

interface SwarmClaimItem {
  claimId: string;
  unitId: string;
  title: string;
  ownerAgentId: string;
  ownerActorId?: string;
  workerProfile: string;
  workspaceScope: string;
  branchName: string;
  linkedTaskId?: string | null;
  linkedRunId?: string | null;
  fencingToken?: number;
  expiresAt: string;
  revision: number;
  status: 'active' | 'completed' | 'released' | 'expired';
}

interface SwarmLeaseItem {
  leaseId: string;
  claimId: string | null;
  agentId: string;
  holderActorId?: string;
  fencingToken?: number;
  paths: string[];
  expiresAt: string;
  status: 'active' | 'released' | 'expired';
}

interface SwarmFindingItem {
  findingId: string;
  claimId: string;
  unitId: string;
  implementerAgentId: string;
  verifierAgentId: string;
  verdict: 'verified' | 'rejected' | 'needs_revision';
  summary: string;
  repoRevision: string;
  verifiedAt: string;
}

interface SwarmDeadEndViewItem {
  deadEndId: string;
  unitId: string;
  agentId: string;
  strategy: string;
  failingCommand: string;
  errorSummary: string;
  repoRevision: string;
  activeForRevision: boolean;
  staleForRevision: boolean;
  recordedAt: string;
}

interface SwarmBlackboardPayload {
  boardId: string;
  threadId: string;
  mode: 'boss-led' | 'self-organizing';
  repoRevision: string;
  maxConcurrentClaims: number;
  revision: number;
  authorityNotice: string;
  claims: SwarmClaimItem[];
  leases: SwarmLeaseItem[];
  findings: SwarmFindingItem[];
  deadEnds: SwarmDeadEndViewItem[];
}

export function SwarmBlackboardPanel({ threadId = 'general' }: { threadId?: string }) {
  const [board, setBoard] = useState<SwarmBlackboardPayload | null>(null);
  const [deadEndEval, setDeadEndEval] = useState<{ active: SwarmDeadEndViewItem[]; historical: SwarmDeadEndViewItem[] }>({
    active: [],
    historical: [],
  });
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [repoRevisionInput, setRepoRevisionInput] = useState('HEAD');

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await fetchJson<{
        ok: boolean;
        blackboard: SwarmBlackboardPayload;
        deadEndEvaluation?: { active: SwarmDeadEndViewItem[]; historical: SwarmDeadEndViewItem[] };
      }>(`/api/swarm-blackboard?threadId=${encodeURIComponent(threadId)}`);
      setBoard(data.blackboard);
      setRepoRevisionInput(data.blackboard.repoRevision || 'HEAD');
      setDeadEndEval(data.deadEndEvaluation ?? { active: [], historical: [] });
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [threadId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const handleModeChange = async (mode: 'boss-led' | 'self-organizing') => {
    if (!board) return;
    setBusy(true);
    setError(null);
    setStatusMsg(null);
    try {
      const data = await fetchJson<{ ok: boolean; blackboard: SwarmBlackboardPayload }>('/api/swarm-blackboard/mode', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          threadId,
          mode,
          expectedRevision: board.revision,
          repoRevision: repoRevisionInput.trim() || board.repoRevision,
        }),
      });
      setBoard(data.blackboard);
      setStatusMsg(`Coordination mode updated to ${mode} (rev ${data.blackboard.revision}).`);
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const activeClaims = (board?.claims ?? []).filter((c) => c.status === 'active');
  const activeLeases = (board?.leases ?? []).filter((l) => l.status === 'active');

  return (
    <section className="space-y-4" data-testid="desktop-swarm-blackboard">
      <div className="wb-panel rounded-xl border p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold">Shared Context Blackboard &amp; Swarm Coordination</h2>
            <p className="wb-muted text-xs">
              Switch between Boss-Led orchestration and Self-Organizing Swarm claims with conflict-free file leases, independent verification, and revision-scoped dead-ends.
            </p>
          </div>
          <button type="button" className="wb-btn min-h-[36px]" onClick={() => void refresh()} disabled={loading}>
            {loading ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>

        <div className="rounded-lg border px-3 py-2 text-xs" role="note">
          <strong>Authority boundary:</strong>{' '}
          {board?.authorityNotice ??
            'Peer blackboard claims, findings, and dead-end notes are strictly informational context and NEVER confer execution, repository write, merge, spend, or approval authority.'}
        </div>

        <div className="flex flex-wrap items-end gap-3">
          <div className="flex items-center gap-2" role="group" aria-label="Coordination mode">
            <button
              type="button"
              className="wb-btn min-h-[38px]"
              aria-pressed={board?.mode === 'boss-led'}
              style={board?.mode === 'boss-led' ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
              disabled={busy || !board}
              onClick={() => void handleModeChange('boss-led')}
            >
              Boss-Led
            </button>
            <button
              type="button"
              className="wb-btn min-h-[38px]"
              aria-pressed={board?.mode === 'self-organizing'}
              style={board?.mode === 'self-organizing' ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
              disabled={busy || !board}
              onClick={() => void handleModeChange('self-organizing')}
            >
              Self-Organizing Swarm
            </button>
          </div>
          <label className="flex flex-col gap-1 text-xs">
            <span className="wb-muted">Current repo revision</span>
            <input
              type="text"
              className="wb-input"
              value={repoRevisionInput}
              onChange={(e) => setRepoRevisionInput(e.target.value)}
            />
          </label>
          <span className="wb-muted text-xs">
            Revision: <strong>{board?.revision ?? 0}</strong> · Concurrency cap: <strong>{board?.maxConcurrentClaims ?? 4}</strong>
          </span>
        </div>

        {statusMsg && <p className="text-xs text-emerald-400" role="status">{statusMsg}</p>}
        {error && <p className="text-xs text-rose-400" role="alert">{error}</p>}
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <article className="wb-panel rounded-xl border p-4 space-y-2">
          <h3 className="text-xs font-semibold uppercase tracking-wide">Active Claims ({activeClaims.length})</h3>
          {activeClaims.length === 0 ? (
            <p className="wb-muted text-xs">No active claims on this thread blackboard.</p>
          ) : (
            <ul className="space-y-2 text-xs">
              {activeClaims.map((c) => (
                <li key={c.claimId} className="rounded-lg border p-2.5 space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <strong>{c.title}</strong>
                    <span className="wb-muted">{c.ownerAgentId}</span>
                  </div>
                  <div className="wb-muted">
                    Unit <code>{c.unitId}</code> · Branch <code>{c.branchName}</code> · Profile <code>{c.workerProfile}</code>
                    {c.linkedTaskId ? <> · Task <code>{c.linkedTaskId}</code></> : null}
                  </div>
                  <div className="wb-muted">
                    TTL expires: {new Date(c.expiresAt).toLocaleTimeString()} · rev {c.revision}
                    {typeof c.fencingToken === 'number' ? <> · fence #{c.fencingToken}</> : null}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </article>

        <article className="wb-panel rounded-xl border p-4 space-y-2">
          <h3 className="text-xs font-semibold uppercase tracking-wide">File Leases ({activeLeases.length})</h3>
          {activeLeases.length === 0 ? (
            <p className="wb-muted text-xs">No active path reservations.</p>
          ) : (
            <ul className="space-y-2 text-xs">
              {activeLeases.map((l) => (
                <li key={l.leaseId} className="rounded-lg border p-2.5 space-y-1">
                  <div className="flex items-center justify-between">
                    <strong>{l.agentId}</strong>
                    <span className="wb-muted">
                      {typeof l.fencingToken === 'number' ? `fence #${l.fencingToken} · ` : ''}Expires {new Date(l.expiresAt).toLocaleTimeString()}
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {l.paths.map((p) => (
                      <code key={p} className="rounded border px-1.5 py-0.5">{p}</code>
                    ))}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </article>

        <article className="wb-panel rounded-xl border p-4 space-y-2">
          <h3 className="text-xs font-semibold uppercase tracking-wide">Independently Verified Findings ({board?.findings.length ?? 0})</h3>
          {(board?.findings.length ?? 0) === 0 ? (
            <p className="wb-muted text-xs">No independent verification findings recorded yet. Implementers cannot verify their own claims.</p>
          ) : (
            <ul className="space-y-2 text-xs">
              {board!.findings.map((f) => (
                <li key={f.findingId} className="rounded-lg border p-2.5 space-y-1">
                  <div className="flex items-center justify-between">
                    <strong>{f.unitId} — {f.verdict.toUpperCase()}</strong>
                    <span className="wb-muted">Verifier: {f.verifierAgentId}</span>
                  </div>
                  <p>{f.summary}</p>
                  <div className="wb-muted">Implementer: {f.implementerAgentId} · Rev: <code>{f.repoRevision}</code></div>
                </li>
              ))}
            </ul>
          )}
        </article>

        <article className="wb-panel rounded-xl border p-4 space-y-2">
          <h3 className="text-xs font-semibold uppercase tracking-wide">
            Revision-Scoped Dead-Ends (Active: {deadEndEval.active.length} · Superseded: {deadEndEval.historical.length})
          </h3>
          {deadEndEval.active.length === 0 && deadEndEval.historical.length === 0 ? (
            <p className="wb-muted text-xs">No dead-end approaches recorded yet.</p>
          ) : (
            <ul className="space-y-2 text-xs">
              {[...deadEndEval.active, ...deadEndEval.historical].map((d) => (
                <li key={d.deadEndId} className="rounded-lg border p-2.5 space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <strong>{d.strategy}</strong>
                    <span className="wb-muted">
                      {d.activeForRevision ? 'Active on current rev' : `Historical (${d.repoRevision})`}
                    </span>
                  </div>
                  <div className="wb-muted">Command: <code>{d.failingCommand}</code></div>
                  <p className="wb-muted">{d.errorSummary}</p>
                </li>
              ))}
            </ul>
          )}
        </article>
      </div>
    </section>
  );
}
