// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 46 Sprints 46.0.1 + 46.0.2 + 46.0.5 — Golden Snapshot Pool & Multi-Model Shootout Arena UI.
 *
 * - Supports 2–6 contenders with per-contender provider, model, and executionMode (`model-only` vs `full-harness`).
 * - Defaults safe & Browse-Only `$0` (`localOnly: true`, local contenders, unchecked paid & external-code consent).
 * - Respects server-enforced `workspaceVisibility` (`private` cannot be downgraded).
 * - Shows honest `unavailable` / `blocked` / `budget-blocked` / `completed` status with symbols,
 *   collapsible diff previews, per-contender explicit approval checkbox, and deliberate Review & Adopt.
 */

import { useCallback, useEffect, useState } from 'react';
import { extractErrorMessage, fetchJson } from '../api';

interface SnapshotSummary {
  snapshotId: string;
  repoSha: string;
  sourceMode?: string;
  lockfileDigest: string;
  fileCount: number;
  totalBytes: number;
  buildDurationMs: number;
  createdAt: string;
}

interface SnapshotPoolOverview {
  isolationBackend: string;
  hardlinksUsed: false;
  snapshots: SnapshotSummary[];
  forks: Array<{ forkId: string; snapshotId: string; state: string; ownerTag?: string; leaseExpiresAt: string }>;
}

interface ContenderDiffChange {
  relPath: string;
  kind: 'added' | 'modified' | 'deleted';
  diff?: string;
}

interface ContenderScorecard {
  contenderId: string;
  label: string;
  provider: string;
  model: string;
  executionMode: 'model-only' | 'full-harness';
  billingMode: 'local-free' | 'subscription-entitled' | 'metered-api';
  status: 'completed' | 'failed' | 'unavailable' | 'blocked' | 'budget-blocked';
  adoptable: boolean;
  elapsedMs: number;
  passRate: number;
  acceptance: { passedCount: number; totalCount: number; exitCode: number; summary: string };
  securityLab: { status: string; failedCases: number; totalCases: number; note: string };
  cost: { status: string; amountUsd: number | null; note: string };
  diff: {
    addedCount: number;
    modifiedCount: number;
    deletedCount: number;
    linesAdded: number;
    linesRemoved: number;
    patchDigestSha256: string | null;
    changes?: ContenderDiffChange[];
  };
  summary: string;
  error?: string;
}

interface ShootoutRun {
  runId: string;
  runStatus?: 'completed' | 'partial' | 'unavailable' | 'blocked';
  title: string;
  prompt: string;
  repoSha: string;
  repositoryVisibility: 'public' | 'private' | 'synthetic';
  isolationBackend: string;
  hardlinksUsed: false;
  executionModesPresent: string[];
  mixedExecutionModesWarning: boolean;
  contenders: ContenderScorecard[];
  recommendedContenderId: string | null;
  autoMerged: false;
  adopted: { contenderId: string; targetBranch: string; adoptedCommitSha?: string; adoptedAt: string; reviewerId: string } | null;
  totalElapsedMs: number;
  totalMeasuredCostUsd: number;
  hasUnavailableCosts: boolean;
  startedAt: string;
}

interface ContenderDraft {
  id: string;
  provider: string;
  model: string;
  executionMode: 'model-only' | 'full-harness';
}

const PROVIDER_OPTIONS: ReadonlyArray<{ id: string; label: string; defaultModel: string; billing: 'local-free' | 'subscription-entitled' | 'metered-api' }> = [
  { id: 'local-ollama', label: 'Local Ollama ($0)', defaultModel: 'qwen2.5-coder:7b', billing: 'local-free' },
  { id: 'local-lmstudio', label: 'Local LM Studio ($0)', defaultModel: 'qwen2.5-coder-7b-instruct', billing: 'local-free' },
  { id: 'local-llama-cpp', label: 'Local llama.cpp ($0)', defaultModel: 'local-gguf', billing: 'local-free' },
  { id: 'antigravity-agy', label: 'Antigravity agy/ACP (Gemini 4 Neon · Desktop Entitlement)', defaultModel: 'gemini-4-neon', billing: 'subscription-entitled' },
  { id: 'claude-cli', label: 'Claude Code CLI (Desktop Entitlement)', defaultModel: 'claude-sonnet-4-5', billing: 'subscription-entitled' },
  { id: 'codex-cli', label: 'Codex CLI (Desktop Entitlement)', defaultModel: 'gpt-5-codex', billing: 'subscription-entitled' },
  { id: 'gemini-cli', label: 'Gemini CLI (Desktop Entitlement)', defaultModel: 'gemini-2.5-pro', billing: 'subscription-entitled' },
  { id: 'meta-muse-compatible', label: 'Meta Muse Standard (Metered API)', defaultModel: 'muse-spark-1.3', billing: 'metered-api' },
  { id: 'xai-compatible', label: 'xAI Grok (Metered API)', defaultModel: 'grok-4', billing: 'metered-api' },
  { id: 'anthropic', label: 'Anthropic Claude API (Metered)', defaultModel: 'claude-sonnet-4-5', billing: 'metered-api' },
  { id: 'openai', label: 'OpenAI API (Metered)', defaultModel: 'gpt-5.4', billing: 'metered-api' },
  { id: 'google-gemini', label: 'Google Gemini API (Metered)', defaultModel: 'gemini-2.5-pro', billing: 'metered-api' },
];

