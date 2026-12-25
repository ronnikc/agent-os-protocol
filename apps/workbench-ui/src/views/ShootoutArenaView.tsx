// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 46 Sprints 46.0.1 & 46.0.2 — Golden Snapshot Pool & Multi-Model / Agent Shootout Arena UI.
 *
 * Displays:
 * - Honest Golden Snapshot Pool backend (`apfs-clonefile`, `linux-reflink`, `refs-block-clone`, or
 *   `isolated-copy`, ALWAYS `hardlinksUsed: false`) + build/benchmark/reconcile controls.
 * - 2–6 contender Shootout Arena with explicit `model-only` vs `full-harness` badges, authorized
 *   providers (Antigravity `agy`/ACP, Meta Muse Standard, xAI/Grok, Claude, OpenAI/Codex, legacy
 *   Gemini CLI/API, and Local models), explicit pre-run consent toggles (paid usage, external code
 *   sharing, local-only), side-by-side scorecard (test pass rate, diff, Security Lab, elapsed ms,
 *   honest metered/estimated/unavailable cost), and deliberate Review & Adopt (never auto-merge).
 */

import { useCallback, useEffect, useState } from 'react';
import { extractErrorMessage, fetchJson } from '../api';

interface SnapshotSummary {
  snapshotId: string;
  repoSha: string;
  lockfileDigest: string;
  fileCount: number;
  totalBytes: number;
  buildDurationMs: number;
  createdAt: string;
}

interface ShootoutContenderRow {
  contenderId: string;
  label: string;
  provider: string;
  model: string;
  executionMode: 'model-only' | 'full-harness';
  billingMode: 'local-free' | 'subscription-entitled' | 'metered-api';
  status: string;
  passRate: number;
  elapsedMs: number;
  acceptance: { passedCount: number; totalCount: number; summary: string };
  securityLab: { status: string; failedCases: number; totalCases: number; note: string };
  cost: { status: 'metered' | 'estimated' | 'unavailable'; amountUsd: number | null; note: string };
  diff: {
    addedCount: number;
    modifiedCount: number;
    deletedCount: number;
    linesAdded: number;
    linesRemoved: number;
    patchDigestSha256: string;
  };
  summary: string;
  error?: string;
}

interface ShootoutRunRow {
  runId: string;
  title: string;
  repoSha: string;
  repositoryVisibility: string;
  isolationBackend: string;
  hardlinksUsed: false;
  executionModesPresent: string[];
  mixedExecutionModesWarning: boolean;
  recommendedContenderId: string | null;
  autoMerged: false;
  adopted: { contenderId: string; targetBranch: string; reviewerId: string; adoptedAt: string } | null;
  contenders: ShootoutContenderRow[];
  totalElapsedMs: number;
  totalMeasuredCostUsd: number;
  hasUnavailableCosts: boolean;
}

