// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { useCallback, useEffect, useState } from 'react';
import { fetchJson, extractErrorMessage } from '../api';

interface AgentSreOverview {
  state: {
    effectiveCapability: string;
    baselineCapability: string;
    stateSeq: number;
    auditChainValid: boolean;
    auditLog: Array<{ seq: number; kind: string; fromCapability: string; toCapability: string; reason: string; at: string }>;
    chaosRuns: Array<{ runId: string; presetId: string; observedState: string; preservedTruthfulOutcome: boolean; executedAt: string }>;
  };
  snapshots: {
    maxErrorBudgetBurn: number;
    anyBudgetExhausted: boolean;
    slis: Array<{
      sli: string;
      targetRatio: number;
      observedRatio: number;
      totalObservations: number;
      errorBudgetBurnFraction: number;
      exhausted: boolean;
    }>;
  };
  effectivePolicy: {
    maxSpendUsd: number;
    maxCapability: string;
    deniedTools: string[];
    localOnly: boolean;
  };
  chaosPresets: Array<{ id: string; title: string; description: string }>;
  owasp: {
    certified: false;
    honestyDisclosure: string;
    summary: { totalCategories: number; evidencedCount: number; partialCount: number; gapDisclosedCount: number };
    categories: Array<{
      id: string;
      name: string;
      status: string;
      actualControls: string[];
      testMappings: string[];
      knownGaps: string[];
      uncertainties: string[];
    }>;
  };
}

export function AgentSreView() {
  const [data, setData] = useState<AgentSreOverview | null>(null);
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const res = await fetchJson<AgentSreOverview & { ok: boolean }>('/api/agent-sre/overview');
      setData(res);
    } catch (err) {
      setError(extractErrorMessage(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const runChaos = async (presetId: string) => {
    setBusy(true);
    setError(null);
    setStatusMsg(null);
    try {
      const res = await fetchJson<{ ok: boolean; result: { observedState: string } }>('/api/agent-sre/chaos', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ presetId }),
      });
      setStatusMsg(`Simulated chaos preset "${presetId}" verified truthful outcome: ${res.result.observedState}.`);
      await load();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="space-y-4" data-testid="desktop-agent-sre-view">
      <div className="wb-panel rounded-xl border p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold">Agent SRE Safety Budgets, Policy Hierarchy &amp; OWASP Coverage</h2>
            <p className="wb-muted text-xs">
              Error-budget burn narrows capability monotonically at execution/tool boundaries using trusted execution-outcome SLIs (requiring a fresh scope-bound DecisionReceipt to restore). Hard denies, revocations, and spend caps always fire immediately.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <a className="wb-btn min-h-[34px]" href="/api/agent-sre/otel" target="_blank" rel="noreferrer">
              Export Scrubbed OTel JSON
            </a>
            <button type="button" className="wb-btn min-h-[34px]" onClick={() => void load()}>
              Refresh
            </button>
          </div>
        </div>

        {data && (
          <div className="grid gap-3 sm:grid-cols-4 text-xs">
            <div className="rounded-lg border p-3">
              <div className="wb-muted">Effective Capability</div>
              <div className="mt-1 font-semibold">{data.state.effectiveCapability}</div>
            </div>
            <div className="rounded-lg border p-3">
              <div className="wb-muted">Monotonic Spend Ceiling</div>
              <div className="mt-1 font-semibold">${data.effectivePolicy.maxSpendUsd.toFixed(2)}</div>
            </div>
            <div className="rounded-lg border p-3">
              <div className="wb-muted">Max Error-Budget Burn</div>
              <div className="mt-1 font-semibold">{(data.snapshots.maxErrorBudgetBurn * 100).toFixed(1)}%</div>
            </div>
            <div className="rounded-lg border p-3">
              <div className="wb-muted">Audit Hash Chain</div>
              <div className="mt-1 font-semibold">{data.state.auditChainValid ? 'Verified' : 'Broken'} ({data.state.auditLog.length})</div>
            </div>
          </div>
        )}

        {statusMsg && <p className="text-xs text-emerald-400" role="status">{statusMsg}</p>}
        {error && <p className="text-xs text-rose-400" role="alert">{error}</p>}
      </div>

      {data && (
        <>
          <div className="wb-panel rounded-xl border p-4 space-y-2">
            <h3 className="text-xs font-semibold uppercase tracking-wide">Controlled Simulated Chaos Fault Presets</h3>
            <div className="grid gap-2 md:grid-cols-2">
              {data.chaosPresets.map((p) => (
                <div key={p.id} className="rounded-lg border p-3 text-xs space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <strong>{p.title}</strong>
                    <button type="button" className="wb-btn min-h-[30px]" disabled={busy} onClick={() => void runChaos(p.id)}>
                      Simulate
                    </button>
                  </div>
                  <p className="wb-muted">{p.description}</p>
                </div>
              ))}
            </div>
          </div>

          <div className="wb-panel rounded-xl border p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-semibold uppercase tracking-wide">
                OWASP Agentic Top 10 Coverage ({data.owasp.summary.evidencedCount} evidenced · {data.owasp.summary.partialCount} partial · {data.owasp.summary.gapDisclosedCount} gaps)
              </h3>
              <span className="wb-muted text-xs">Not a certification</span>
            </div>
            <div className="rounded-lg border px-3 py-2 text-xs" role="note">
              {data.owasp.honestyDisclosure}
            </div>
            <div className="grid gap-2 md:grid-cols-2 text-xs">
              {data.owasp.categories.map((cat) => (
                <article key={cat.id} className="rounded-lg border p-3 space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <strong>{cat.id} · {cat.name}</strong>
                    <span className="wb-muted">{cat.status}</span>
                  </div>
                  <div className="wb-muted"><strong>Controls:</strong> {cat.actualControls.join('; ')}</div>
                  <div className="wb-muted"><strong>Tests:</strong> {cat.testMappings.join(', ')}</div>
                  <div className="wb-muted"><strong>Known gaps:</strong> {cat.knownGaps.join('; ')}</div>
                </article>
              ))}
            </div>
          </div>
        </>
      )}
    </section>
  );
}
