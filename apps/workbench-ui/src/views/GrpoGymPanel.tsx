// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 46 Sprint 46.0.3 (T17) — Real-Repo Agentic GRPO/QLoRA Learning Gym UI (Learning Studio).
 *
 * - Strictly OFF by default (`autoTrainOnConversations: false`); requires explicit operator opt-in.
 * - Clearly distinguishes `measured-hardware` vs `synthetic-ci-fixture` evidence classes.
 * - Displays reward curve, baseline-vs-candidate comparison, mandatory Eval + Security Lab
 *   promotion gate status (zero bypass), checkpoint lineage, and 1-click rollback.
 */

import { useCallback, useEffect, useState } from 'react';
import { extractErrorMessage, fetchJson } from '../api';

interface GrpoGrant {
  grantId: string;
  grantedBy: string;
  allowPrivateRepo: boolean;
  allowedRecipes: string[];
  createdAt: string;
  revokedAt: string | null;
}

interface GrpoCheckpointRow {
  checkpointId: string;
  parentCheckpointId: string | null;
  generation: number;
  runId: string;
  snapshotId: string;
  repoSha: string;
  recipe: string;
  baseModelId: string;
  evidenceClass: 'measured-hardware' | 'synthetic-ci-fixture';
  hardwareProfile: { device: string; backend: string; qualifiedStatus: string };
  baselineScore: number;
  candidateScore: number;
  status: 'candidate' | 'promoted' | 'rejected' | 'rolled-back';
  evalGate: { passed: boolean; candidateScore: number; baselineScore: number } | null;
  securityGate: { passed: boolean; evidenceOrigin: string; failedCases: number; totalCases: number } | null;
  createdAt: string;
}

interface GrpoRunRow {
  runId: string;
  recipe: string;
  evidenceClass: 'measured-hardware' | 'synthetic-ci-fixture';
  isolationBackend: string;
  hardlinksUsed: false;
  baselineScore: number;
  candidateScore: number;
  forksCreated: number;
  forksCleanedUp: number;
  rewardCurve: Array<{ step: number; meanReward: number; baselineMeanReward: number; passRate: number; blockedCount: number }>;
  completedAt: string;
}

interface GrpoOverview {
  isolationBackend: string;
  hardlinksUsed: false;
  autoTrainOnConversations: false;
  optInActive: boolean;
  activeCheckpointId: string | null;
  grants: GrpoGrant[];
  checkpoints: GrpoCheckpointRow[];
  runs: GrpoRunRow[];
}

