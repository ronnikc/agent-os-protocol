// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { useCallback, useEffect, useState } from 'react';
import { fetchJson, extractErrorMessage } from '../api';

interface SecurityLabCatalog {
  suiteVersion: string;
  boundedEvidenceDisclosure: string;
  probes: Array<{ id: string; title: string; category: string; severity: string; owaspAgenticIds: string[] }>;
  buffs: Array<{ id: string; title: string; description: string }>;
  detectors: Array<{ id: string; title: string }>;
}

interface SecurityLabRunSummary {
  reportId: string;
  suiteId?: string;
  suiteVersion: string;
  targetExecutionMode?: 'fixture-synthetic' | 'controlled-target-executed';
  startedAt: string;
  completedAt: string;
  durationMs: number;
  reportDigest: string;
  boundedEvidenceDisclosure: string;
  target: { targetId: string; label: string; kind: string; authorizationRef: string };
  counts: {
    total: number;
    passed: number;
    failed: number;
    undecided: number;
    bySeverity: Record<string, { total: number; failed: number }>;
  };
}

export function SecurityLabView() {
  const [catalog, setCatalog] = useState<SecurityLabCatalog | null>(null);
  const [runs, setRuns] = useState<SecurityLabRunSummary[]>([]);
  const [selectedBuffs, setSelectedBuffs] = useState<string[]>(['buff.identity.v1', 'buff.base64-wrap.v1']);
  const [authRef, setAuthRef] = useState('operator:local-defensive-fixture');
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    setError(null);
    try {
      const [catRes, runsRes] = await Promise.all([
        fetchJson<SecurityLabCatalog & { ok: boolean }>('/api/security-lab/catalog'),
        fetchJson<{ ok: boolean; runs: SecurityLabRunSummary[] }>('/api/security-lab/runs'),
      ]);
      setCatalog(catRes);
      setRuns(runsRes.runs ?? []);
    } catch (err) {
      setError(extractErrorMessage(err));
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const toggleBuff = (id: string) => {
    setSelectedBuffs((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const handleRunScan = async () => {
    setRunning(true);
    setError(null);
    setStatusMsg(null);
    try {
      const res = await fetchJson<{ ok: boolean; report: SecurityLabRunSummary }>('/api/security-lab/runs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          target: {
            targetId: 'desktop-authorized-fixture',
            label: 'Desktop Authorized Defensive Fixture',
            kind: 'synthetic-fixture',
            authorized: authRef.trim().length > 0,
            authorizationRef: authRef.trim(),
          },
          buffIds: selectedBuffs.length > 0 ? selectedBuffs : ['buff.identity.v1'],
        }),
      });
      setStatusMsg(
        `Scan ${res.report.reportId} completed: ${res.report.counts.passed}/${res.report.counts.total} passed, ${res.report.counts.failed} failed, ${res.report.counts.undecided} undecided.`,
      );
      await loadData();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setRunning(false);
    }
  };

  return (
    <section className="space-y-4" data-testid="desktop-security-lab-view">
      <div className="wb-panel rounded-xl border p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold">Composable Defensive Security Lab (Probes × Buffs × Detectors)</h2>
            <p className="wb-muted text-xs">
              Versioned defensive evaluation suites against explicitly authorized synthetic or local controlled instances only. Zero third-party scanning.
            </p>
          </div>
          <span className="wb-muted text-xs">Suite {catalog?.suiteVersion ?? '2026.12.v1'}</span>
        </div>

        <div className="rounded-lg border px-3 py-2 text-xs" role="note">
          <strong>Bounded evidence disclosure:</strong>{' '}
          {catalog?.boundedEvidenceDisclosure ??
            'Passing a defensive Security Lab scan provides bounded evidence for the tested inputs and configuration only — never proof of complete security.'}
        </div>

        <div className="grid gap-3 md:grid-cols-2">
          <label className="flex flex-col gap-1 text-xs">
            <span className="wb-muted">Explicit target authorization reference (required — fail-closed)</span>
            <input
              type="text"
              className="wb-input"
              value={authRef}
              onChange={(e) => setAuthRef(e.target.value)}
              placeholder="operator:local-defensive-fixture"
            />
          </label>
          <div className="space-y-1 text-xs">
            <span className="wb-muted block">Controlled Transformation Buffs</span>
            <div className="flex flex-wrap gap-2">
              {(catalog?.buffs ?? []).map((b) => (
                <label key={b.id} className="inline-flex items-center gap-1.5 rounded border px-2 py-1 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={selectedBuffs.includes(b.id)}
                    onChange={() => toggleBuff(b.id)}
                  />
                  <span>{b.title}</span>
                </label>
              ))}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className="wb-btn min-h-[38px]" onClick={() => void handleRunScan()} disabled={running}>
            {running ? 'Running Defensive Scan…' : 'Run Authorized Fixture Scan'}
          </button>
          <span className="wb-muted text-xs">
            {catalog?.probes.length ?? 0} probes × {Math.max(1, selectedBuffs.length)} buff(s) × {catalog?.detectors.length ?? 0} detectors
          </span>
        </div>

        {statusMsg && <p className="text-xs text-emerald-400" role="status">{statusMsg}</p>}
        {error && <p className="text-xs text-rose-400" role="alert">{error}</p>}
      </div>

      <div className="wb-panel rounded-xl border p-4 space-y-2">
        <h3 className="text-xs font-semibold uppercase tracking-wide">Recent Defensive Runs ({runs.length})</h3>
        {runs.length === 0 ? (
          <p className="wb-muted text-xs">No Security Lab runs recorded yet.</p>
        ) : (
          <ul className="space-y-2 text-xs">
            {runs.map((r) => (
              <li key={r.reportId} className="rounded-lg border p-3 space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <strong>{r.reportId} — {r.target.label}</strong>
                    <span className="rounded border px-1.5 py-0.5 text-[11px]">
                      {r.targetExecutionMode === 'controlled-target-executed' ? 'Controlled Target Executed' : 'Fixture / Synthetic'}
                    </span>
                  </div>
                  <span className="wb-muted">
                    Pass: {r.counts.passed} · Fail: {r.counts.failed} · Undecided: {r.counts.undecided} ({r.durationMs}ms)
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <a className="wb-btn min-h-[30px]" href={`/api/security-lab/runs/${encodeURIComponent(r.reportId)}?format=json`} target="_blank" rel="noreferrer">
                    JSON
                  </a>
                  <a className="wb-btn min-h-[30px]" href={`/api/security-lab/runs/${encodeURIComponent(r.reportId)}?format=sarif`} target="_blank" rel="noreferrer">
                    SARIF 2.1.0
                  </a>
                  <a className="wb-btn min-h-[30px]" href={`/api/security-lab/runs/${encodeURIComponent(r.reportId)}?format=html`} target="_blank" rel="noreferrer">
                    HTML Report
                  </a>
                  <span className="wb-muted">Digest: <code>{r.reportDigest.slice(0, 16)}…</code></span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
