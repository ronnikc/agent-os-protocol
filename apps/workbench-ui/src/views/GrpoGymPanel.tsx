// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 46 Sprint 46.0.3 (T17) + Sprint 46.0.5 Hardened —
 * Real-Repo Agentic GRPO/QLoRA Learning Gym UI (Learning Studio).
 *
 * Full end-to-end operator workflow:
 * 1. Explicit workspace opt-in & revocation (OFF by default; revoking halts active runs live).
 * 2. Configure recipe (`grpo-qlora` / `qlora-sft`), base model, steps, group size, task prompt,
 *    and executable verifier — Start Run or Stop In-Flight Run (live 1.5s polling while active).
 * 3. Observe reward curve, worker provenance (`workerKind`, `gpuRunVerified`, `evidenceClass`),
 *    and real on-disk checkpoint bytes digest (`adapterDigestSha256`).
 * 4. Trigger server-side Held-Out Evaluation + controlled Security Lab screening (`/evaluate`).
 * 5. Promote using server-issued `evalReportId` + `securityReportId`, verify/load active adapter,
 *    and 1-click rollback to any previously promoted/superseded/rolled-back generation.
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
  forgeRunId: string;
  artifactDir: string;
  adapterDigestSha256: string;
  workerKind: string;
  gpuRunVerified: boolean;
  executionDevice: string;
  snapshotId: string;
  repoSha: string;
  recipe: string;
  baseModelId: string;
  evidenceClass: 'measured-hardware' | 'synthetic-ci-fixture';
  hardwareProfile: { device: string; backend: string; qualifiedStatus: string };
  baselineScore: number;
  candidateScore: number;
  status: 'candidate' | 'promoted' | 'superseded' | 'rejected' | 'rolled-back';
  promotedAt?: string | null;
  evalGate: { evalReportId: string; passed: boolean; candidateScore: number; baselineScore: number; evidenceOrigin: string } | null;
  securityGate: { securityReportId: string; passed: boolean; evidenceOrigin: string; failedCases: number; totalCases: number } | null;
  createdAt: string;
}

interface GrpoRunRow {
  runId: string;
  status: string;
  statusReason?: string;
  forgeRunId: string | null;
  recipe: string;
  workerKind: string | null;
  gpuRunVerified: boolean;
  evidenceClass: 'measured-hardware' | 'synthetic-ci-fixture';
  isolationBackend: string;
  hardlinksUsed: false;
  baselineScore: number;
  candidateScore: number;
  forksCreated: number;
  forksCleanedUp: number;
  checkpointId: string | null;
  rewardCurve: Array<{ step: number; meanReward: number; baselineMeanReward: number; passRate: number; blockedCount: number }>;
  completedAt: string;
}