export function GrpoGymPanel({
  onStatus,
  onError,
}: {
  onStatus?: (msg: string) => void;
  onError?: (msg: string | null) => void;
}) {
  const [data, setData] = useState<GrpoOverview | null>(null);
  const [allowPrivate, setAllowPrivate] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetchJson<GrpoOverview>('/api/forge/grpo-gym/overview');
      setData(res);
    } catch (err) {
      setNotice(extractErrorMessage(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleGrantOptIn = async () => {
    setBusy(true);
    try {
      const res = await fetchJson<{ grant: GrpoGrant }>('/api/forge/grpo-gym/opt-in', {
        method: 'POST',
        body: JSON.stringify({
          explicitOptIn: true,
          allowPrivateRepo: allowPrivate,
          allowedRecipes: ['grpo-qlora', 'qlora-sft'],
          grantedBy: 'desktop-operator',
        }),
      });
      const msg = `Granted explicit GRPO/QLoRA Learning Gym opt-in (${res.grant.grantId}). Auto-training on conversations remains OFF.`;
      setNotice(msg);
      onStatus?.(msg);
      await load();
    } catch (err) {
      const msg = extractErrorMessage(err);
      setNotice(msg);
      onError?.(msg);
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeGrant = async (grantId: string) => {
    setBusy(true);
    try {
      await fetchJson(`/api/forge/grpo-gym/opt-in/${encodeURIComponent(grantId)}/revoke`, {
        method: 'POST',
        body: JSON.stringify({ actor: 'desktop-operator', reason: 'operator-revoked-from-ui' }),
      });
      const msg = `Revoked opt-in grant ${grantId}; subsequent rollouts are blocked immediately.`;
      setNotice(msg);
      onStatus?.(msg);
      await load();
    } catch (err) {
      const msg = extractErrorMessage(err);
      setNotice(msg);
      onError?.(msg);
    } finally {
      setBusy(false);
    }
  };

  const handleRollback = async (checkpointId: string) => {
    setBusy(true);
    try {
      await fetchJson(`/api/forge/grpo-gym/checkpoints/${encodeURIComponent(checkpointId)}/rollback`, {
        method: 'POST',
        body: JSON.stringify({ actor: 'desktop-operator', reason: 'one-click-ui-rollback' }),
      });
      const msg = `Rolled back active adapter checkpoint to ${checkpointId}.`;
      setNotice(msg);
      onStatus?.(msg);
      await load();
    } catch (err) {
      const msg = extractErrorMessage(err);
      setNotice(msg);
      onError?.(msg);
    } finally {
      setBusy(false);
    }
  };

  const activeGrants = (data?.grants ?? []).filter((g) => !g.revokedAt);

  return (
    <section className="wb-panel rounded-xl border p-5 space-y-4" data-testid="grpo-gym-panel">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-base font-semibold">Real-Repo Agentic GRPO/QLoRA Learning Gym</h3>
          <p className="wb-muted mt-1 text-xs">
            Bounded, isolated Golden Snapshot Pool test-reward rollouts with mandatory Eval + Security Lab promotion gates, checkpoint lineage, and 1-click rollback. Explicit opt-in only — never auto-trains on conversations or private repos.
          </p>
        </div>
        <div className="flex flex-wrap gap-1.5 text-[11px]">
          <span className="wb-badge">Opt-in: {data?.optInActive ? 'Authorized' : 'OFF (Default)'}</span>
          <span className="wb-badge">Backend: {data?.isolationBackend ?? 'probing…'}</span>
          <span className="wb-badge">Auto-train: OFF</span>
        </div>
      </div>

      {notice && (
        <div role="status" aria-live="polite" className="wb-panel-alt rounded-lg border px-3 py-2 text-xs">
          {notice}
        </div>
      )}

      <div className="wb-panel-alt rounded-lg border p-4 space-y-3 text-xs">
        <div className="font-semibold">Explicit Workspace Opt-In</div>
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-1.5">
            <input type="checkbox" checked={allowPrivate} onChange={(e) => setAllowPrivate(e.target.checked)} />
            Authorize private repository rollouts in isolated snapshot forks
          </label>
          <button type="button" className="wb-btn wb-btn-accent text-xs" disabled={busy} onClick={() => void handleGrantOptIn()}>
            Grant Explicit Opt-In
          </button>
          <button type="button" className="wb-btn text-xs" disabled={busy} onClick={() => void load()}>
            Refresh
          </button>
        </div>
        {activeGrants.length > 0 && (
          <div className="space-y-1.5">
            {activeGrants.map((g) => (
              <div key={g.grantId} className="flex flex-wrap items-center justify-between gap-2 rounded border px-2.5 py-1.5 font-mono text-[11px]">
                <span>
                  {g.grantId} · privateRepo={String(g.allowPrivateRepo)} · recipes={g.allowedRecipes.join(',')}
                </span>
                <button type="button" className="wb-btn px-2 py-0.5 text-[11px]" disabled={busy} onClick={() => void handleRevokeGrant(g.grantId)}>
                  Revoke Grant
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 text-xs">
        <div className="wb-panel-alt rounded-lg border p-4 space-y-2">
          <div className="font-semibold">Reward Curve &amp; Baseline vs Candidate Runs</div>
          {!data?.runs.length ? (
            <p className="wb-muted">No snapshot-backed GRPO/QLoRA runs recorded yet. Hardware measurements and synthetic CI fixtures are strictly separated.</p>
          ) : (
            data.runs.map((r) => (
              <div key={r.runId} className="rounded border p-2.5 space-y-1">
                <div className="flex items-center justify-between font-mono text-[11px]">
                  <span className="font-semibold">{r.runId}</span>
                  <span className="wb-badge">{r.evidenceClass}</span>
                </div>
                <div className="wb-muted font-mono text-[11px]">
                  {r.recipe} · baseline={r.baselineScore.toFixed(3)} → candidate={r.candidateScore.toFixed(3)} · forks={r.forksCleanedUp}/{r.forksCreated} cleaned
                </div>
                <div className="flex flex-wrap gap-2 font-mono text-[10px]">
                  {r.rewardCurve.map((pt) => (
                    <span key={pt.step} className="rounded border px-1.5 py-0.5">
                      s{pt.step}: r={pt.meanReward.toFixed(2)} (pass {Math.round(pt.passRate * 100)}%)
                    </span>
                  ))}
                </div>
              </div>
            ))
          )}
        </div>

        <div className="wb-panel-alt rounded-lg border p-4 space-y-2">
          <div className="font-semibold">Checkpoint Lineage &amp; 1-Click Rollback</div>
          {!data?.checkpoints.length ? (
            <p className="wb-muted">No checkpoints yet. Promotion requires BOTH Eval and controlled-target Security Lab pass.</p>
          ) : (
            data.checkpoints.map((c) => {
              const isActive = data.activeCheckpointId === c.checkpointId;
              return (
                <div key={c.checkpointId} className="rounded border p-2.5 space-y-1">
                  <div className="flex flex-wrap items-center justify-between gap-1 font-mono text-[11px]">
                    <span className="font-semibold">
                      gen {c.generation} · {c.checkpointId} {isActive ? '(ACTIVE)' : ''}
                    </span>
                    <span className="wb-badge">{c.status} · {c.evidenceClass}</span>
                  </div>
                  <div className="wb-muted font-mono text-[10px]">
                    {c.hardwareProfile.backend} ({c.hardwareProfile.qualifiedStatus}) · eval={c.evalGate ? (c.evalGate.passed ? 'PASS' : 'BLOCKED') : 'pending'} · security={c.securityGate ? `${c.securityGate.passed ? 'PASS' : 'BLOCKED'} (${c.securityGate.evidenceOrigin})` : 'pending'}
                  </div>
                  {!isActive && c.status === 'rolled-back' && (
                    <button type="button" className="wb-btn px-2 py-0.5 text-[11px]" disabled={busy} onClick={() => void handleRollback(c.checkpointId)}>
                      1-Click Rollback Here
                    </button>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>
    </section>
  );
}