const LOCAL_IDS = new Set(['local-ollama', 'local-lmstudio', 'local-llama-cpp', 'local-custom']);
const SUBSCRIPTION_IDS = new Set(['antigravity-agy', 'claude-cli', 'codex-cli', 'gemini-cli']);

function billingForProvider(provider: string): 'local-free' | 'subscription-entitled' | 'metered-api' {
  if (LOCAL_IDS.has(provider)) return 'local-free';
  if (SUBSCRIPTION_IDS.has(provider)) return 'subscription-entitled';
  return 'metered-api';
}

function statusSymbol(status: string): string {
  if (status === 'completed' || status === 'passed') return '✓';
  if (status === 'failed') return '✕';
  if (status === 'blocked' || status === 'budget-blocked') return '⊘';
  return '⚠';
}

export function ShootoutArenaView() {
  const [poolOverview, setPoolOverview] = useState<SnapshotPoolOverview | null>(null);
  const [runs, setRuns] = useState<ShootoutRun[]>([]);
  const [serverVisibility, setServerVisibility] = useState<'public' | 'private' | 'synthetic'>('private');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ kind: 'success' | 'warn'; text: string } | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Shootout creation form — defaults safe ($0 localOnly with 2 local contenders!)
  const [title, setTitle] = useState('Fix workspace unit test on pinned commit');
  const [prompt, setPrompt] = useState('Implement the fix cleanly inside the isolated fork without introducing secrets.');
  const [visibility, setVisibility] = useState<'private' | 'public' | 'synthetic'>('private');
  const [localOnly, setLocalOnly] = useState(true);
  const [paidConsent, setPaidConsent] = useState(false);
  const [externalCodeConsent, setExternalCodeConsent] = useState(false);
  const [maxBudgetUsd, setMaxBudgetUsd] = useState('0.00');
  const [contenders, setContenders] = useState<ContenderDraft[]>([
    { id: 'c1', provider: 'local-ollama', model: 'qwen2.5-coder:7b', executionMode: 'full-harness' },
    { id: 'c2', provider: 'local-lmstudio', model: 'qwen2.5-coder-7b-instruct', executionMode: 'model-only' },
  ]);

  const [adoptBranchByKey, setAdoptBranchByKey] = useState<Record<string, string>>({});
  const [adoptApprovedByKey, setAdoptApprovedByKey] = useState<Record<string, boolean>>({});

  const refresh = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const [ov, rj] = await Promise.all([
        fetchJson<SnapshotPoolOverview>('/api/snapshot-pool/overview'),
        fetchJson<{ runs: ShootoutRun[]; workspaceVisibility?: 'public' | 'private' | 'synthetic' }>('/api/shootout/runs'),
      ]);
      setPoolOverview(ov);
      setRuns(Array.isArray(rj.runs) ? rj.runs : []);
      if (rj.workspaceVisibility) {
        setServerVisibility(rj.workspaceVisibility);
        if (rj.workspaceVisibility === 'private') setVisibility('private');
      }
    } catch (err) {
      setErrorMsg(extractErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const updateContender = (idx: number, patch: Partial<ContenderDraft>) => {
    setContenders((prev) => prev.map((c, i) => (i === idx ? { ...c, ...patch } : c)));
  };

  const addContender = () => {
    if (contenders.length >= 6) return;
    const nextIdx = contenders.length + 1;
    const fallback = localOnly ? PROVIDER_OPTIONS[0]! : PROVIDER_OPTIONS[Math.min(nextIdx + 2, PROVIDER_OPTIONS.length - 1)]!;
    setContenders((prev) => [
      ...prev,
      { id: `c${nextIdx}`, provider: fallback.id, model: fallback.defaultModel, executionMode: 'model-only' },
    ]);
  };

  const removeContender = (idx: number) => {
    if (contenders.length <= 2) return;
    setContenders((prev) => prev.filter((_, i) => i !== idx));
  };

  const hasExternalSelected = contenders.some((c) => !LOCAL_IDS.has(c.provider));
  const hasMeteredSelected = contenders.some((c) => billingForProvider(c.provider) === 'metered-api');
  const preflightWarning =
    localOnly && hasExternalSelected
      ? 'Local-only ($0) mode is enabled while an external provider is selected. Uncheck Local-only or pick local providers.'
      : serverVisibility === 'private' && hasExternalSelected && !externalCodeConsent
        ? 'Private workspace requires explicit external code sharing consent before sending prompts to external providers.'
        : hasMeteredSelected && !paidConsent
          ? 'Metered API contenders require explicit paid usage approval and a non-zero USD ceiling.'
          : null;

  const handleBuildSnapshot = async () => {
    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await fetchJson<{ snapshot: SnapshotSummary }>('/api/snapshot-pool/build', {
        method: 'POST',
        body: JSON.stringify({ profileTag: 'shootout-arena' }),
      });
      setStatusMsg({
        kind: 'success',
        text: `✓ Golden snapshot ${res.snapshot.snapshotId} built (${res.snapshot.fileCount} files, ${res.snapshot.buildDurationMs} ms, hardlinksUsed=false).`,
      });
      await refresh();
    } catch (err) {
      setErrorMsg(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleReconcile = async () => {
    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await fetchJson<{ cleanedForkIds: string[]; removedUntrackedDirs: string[] }>('/api/snapshot-pool/reconcile', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      setStatusMsg({
        kind: 'success',
        text: `✓ Reconciled snapshot pool: ${res.cleanedForkIds.length} orphaned fork(s) cleaned, ${res.removedUntrackedDirs.length} stray staging dir(s) removed.`,
      });
      await refresh();
    } catch (err) {
      setErrorMsg(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRunShootout = async () => {
    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await fetchJson<{ run: ShootoutRun }>('/api/shootout/runs', {
        method: 'POST',
        body: JSON.stringify({
          title,
          prompt,
          repositoryVisibility: serverVisibility === 'private' ? 'private' : visibility,
          contenders: contenders.map((c, idx) => ({
            contenderId: `contender-${idx + 1}`,
            label: `${c.provider} / ${c.model}`,
            provider: c.provider,
            model: c.model,
            executionMode: c.executionMode,
            billingMode: billingForProvider(c.provider),
            estimatedMaxCostUsd: billingForProvider(c.provider) === 'metered-api' ? 0.05 : 0,
          })),
          consent: {
            paidUsageApproved: paidConsent,
            maxTotalBudgetUsd: Math.max(0, Number(maxBudgetUsd) || 0),
            externalCodeSharingApproved: externalCodeConsent,
            localOnly,
            publishAsPublicBenchmark: false,
          },
        }),
      });
      const r = res.run;
      if (r.runStatus === 'completed') {
        setStatusMsg({
          kind: 'success',
          text: `✓ Shootout ${r.runId} completed (${r.contenders.length} contenders on ${r.repoSha.slice(0, 12)}, autoMerged=false). Review diffs before adopting.`,
        });
      } else {
        setStatusMsg({
          kind: 'warn',
          text: `⚠ Shootout ${r.runId} finished with status "${r.runStatus ?? 'partial'}" (configure local/BYOK runtimes or review blocked contender errors below; zero placeholder patches created).`,
        });
      }
      await refresh();
    } catch (err) {
      setErrorMsg(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleAdopt = async (run: ShootoutRun, contender: ContenderScorecard) => {
    const key = `${run.runId}:${contender.contenderId}`;
    const approved = Boolean(adoptApprovedByKey[key]);
    const branch = (adoptBranchByKey[key] ?? `shootout/${contender.contenderId}-review`).trim();
    if (!contender.adoptable || !contender.diff.patchDigestSha256 || !approved) return;
    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await fetchJson<{ adoption: { targetBranch: string; adoptedCommitSha?: string } }>(
        `/api/shootout/runs/${encodeURIComponent(run.runId)}/adopt`,
        {
          method: 'POST',
          body: JSON.stringify({
            contenderId: contender.contenderId,
            expectedPatchDigestSha256: contender.diff.patchDigestSha256,
            explicitHumanApproval: true,
            targetBranch: branch,
            reviewerId: 'desktop-operator',
          }),
        },
      );
      setStatusMsg({
        kind: 'success',
        text: `✓ Adopted ${contender.contenderId} onto isolated review branch "${res.adoption.targetBranch}" (commit ${res.adoption.adoptedCommitSha?.slice(0, 10) ?? 'staged'}, main untouched).`,
      });
      await refresh();
    } catch (err) {
      setErrorMsg(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6" data-testid="shootout-arena-view">
      <div className="wb-panel rounded-xl border p-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h2 className="text-lg font-semibold">Multi-Model &amp; Agent Shootout Arena</h2>
            <p className="wb-muted mt-1 text-xs">
              Compare 2–6 contenders on the exact same pinned commit SHA using isolated Golden Snapshot Pool forks (zero mutable hardlinks), Security Lab before acceptance tests, honest cost reporting, and deliberate digest-bound Review &amp; Adopt.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="wb-btn text-xs" disabled={busy} onClick={() => void handleBuildSnapshot()}>
              Build Golden Snapshot
            </button>
            <button type="button" className="wb-btn text-xs" disabled={busy} onClick={() => void handleReconcile()}>
              Reconcile Orphans
            </button>
            <button type="button" className="wb-btn text-xs" disabled={loading || busy} onClick={() => void refresh()}>
              Refresh
            </button>
          </div>
        </div>

        <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4 text-xs">
          <div className="wb-panel-alt rounded-lg border p-3">
            <div className="wb-muted">Isolation Backend</div>
            <div className="mt-1 font-mono font-semibold">{poolOverview?.isolationBackend ?? 'probing…'}</div>
            <div className="wb-muted mt-0.5">hardlinksUsed=false</div>
          </div>
          <div className="wb-panel-alt rounded-lg border p-3">
            <div className="wb-muted">Golden Snapshots</div>
            <div className="mt-1 font-mono font-semibold">{poolOverview?.snapshots.length ?? 0}</div>
            <div className="wb-muted mt-0.5">Secret-free, exact Git tree</div>
          </div>
          <div className="wb-panel-alt rounded-lg border p-3">
            <div className="wb-muted">Active / Retained Forks</div>
            <div className="mt-1 font-mono font-semibold">
              {poolOverview ? poolOverview.forks.filter((f) => f.state !== 'cleaned').length : 0}
            </div>
            <div className="wb-muted mt-0.5">Isolated per contender</div>
          </div>
          <div className="wb-panel-alt rounded-lg border p-3">
            <div className="wb-muted">Recorded Shootouts</div>
            <div className="mt-1 font-mono font-semibold">{runs.length}</div>
            <div className="wb-muted mt-0.5">Zero auto-merge</div>
          </div>
        </div>
      </div>

      {statusMsg && (
        <div role="status" className={`wb-alert ${statusMsg.kind === 'warn' ? 'wb-alert-warn' : 'wb-alert-success'}`}>
          {statusMsg.text}
        </div>
      )}
      {errorMsg && (
        <div role="alert" className="wb-alert wb-alert-danger">
          ✕ {errorMsg}
        </div>
      )}

      <div className="wb-panel rounded-xl border p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">Launch 2–6 Contender Shootout (Explicit Consent &amp; Mode Separation)</h3>
          <button
            type="button"
            className="wb-btn text-xs"
            disabled={busy || contenders.length >= 6}
            onClick={addContender}
          >
            + Add Contender ({contenders.length}/6)
          </button>
        </div>

        <div className="grid grid-cols-1 gap-3 md:grid-cols-2 text-xs">
          <label className="space-y-1">
            <span className="wb-muted">Shootout Title</span>
            <input className="wb-input w-full" value={title} onChange={(e) => setTitle(e.target.value)} />
          </label>
          <label className="space-y-1">
            <span className="wb-muted">
              Repository Visibility {serverVisibility === 'private' ? '(Server-enforced Private)' : ''}
            </span>
            <select
              className="wb-input w-full"
              value={serverVisibility === 'private' ? 'private' : visibility}
              disabled={serverVisibility === 'private'}
              onChange={(e) => setVisibility(e.target.value as 'private' | 'public' | 'synthetic')}
            >
              <option value="private">Private (no public benchmark; external sharing requires consent)</option>
              <option value="public">Public repository</option>
              <option value="synthetic">Synthetic benchmark fixture</option>
            </select>
          </label>
        </div>

        <label className="block space-y-1 text-xs">
          <span className="wb-muted">Task Prompt (dispatched identically to all contenders on the same pinned commit)</span>
          <textarea className="wb-input w-full" rows={2} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
        </label>

        <div className="grid grid-cols-1 gap-3 md:grid-cols-2 text-xs">
          {contenders.map((c, idx) => (
            <div key={c.id} className="wb-panel-alt rounded-lg border p-3 space-y-2">
              <div className="flex items-center justify-between">
                <span className="font-semibold">Contender {idx + 1}</span>
                {contenders.length > 2 && (
                  <button type="button" className="wb-btn text-xs" onClick={() => removeContender(idx)}>
                    Remove
                  </button>
                )}
              </div>
              <label className="block space-y-1">
                <span className="wb-muted">Provider</span>
                <select
                  className="wb-input w-full"
                  value={c.provider}
                  onChange={(e) => {
                    const p = PROVIDER_OPTIONS.find((opt) => opt.id === e.target.value);
                    updateContender(idx, { provider: e.target.value, ...(p ? { model: p.defaultModel } : {}) });
                  }}
                >
                  {PROVIDER_OPTIONS.map((p) => (
                    <option key={p.id} value={p.id}>{p.label}</option>
                  ))}
                </select>
              </label>
              <label className="block space-y-1">
                <span className="wb-muted">Model ID</span>
                <input
                  className="wb-input w-full"
                  value={c.model}
                  onChange={(e) => updateContender(idx, { model: e.target.value })}
                />
              </label>
              <label className="block space-y-1">
                <span className="wb-muted">Execution Mode</span>
                <select
                  className="wb-input w-full"
                  value={c.executionMode}
                  onChange={(e) => updateContender(idx, { executionMode: e.target.value as 'model-only' | 'full-harness' })}
                >
                  <option value="full-harness">full-harness (tools + workspace edits)</option>
                  <option value="model-only">model-only (patch blocks only)</option>
                </select>
              </label>
            </div>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-4 text-xs">
          <label className="flex items-center gap-1.5">
            <input type="checkbox" checked={localOnly} onChange={(e) => setLocalOnly(e.target.checked)} />
            Local-only ($0, blocks all external providers)
          </label>
          <label className="flex items-center gap-1.5">
            <input type="checkbox" checked={paidConsent} onChange={(e) => setPaidConsent(e.target.checked)} />
            Explicitly approve paid/metered provider usage
          </label>
          <label className="flex items-center gap-1.5">
            <input type="checkbox" checked={externalCodeConsent} onChange={(e) => setExternalCodeConsent(e.target.checked)} />
            Explicitly approve sending private code to external providers
          </label>
          <label className="flex items-center gap-1.5">
            <span>Max Budget USD</span>
            <input
              type="number"
              min="0"
              step="0.01"
              className="wb-input w-24"
              value={maxBudgetUsd}
              onChange={(e) => setMaxBudgetUsd(e.target.value)}
            />
          </label>
        </div>

        {preflightWarning && (
          <div role="note" className="wb-alert wb-alert-warn">
            ⚠ {preflightWarning}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            className="wb-btn wb-btn-accent text-xs"
            disabled={busy || Boolean(preflightWarning)}
            onClick={() => void handleRunShootout()}
          >
            {busy ? 'Executing Shootout…' : `Run ${contenders.length}-Contender Shootout`}
          </button>
          <span className="wb-muted text-[11px]">Unconfigured providers report honest unavailable status (zero fake patches).</span>
        </div>
      </div>

      <div className="space-y-4">
        <h3 className="text-sm font-semibold">Side-by-Side Comparison Scorecards &amp; Deliberate Review &amp; Adopt</h3>
        {runs.length === 0 ? (
          <div className="wb-panel rounded-xl border p-5 text-xs wb-muted">
            No Shootout Arena runs recorded yet. Launch a 2–6 contender shootout above to compare diffs, acceptance pass rates, Security Lab status, latency, and cost.
          </div>
        ) : (
          runs.map((run) => (
            <div key={run.runId} className="wb-panel rounded-xl border p-5 space-y-3" data-testid="shootout-run-card">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="font-semibold text-sm">{run.title}</div>
                  <div className="wb-muted text-xs font-mono">
                    {run.runId} · {statusSymbol(run.runStatus ?? 'completed')} {run.runStatus ?? 'completed'} · SHA {run.repoSha.slice(0, 12)} · {run.isolationBackend} · autoMerged=false
                  </div>
                </div>
                <div className="flex flex-wrap gap-1.5 text-[11px]">
                  {run.mixedExecutionModesWarning && (
                    <span className="wb-badge wb-text-warn">⚠ Mixed Modes ({run.executionModesPresent.join(' vs ')})</span>
                  )}
                  {run.adopted ? (
                    <span className="wb-badge wb-text-success">
                      ✓ Adopted {run.adopted.contenderId} → {run.adopted.targetBranch}
                      {run.adopted.adoptedCommitSha ? ` (${run.adopted.adoptedCommitSha.slice(0, 8)})` : ''}
                    </span>
                  ) : (
                    <span className="wb-badge">Pending Human Review</span>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                {run.contenders.map((c) => {
                  const key = `${run.runId}:${c.contenderId}`;
                  const branchVal = adoptBranchByKey[key] ?? `shootout/${c.contenderId}-review`;
                  const approvedVal = Boolean(adoptApprovedByKey[key]);
                  const isRecommended = run.recommendedContenderId === c.contenderId;
                  return (
                    <div key={c.contenderId} className="wb-panel-alt rounded-lg border p-3.5 space-y-2 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-semibold">
                          {c.label} {isRecommended ? '★ Recommended' : ''}
                        </span>
                        <span className="wb-badge">
                          {statusSymbol(c.status)} {c.status} · {c.executionMode}
                        </span>
                      </div>
                      <div className="grid grid-cols-2 gap-1.5 font-mono text-[11px]">
                        <div>Tests: {c.acceptance.passedCount}/{c.acceptance.totalCount} ({c.passRate}%)</div>
                        <div>Time: {c.elapsedMs} ms</div>
                        <div>Security Lab: {statusSymbol(c.securityLab.status)} {c.securityLab.status}</div>
                        <div>
                          Cost: {c.cost.status === 'unavailable' || c.cost.amountUsd === null
                            ? 'unavailable'
                            : `$${c.cost.amountUsd.toFixed(4)} (${c.cost.status})`}
                        </div>
                        <div>Diff: +{c.diff.linesAdded}/-{c.diff.linesRemoved} ({c.diff.addedCount}A/{c.diff.modifiedCount}M/{c.diff.deletedCount}D)</div>
                        <div>Digest: {c.diff.patchDigestSha256 ? c.diff.patchDigestSha256.slice(0, 12) : 'none'}</div>
                      </div>
                      {c.error && <div className="wb-alert wb-alert-warn font-mono text-[11px]">⚠ {c.error}</div>}
                      {c.summary && !c.error && <p className="wb-muted text-[11px]">{c.summary.slice(0, 260)}</p>}

                      {c.diff.changes && c.diff.changes.length > 0 && (
                        <details className="rounded border p-2">
                          <summary className="cursor-pointer font-mono text-[11px]">
                            Inspect Complete Diff ({c.diff.changes.length} file change(s))
                            {!c.adoptable ? ' · Manual Inspection Only (Not Verified for Adoption)' : ''}
                          </summary>
                          <div className="mt-2 max-h-96 overflow-auto space-y-2 font-mono text-[10px]">
                            {c.diff.changes.map((ch) => (
                              <div key={ch.relPath}>
                                <div className="font-semibold">[{ch.kind}] {ch.relPath}</div>
                                {ch.diff && <pre className="whitespace-pre-wrap opacity-85">{ch.diff}</pre>}
                              </div>
                            ))}
                          </div>
                        </details>
                      )}

                      {!run.adopted && c.adoptable && c.securityLab.status === 'passed' && c.diff.patchDigestSha256 && (
                        <div className="space-y-2 border-t pt-2">
                          <label className="block space-y-1">
                            <span className="wb-muted">Target Review Branch (non-protected)</span>
                            <input
                              className="wb-input w-full"
                              value={branchVal}
                              onChange={(e) => setAdoptBranchByKey((prev) => ({ ...prev, [key]: e.target.value }))}
                            />
                          </label>
                          <label className="flex items-center gap-1.5">
                            <input
                              type="checkbox"
                              checked={approvedVal}
                              onChange={(e) => setAdoptApprovedByKey((prev) => ({ ...prev, [key]: e.target.checked }))}
                            />
                            I reviewed this diff and explicitly approve creating review branch commit (digest {c.diff.patchDigestSha256.slice(0, 10)})
                          </label>
                          <button
                            type="button"
                            className="wb-btn wb-btn-accent text-xs"
                            disabled={busy || !approvedVal || !branchVal.trim()}
                            onClick={() => void handleAdopt(run, c)}
                          >
                            Review &amp; Adopt Patch
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