export function ShootoutArenaView() {
  const [backend, setBackend] = useState<string>('probing…');
  const [snapshots, setSnapshots] = useState<SnapshotSummary[]>([]);
  const [runs, setRuns] = useState<ShootoutRunRow[]>([]);
  const [providers, setProviders] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [adoptBranch, setAdoptBranch] = useState('shootout/review-adopt');
  const [benchmark, setBenchmark] = useState<{
    platform: string;
    arch: string;
    isolationBackend: string;
    coldBuildP50Ms: number;
    coldBuildP95Ms: number;
    warmForkP50Ms: number;
    warmForkP95Ms: number;
    fileCount: number;
  } | null>(null);
  const [runTitle, setRunTitle] = useState('Compare models on pinned HEAD');
  const [runPrompt, setRunPrompt] = useState('Implement the scoped fix and pass workspace acceptance tests.');
  const [repoVis, setRepoVis] = useState<'private' | 'public' | 'synthetic'>('private');
  const [localOnly, setLocalOnly] = useState(true);
  const [paidConsent, setPaidConsent] = useState(false);
  const [externalCodeConsent, setExternalCodeConsent] = useState(false);
  const [maxBudgetUsd, setMaxBudgetUsd] = useState('0.00');
  const [contenderAProvider, setContenderAProvider] = useState('local-ollama');
  const [contenderAModel, setContenderAModel] = useState('qwen2.5-coder:7b');
  const [contenderAMode, setContenderAMode] = useState<'model-only' | 'full-harness'>('full-harness');
  const [contenderBProvider, setContenderBProvider] = useState('antigravity-agy');
  const [contenderBModel, setContenderBModel] = useState('gemini-neon');
  const [contenderBMode, setContenderBMode] = useState<'model-only' | 'full-harness'>('full-harness');

  const refresh = useCallback(async () => {
    try {
      const [pj, rj] = await Promise.all([
        fetchJson<{ isolationBackend?: string; snapshots?: SnapshotSummary[] }>('/api/snapshot-pool/overview'),
        fetchJson<{ runs?: ShootoutRunRow[]; authorizedProviders?: string[] }>('/api/shootout/runs'),
      ]);
      setBackend(String(pj.isolationBackend ?? 'isolated-copy'));
      setSnapshots(Array.isArray(pj.snapshots) ? pj.snapshots : []);
      setRuns(Array.isArray(rj.runs) ? rj.runs : []);
      setProviders(Array.isArray(rj.authorizedProviders) ? rj.authorizedProviders : []);
    } catch (err) {
      setErrorMsg(extractErrorMessage(err));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const handleBuildSnapshot = async () => {
    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const json = await fetchJson<{ snapshot: SnapshotSummary }>('/api/snapshot-pool/build', {
        method: 'POST',
        body: JSON.stringify({ profileTag: 'workbench-manual' }),
      });
      setStatusMsg(`Built immutable golden snapshot ${json.snapshot.snapshotId} (${json.snapshot.fileCount} files in ${json.snapshot.buildDurationMs} ms, hardlinksUsed=false).`);
      await refresh();
    } catch (err) {
      setErrorMsg(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleBenchmarkPool = async () => {
    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const json = await fetchJson<{
        benchmark: {
          platform: string;
          arch: string;
          isolationBackend: string;
          coldBuildP50Ms: number;
          coldBuildP95Ms: number;
          warmForkP50Ms: number;
          warmForkP95Ms: number;
          fileCount: number;
        };
      }>('/api/snapshot-pool/benchmark', {
        method: 'POST',
        body: JSON.stringify({ iterations: 3 }),
      });
      setBenchmark(json.benchmark);
      setStatusMsg(
        `Measured ${json.benchmark.isolationBackend} (${json.benchmark.platform}/${json.benchmark.arch}): cold p50=${json.benchmark.coldBuildP50Ms}ms, warm fork p50=${json.benchmark.warmForkP50Ms}ms.`,
      );
    } catch (err) {
      setErrorMsg(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleLaunchShootout = async () => {
    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const isLocal = (p: string) => p.startsWith('local-');
      const billing = (p: string) =>
        isLocal(p) ? 'local-free' : p === 'antigravity-agy' ? 'subscription-entitled' : 'metered-api';
      const json = await fetchJson<{ run: ShootoutRunRow }>('/api/shootout/runs', {
        method: 'POST',
        body: JSON.stringify({
          title: runTitle.trim() || 'Shootout Run',
          prompt: runPrompt.trim() || 'Evaluate contenders on pinned workspace snapshot.',
          repositoryVisibility: repoVis,
          consent: {
            localOnly,
            paidUsageApproved: paidConsent,
            externalCodeSharingApproved: externalCodeConsent,
            maxTotalBudgetUsd: Number.parseFloat(maxBudgetUsd) || 0,
            publishAsPublicBenchmark: false,
          },
          contenders: [
            {
              contenderId: 'contender-a',
              label: `${contenderAProvider} (${contenderAModel})`,
              provider: contenderAProvider,
              model: contenderAModel,
              executionMode: contenderAMode,
              billingMode: billing(contenderAProvider),
            },
            {
              contenderId: 'contender-b',
              label: `${contenderBProvider} (${contenderBModel})`,
              provider: contenderBProvider,
              model: contenderBModel,
              executionMode: contenderBMode,
              billingMode: billing(contenderBProvider),
            },
          ],
        }),
      });
      setStatusMsg(`Shootout run ${json.run.runId} finished on pinned SHA ${json.run.repoSha.slice(0, 12)} (autoMerged=false).`);
      await refresh();
    } catch (err) {
      setErrorMsg(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleAdopt = async (runId: string, contender: ShootoutContenderRow) => {
    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      await fetchJson(`/api/shootout/runs/${encodeURIComponent(runId)}/adopt`, {
        method: 'POST',
        body: JSON.stringify({
          contenderId: contender.contenderId,
          expectedPatchDigestSha256: contender.diff.patchDigestSha256,
          targetBranch: adoptBranch,
          reviewerId: 'desktop-operator',
        }),
      });
      setStatusMsg(`Adopted ${contender.label} onto review branch "${adoptBranch}" with pre-apply backup (never auto-merged).`);
      await refresh();
    } catch (err) {
      setErrorMsg(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4" data-testid="shootout-arena-view">
      <section className="wb-panel rounded-xl border p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-base font-semibold">Golden Snapshot Pool &amp; Multi-Model Shootout Arena</h3>
            <p className="wb-muted mt-1 text-xs">
              Compare 2–6 authorized models or full agent harnesses on the exact same pinned commit inside isolated CoW/copy forks (zero mutable hardlinks), with explicit pre-run consent and side-by-side Review &amp; Adopt (never auto-merged).
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className="wb-btn wb-btn-accent text-xs" disabled={busy} onClick={handleBuildSnapshot}>
              {busy ? 'Working…' : 'Build Golden Snapshot'}
            </button>
            <button type="button" className="wb-btn text-xs" disabled={busy} onClick={handleBenchmarkPool}>
              Measure Cold/Warm Timings
            </button>
            <button type="button" className="wb-btn text-xs" disabled={busy} onClick={() => void refresh()}>
              Refresh
            </button>
          </div>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-3 text-xs">
          <div className="wb-panel-alt rounded-lg border p-3">
            <div className="wb-muted">Isolation Backend</div>
            <div className="mt-1 font-mono font-semibold">{backend}</div>
            <div className="wb-muted mt-0.5">Mutable hardlinks strictly forbidden</div>
          </div>
          <div className="wb-panel-alt rounded-lg border p-3">
            <div className="wb-muted">Golden Snapshots</div>
            <div className="mt-1 font-mono font-semibold">{snapshots.length}</div>
            <div className="wb-muted mt-0.5">Secret-free &amp; SHA-pinned</div>
          </div>
          <div className="wb-panel-alt rounded-lg border p-3">
            <div className="wb-muted">Authorized Providers</div>
            <div className="mt-1 font-mono font-semibold">{providers.length}</div>
            <div className="wb-muted mt-0.5">Antigravity ACP, Muse, Grok, Claude, Codex, Gemini &amp; Local</div>
          </div>
        </div>

        {benchmark && (
          <div className="mt-3 wb-panel-alt rounded-lg border p-3 text-xs font-mono">
            Measured [{benchmark.platform}/{benchmark.arch} · {benchmark.isolationBackend} · {benchmark.fileCount} files]:
            {' '}cold build p50={benchmark.coldBuildP50Ms}ms / p95={benchmark.coldBuildP95Ms}ms · warm fork p50={benchmark.warmForkP50Ms}ms / p95={benchmark.warmForkP95Ms}ms
          </div>
        )}

        {statusMsg && (
          <div className="mt-3 rounded-lg border border-emerald-500/40 bg-emerald-500/10 p-3 text-xs text-emerald-300" role="status">
            {statusMsg}
          </div>
        )}
        {errorMsg && (
          <div className="mt-3 rounded-lg border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-300" role="alert">
            {errorMsg}
          </div>
        )}
      </section>

      <section className="wb-panel rounded-xl border p-5 space-y-3" data-testid="shootout-launch-form">
        <h4 className="text-sm font-semibold">Launch New Shootout Run (Explicit Consent Required)</h4>
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2 text-xs">
          <label className="flex flex-col gap-1">
            <span className="wb-muted">Run Title</span>
            <input className="wb-input text-xs" value={runTitle} onChange={(e) => setRunTitle(e.target.value)} />
          </label>
          <label className="flex flex-col gap-1">
            <span className="wb-muted">Repository Visibility</span>
            <select className="wb-input text-xs" value={repoVis} onChange={(e) => setRepoVis(e.target.value as 'private' | 'public' | 'synthetic')}>
              <option value="private">Private (blocks external code sharing unless approved)</option>
              <option value="public">Public</option>
              <option value="synthetic">Synthetic fixture</option>
            </select>
          </label>
          <label className="flex flex-col gap-1 md:col-span-2">
            <span className="wb-muted">Prompt / Task</span>
            <input className="wb-input text-xs" value={runPrompt} onChange={(e) => setRunPrompt(e.target.value)} />
          </label>
          <div className="wb-panel-alt rounded-lg border p-3 space-y-2">
            <div className="font-semibold">Contender A</div>
            <select className="wb-input text-xs w-full" aria-label="Contender A provider" value={contenderAProvider} onChange={(e) => setContenderAProvider(e.target.value)}>
              {(providers.length ? providers : ['local-ollama', 'antigravity-agy', 'meta-muse-compatible', 'xai-compatible', 'anthropic', 'openai', 'codex-cli', 'claude-cli', 'gemini-cli', 'google-gemini']).map((p) => (
                <option key={p} value={p}>{p}</option>
              ))}
            </select>
            <input className="wb-input text-xs w-full" aria-label="Contender A model" value={contenderAModel} onChange={(e) => setContenderAModel(e.target.value)} />
            <select className="wb-input text-xs w-full" aria-label="Contender A execution mode" value={contenderAMode} onChange={(e) => setContenderAMode(e.target.value as 'model-only' | 'full-harness')}>
              <option value="full-harness">full-harness</option>
              <option value="model-only">model-only</option>
            </select>
          </div>
          <div className="wb-panel-alt rounded-lg border p-3 space-y-2">
            <div className="font-semibold">Contender B</div>
            <select className="wb-input text-xs w-full" aria-label="Contender B provider" value={contenderBProvider} onChange={(e) => setContenderBProvider(e.target.value)}>
              {(providers.length ? providers : ['local-ollama', 'antigravity-agy', 'meta-muse-compatible', 'xai-compatible', 'anthropic', 'openai', 'codex-cli', 'claude-cli', 'gemini-cli', 'google-gemini']).map((p) => (
                <option key={p} value={p}>{p}</option>
              ))}
            </select>
            <input className="wb-input text-xs w-full" aria-label="Contender B model" value={contenderBModel} onChange={(e) => setContenderBModel(e.target.value)} />
            <select className="wb-input text-xs w-full" aria-label="Contender B execution mode" value={contenderBMode} onChange={(e) => setContenderBMode(e.target.value as 'model-only' | 'full-harness')}>
              <option value="full-harness">full-harness</option>
              <option value="model-only">model-only</option>
            </select>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-4 text-xs">
          <label className="flex items-center gap-1.5">
            <input type="checkbox" checked={localOnly} onChange={(e) => setLocalOnly(e.target.checked)} />
            Local-only ($0 strict)
          </label>
          <label className="flex items-center gap-1.5">
            <input type="checkbox" checked={paidConsent} onChange={(e) => setPaidConsent(e.target.checked)} />
            Approve paid/metered usage
          </label>
          <label className="flex items-center gap-1.5">
            <input type="checkbox" checked={externalCodeConsent} onChange={(e) => setExternalCodeConsent(e.target.checked)} />
            Approve external private-code sharing
          </label>
          <label className="flex items-center gap-1.5">
            <span className="wb-muted">Max Budget (USD):</span>
            <input className="wb-input text-xs w-20 font-mono" value={maxBudgetUsd} onChange={(e) => setMaxBudgetUsd(e.target.value)} />
          </label>
          <button type="button" className="wb-btn wb-btn-accent text-xs" disabled={busy} onClick={() => void handleLaunchShootout()}>
            Run Shootout (No Auto-Merge)
          </button>
        </div>
      </section>

      <section className="wb-panel rounded-xl border p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="text-sm font-semibold">Shootout Runs &amp; Side-by-Side Review</h4>
          <label className="flex items-center gap-2 text-xs">
            <span className="wb-muted">Adopt Branch:</span>
            <input
              type="text"
              value={adoptBranch}
              onChange={(e) => setAdoptBranch(e.target.value)}
              className="wb-input text-xs font-mono"
              aria-label="Target adoption branch"
            />
          </label>
        </div>

        {runs.length === 0 ? (
          <p className="wb-muted text-xs">
            No shootout runs recorded yet. Launch a 2–6 contender shootout via the API or CLI against a pinned commit with explicit paid/external-code consent.
          </p>
        ) : (
          runs.map((run) => (
            <article key={run.runId} className="wb-panel-alt rounded-lg border p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="text-sm font-semibold">{run.title}</div>
                  <div className="wb-muted font-mono text-[11px]">
                    {run.runId} · SHA {run.repoSha.slice(0, 12)} · {run.isolationBackend} · {run.repositoryVisibility} · autoMerged=false
                  </div>
                </div>
                <div className="flex flex-wrap gap-1.5 text-[11px]">
                  {run.mixedExecutionModesWarning && (
                    <span className="rounded border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-amber-300">
                      Mixed modes (model-only + full-harness)
                    </span>
                  )}
                  {run.adopted && (
                    <span className="rounded border border-emerald-500/40 bg-emerald-500/10 px-2 py-0.5 text-emerald-300">
                      Adopted: {run.adopted.contenderId} → {run.adopted.targetBranch}
                    </span>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
                {run.contenders.map((c) => (
                  <div key={c.contenderId} className="rounded-lg border p-3 text-xs space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold">{c.label}</span>
                      <span className="font-mono text-[10px] opacity-80">
                        {c.executionMode} · {c.provider}/{c.model}
                      </span>
                    </div>
                    <div className="flex flex-wrap gap-2 font-mono text-[11px]">
                      <span>Tests: {c.acceptance.passedCount}/{c.acceptance.totalCount} ({c.passRate}%)</span>
                      <span>Diff: +{c.diff.linesAdded}/-{c.diff.linesRemoved}</span>
                      <span>Security: {c.securityLab.status}</span>
                      <span>Time: {c.elapsedMs}ms</span>
                      <span>
                        Cost: {c.cost.amountUsd !== null ? `$${c.cost.amountUsd.toFixed(4)} (${c.cost.status})` : c.cost.status}
                      </span>
                    </div>
                    {!run.adopted && c.status === 'completed' && c.securityLab.status !== 'failed' && (
                      <button
                        type="button"
                        className="wb-btn text-[11px]"
                        disabled={busy}
                        onClick={() => void handleAdopt(run.runId, c)}
                      >
                        Review &amp; Adopt Patch
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </article>
          ))
        )}
      </section>
    </div>
  );
}