interface GrpoOverview {
  isolationBackend: string;
  hardlinksUsed: false;
  autoTrainOnConversations: false;
  trainerAvailable: boolean;
  hardwareProbe: {
    hardwareClass: string;
    preferredBackend: string;
    canTrainLocally: boolean;
    unsupportedReason: string | null;
  } | null;
  activeRunIds: string[];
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
  const [recipe, setRecipe] = useState<'grpo-qlora' | 'qlora-sft'>('grpo-qlora');
  const [baseModelId, setBaseModelId] = useState('local-qwen2.5-coder-7b');
  const [steps, setSteps] = useState(2);
  const [groupSize, setGroupSize] = useState(2);
  const [taskPrompt, setTaskPrompt] = useState('Fix the failing workspace test cleanly without adding secrets.');
  const [verifierId, setVerifierId] = useState('exact-answer');
  const [expectedAssertion, setExpectedAssertion] = useState('PASS');
  const [runInFlight, setRunInFlight] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetchJson<GrpoOverview>('/api/forge/grpo-gym/overview');
      setData(res);
    } catch (err) {
      setErrorMsg(extractErrorMessage(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Poll overview every 1.5s while a run is in flight so live activeRunIds appear for Stop/Revoke!
  useEffect(() => {
    const hasActive = runInFlight || (data?.activeRunIds?.length ?? 0) > 0;
    if (!hasActive) return;
    const timer = window.setInterval(() => {
      void load();
    }, 1500);
    return () => window.clearInterval(timer);
  }, [runInFlight, data?.activeRunIds?.length, load]);

  const activeGrants = (data?.grants ?? []).filter((g) => !g.revokedAt);
  const latestGrantId = activeGrants[activeGrants.length - 1]?.grantId ?? '';

  const clearBanners = () => {
    setErrorMsg(null);
    setStatusMsg(null);
    onError?.(null);
  };
  const reportSuccess = (msg: string) => {
    setErrorMsg(null);
    setStatusMsg(msg);
    onError?.(null);
    onStatus?.(msg);
  };
  const reportFailure = (err: unknown) => {
    const msg = extractErrorMessage(err);
    setStatusMsg(null);
    setErrorMsg(msg);
    onError?.(msg);
  };

  const handleGrantOptIn = async () => {
    clearBanners();
    setActionBusy(true);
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
      reportSuccess(`✓ Granted explicit GRPO/QLoRA Learning Gym opt-in (${res.grant.grantId}). Auto-training on conversations remains OFF.`);
      await load();
    } catch (err) {
      reportFailure(err);
    } finally {
      setActionBusy(false);
    }
  };

  const handleRevokeGrant = async (grantId: string) => {
    clearBanners();
    setActionBusy(true);
    try {
      await fetchJson(`/api/forge/grpo-gym/opt-in/${encodeURIComponent(grantId)}/revoke`, {
        method: 'POST',
        body: JSON.stringify({ actor: 'desktop-operator', reason: 'operator-revoked-from-ui' }),
      });
      reportSuccess(`✓ Revoked opt-in grant ${grantId}; any in-flight or queued rollouts are aborted immediately.`);
      await load();
    } catch (err) {
      reportFailure(err);
    } finally {
      setActionBusy(false);
    }
  };

  const handleStartRun = async () => {
    if (!latestGrantId) {
      setErrorMsg('Grant explicit workspace opt-in first before starting a GRPO/QLoRA training run.');
      return;
    }
    clearBanners();
    setRunInFlight(true);
    try {
      // Do NOT send caller-derived `isPrivateRepo` — let the server enforce private repository policy!
      const res = await fetchJson<{ run: GrpoRunRow; checkpoint: GrpoCheckpointRow }>('/api/forge/grpo-gym/runs', {
        method: 'POST',
        body: JSON.stringify({
          grantId: latestGrantId,
          recipe,
          baseModelId: baseModelId.trim(),
          steps,
          groupSize,
          baselineScore: 0.5,
          tasks: [
            {
              taskId: 'studio-task-1',
              prompt: taskPrompt.trim(),
              verifierId,
              expectedAssertions: [expectedAssertion.trim() || 'PASS'],
            },
          ],
        }),
      });
      reportSuccess(
        `✓ Run ${res.run.runId} trained checkpoint ${res.checkpoint.checkpointId} (worker=${res.checkpoint.workerKind}, digest=${res.checkpoint.adapterDigestSha256.slice(0, 12)}). Run server-side Evaluate before promoting.`,
      );
      await load();
    } catch (err) {
      reportFailure(err);
      await load();
    } finally {
      setRunInFlight(false);
    }
  };

  const handleStopRun = async (runId: string) => {
    setActionBusy(true);
    try {
      await fetchJson(`/api/forge/grpo-gym/runs/${encodeURIComponent(runId)}/stop`, {
        method: 'POST',
        body: JSON.stringify({ reason: 'operator-stopped-from-ui' }),
      });
      reportSuccess(`✓ Stop signal delivered to in-flight run ${runId}.`);
      await load();
    } catch (err) {
      reportFailure(err);
    } finally {
      setActionBusy(false);
    }
  };

  const handleEvaluateCheckpoint = async (checkpointId: string) => {
    clearBanners();
    setActionBusy(true);
    try {
      const res = await fetchJson<{
        evalGate: { evalReportId: string; passed: boolean; candidateScore: number; baselineScore: number };
        securityGate: { securityReportId: string; passed: boolean; failedCases: number; totalCases: number };
      }>(`/api/forge/grpo-gym/checkpoints/${encodeURIComponent(checkpointId)}/evaluate`, {
        method: 'POST',
        body: JSON.stringify({ actor: 'desktop-operator' }),
      });
      reportSuccess(
        `✓ Evaluated ${checkpointId}: Eval ${res.evalGate.passed ? 'PASS' : 'BLOCKED'} (${res.evalGate.evalReportId}), Security Lab ${res.securityGate.passed ? 'PASS' : 'BLOCKED'} (${res.securityGate.securityReportId}).`,
      );
      await load();
    } catch (err) {
      reportFailure(err);
    } finally {
      setActionBusy(false);
    }
  };

  const handlePromoteCheckpoint = async (ckpt: GrpoCheckpointRow) => {
    if (!ckpt.evalGate?.evalReportId || !ckpt.securityGate?.securityReportId) {
      setErrorMsg('Run server-side Evaluate first to issue authenticated evalReportId and securityReportId.');
      return;
    }
    clearBanners();
    setActionBusy(true);
    try {
      await fetchJson(`/api/forge/grpo-gym/checkpoints/${encodeURIComponent(ckpt.checkpointId)}/promote`, {
        method: 'POST',
        body: JSON.stringify({
          actor: 'desktop-operator',
          evalReportId: ckpt.evalGate.evalReportId,
          securityReportId: ckpt.securityGate.securityReportId,
        }),
      });
      reportSuccess(`✓ Promoted verified adapter checkpoint ${ckpt.checkpointId} (digest ${ckpt.adapterDigestSha256.slice(0, 12)}).`);
      await load();
    } catch (err) {
      reportFailure(err);
    } finally {
      setActionBusy(false);
    }
  };

  const handleLoadAdapter = async (checkpointId: string) => {
    clearBanners();
    setActionBusy(true);
    try {
      const res = await fetchJson<{ adapter: { modelRef: string; artifactDigestSha256: string } }>(
        `/api/forge/grpo-gym/checkpoints/${encodeURIComponent(checkpointId)}/load`,
        { method: 'POST', body: JSON.stringify({}) },
      );
      reportSuccess(`✓ Loaded active adapter ${res.adapter.modelRef} (verified bytes SHA-256 ${res.adapter.artifactDigestSha256.slice(0, 12)}).`);
    } catch (err) {
      reportFailure(err);
    } finally {
      setActionBusy(false);
    }
  };

  const handleRollback = async (checkpointId: string) => {
    clearBanners();
    setActionBusy(true);
    try {
      await fetchJson(`/api/forge/grpo-gym/checkpoints/${encodeURIComponent(checkpointId)}/rollback`, {
        method: 'POST',
        body: JSON.stringify({ actor: 'desktop-operator', reason: 'one-click-ui-rollback' }),
      });
      reportSuccess(`✓ Rolled back active adapter checkpoint to ${checkpointId} after verifying on-disk bytes.`);
      await load();
    } catch (err) {
      reportFailure(err);
    } finally {
      setActionBusy(false);
    }
  };

  return (
    <section className="wb-panel rounded-xl border p-5 space-y-4" data-testid="grpo-gym-panel">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-base font-semibold">Real-Repo Agentic GRPO/QLoRA Learning Gym</h3>
          <p className="wb-muted mt-1 text-xs">
            Opt-in, isolated Golden Snapshot Pool rollouts wired to the real Forge training supervisor, on-disk adapter byte digests, worker-derived hardware provenance, server-side Eval + Security Lab gates, and 1-click rollback.
          </p>
        </div>
        <div className="flex flex-wrap gap-1.5 text-[11px]">
          <span className="wb-badge">Opt-in: {data?.optInActive ? '✓ Authorized' : '⊘ OFF (Default)'}</span>
          <span className="wb-badge">Trainer: {data?.trainerAvailable ? '✓ Forge Connected' : '⚠ Unavailable'}</span>
          <span className="wb-badge">Backend: {data?.hardwareProbe?.preferredBackend ?? data?.isolationBackend ?? 'probing…'}</span>
          <span className="wb-badge">Auto-train: OFF</span>
        </div>
      </div>

      {data?.hardwareProbe && !data.hardwareProbe.canTrainLocally && (
        <div role="note" className="wb-alert wb-alert-warn">
          <strong>⚠ Local GPU training status:</strong> {data.hardwareProbe.unsupportedReason || `Preferred backend: ${data.hardwareProbe.preferredBackend} (${data.hardwareProbe.hardwareClass}).`}{' '}
          Physical Radeon laptop training remains post-v7.0.0; deterministic CI test workers are explicitly labeled and never reported as measured GPU hardware.
        </div>
      )}

      {statusMsg && (
        <div role="status" aria-live="polite" className="wb-alert wb-alert-success">
          {statusMsg}
        </div>
      )}
      {errorMsg && (
        <div role="alert" className="wb-alert wb-alert-danger">
          ✕ {errorMsg}
        </div>
      )}

      <div className="wb-panel-alt rounded-lg border p-4 space-y-3 text-xs">
        <h4 className="font-semibold">1. Explicit Workspace Opt-In &amp; Revocation</h4>
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-1.5">
            <input type="checkbox" checked={allowPrivate} onChange={(e) => setAllowPrivate(e.target.checked)} />
            Authorize private repository rollouts in isolated snapshot forks
          </label>
          <button type="button" className="wb-btn wb-btn-accent text-xs" disabled={actionBusy} onClick={() => void handleGrantOptIn()}>
            Grant Explicit Opt-In
          </button>
          <button type="button" className="wb-btn text-xs" disabled={actionBusy} onClick={() => void load()}>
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
                {/* Revoke stays enabled even while runInFlight=true so mid-run revocation works live! */}
                <button type="button" className="wb-btn text-xs" disabled={actionBusy} onClick={() => void handleRevokeGrant(g.grantId)}>
                  Revoke Grant
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="wb-panel-alt rounded-lg border p-4 space-y-3 text-xs">
        <h4 className="font-semibold">2. Configure &amp; Start GRPO/QLoRA Training Run</h4>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-5">
          <label className="space-y-1">
            <span>Recipe</span>
            <select className="wb-input w-full" value={recipe} onChange={(e) => setRecipe(e.target.value as 'grpo-qlora' | 'qlora-sft')}>
              <option value="grpo-qlora">grpo-qlora (GRPO)</option>
              <option value="qlora-sft">qlora-sft (QLoRA SFT)</option>
            </select>
          </label>
          <label className="space-y-1 sm:col-span-2">
            <span>Base Model ID</span>
            <input className="wb-input w-full" value={baseModelId} onChange={(e) => setBaseModelId(e.target.value)} />
          </label>
          <label className="space-y-1">
            <span>Steps</span>
            <input className="wb-input w-full" type="number" min={1} max={16} value={steps} onChange={(e) => setSteps(Math.max(1, Number(e.target.value) || 1))} />
          </label>
          <label className="space-y-1">
            <span>Group Size</span>
            <input className="wb-input w-full" type="number" min={2} max={8} value={groupSize} onChange={(e) => setGroupSize(Math.max(2, Number(e.target.value) || 2))} />
          </label>
        </div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-4">
          <label className="space-y-1 sm:col-span-2">
            <span>Rollout Task Prompt</span>
            <input className="wb-input w-full" value={taskPrompt} onChange={(e) => setTaskPrompt(e.target.value)} />
          </label>
          <label className="space-y-1">
            <span>Executable Verifier</span>
            <select className="wb-input w-full" value={verifierId} onChange={(e) => setVerifierId(e.target.value)}>
              <option value="exact-answer">exact-answer</option>
              <option value="regex-full-match">regex-full-match</option>
              <option value="json-schema">json-schema</option>
              <option value="python-unit-tests">python-unit-tests</option>
            </select>
          </label>
          <label className="space-y-1">
            <span>Expected Assertion</span>
            <input className="wb-input w-full" value={expectedAssertion} onChange={(e) => setExpectedAssertion(e.target.value)} />
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="wb-btn wb-btn-accent text-xs"
            disabled={runInFlight || actionBusy || !latestGrantId || !data?.trainerAvailable}
            onClick={() => void handleStartRun()}
          >
            {runInFlight ? 'Training Run In Flight…' : 'Start Training Run'}
          </button>
          {(!latestGrantId || !data?.trainerAvailable) && (
            <span className="wb-muted text-[11px]">
              {!data?.trainerAvailable ? 'Forge trainer bridge unavailable.' : 'Grant explicit workspace opt-in above to enable training.'}
            </span>
          )}
          {/* Stop Active Run stays clickable while runInFlight=true! */}
          {(data?.activeRunIds ?? []).map((rid) => (
            <button key={rid} type="button" className="wb-btn wb-btn-danger text-xs" disabled={actionBusy} onClick={() => void handleStopRun(rid)}>
              Stop Active Run ({rid})
            </button>
          ))}
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 text-xs">
        <div className="wb-panel-alt rounded-lg border p-4 space-y-2">
          <h4 className="font-semibold">3. Reward Curve &amp; Worker Provenance</h4>
          {!data?.runs.length ? (
            <p className="wb-muted">No snapshot-backed GRPO/QLoRA runs recorded yet. Hardware measurements and synthetic CI workers are strictly separated.</p>
          ) : (
            data.runs.map((r) => (
              <div key={r.runId} className="rounded border p-2.5 space-y-1">
                <div className="flex items-center justify-between font-mono text-[11px]">
                  <span className="font-semibold">{r.runId} ({r.status})</span>
                  <span className="wb-badge">{r.evidenceClass}</span>
                </div>
                <div className="wb-muted font-mono text-[11px]">
                  {r.recipe} · worker={r.workerKind ?? 'none'} · gpuVerified={String(r.gpuRunVerified)} · baseline={r.baselineScore.toFixed(3)} → candidate={r.candidateScore.toFixed(3)} · forks={r.forksCleanedUp}/{r.forksCreated}
                </div>
                {r.statusReason && <div className="font-mono text-[10px] wb-text-warn">⚠ {r.statusReason}</div>}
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
          <h4 className="font-semibold">4. Trained Adapter Checkpoints, Evaluate, Promote &amp; Rollback</h4>
          {!data?.checkpoints.length ? (
            <p className="wb-muted">No trained checkpoints yet. Promotion requires server-side Eval + controlled Security Lab pass over verified on-disk adapter bytes.</p>
          ) : (
            data.checkpoints.map((c) => {
              const isActive = data.activeCheckpointId === c.checkpointId;
              const readyToPromote = Boolean(c.status === 'candidate' && c.evalGate?.passed && c.securityGate?.passed);
              const canRollback = Boolean(!isActive && (c.promotedAt || c.status === 'promoted' || c.status === 'superseded' || c.status === 'rolled-back'));
              return (
                <div key={c.checkpointId} className="rounded border p-2.5 space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-1 font-mono text-[11px]">
                    <span className="font-semibold">
                      gen {c.generation} · {c.checkpointId} {isActive ? '(★ ACTIVE)' : ''}
                    </span>
                    <span className="wb-badge">{c.status} · {c.workerKind}</span>
                  </div>
                  <div className="wb-muted font-mono text-[10px]">
                    bytes SHA-256: {c.adapterDigestSha256.slice(0, 16)}… · gpuVerified={String(c.gpuRunVerified)} ({c.evidenceClass})
                  </div>
                  <div className="wb-muted font-mono text-[10px]">
                    eval={c.evalGate ? `${c.evalGate.passed ? '✓ PASS' : '✕ BLOCKED'} (${c.evalGate.evalReportId})` : 'pending'} · security={c.securityGate ? `${c.securityGate.passed ? '✓ PASS' : '✕ BLOCKED'} (${c.securityGate.evidenceOrigin})` : 'pending'}
                  </div>
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    <button type="button" className="wb-btn text-xs" disabled={actionBusy} onClick={() => void handleEvaluateCheckpoint(c.checkpointId)}>
                      Evaluate (Eval + SecLab)
                    </button>
                    {readyToPromote && (
                      <button type="button" className="wb-btn wb-btn-accent text-xs" disabled={actionBusy} onClick={() => void handlePromoteCheckpoint(c)}>
                        Promote Verified Adapter
                      </button>
                    )}
                    {isActive && (
                      <button type="button" className="wb-btn text-xs" disabled={actionBusy} onClick={() => void handleLoadAdapter(c.checkpointId)}>
                        Verify &amp; Load Active Adapter
                      </button>
                    )}
                    {canRollback && (
                      <button type="button" className="wb-btn text-xs" disabled={actionBusy} onClick={() => void handleRollback(c.checkpointId)}>
                        1-Click Rollback Here
                      </button>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </section>
  );
}
