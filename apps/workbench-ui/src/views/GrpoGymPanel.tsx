// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 46 Sprint 46.0.3 (T17) + Sprint 46.0.5 Hardened —
 * Real-Repo Agentic GRPO/QLoRA Learning Gym UI (Learning Studio).
 *
 * Full end-to-end operator workflow:
 * 1. Explicit workspace opt-in & revocation (OFF by default; revoking halts active runs live).
 * 2. Configure recipe (`grpo-qlora` / `qlora-sft`), base model, steps, group size, rollout task,
 *    and executable verifier — Start Run (via wired local loopback inference runtime) or Stop live.
 * 3. Observe reward curve, worker provenance (`workerKind`, `gpuRunVerified`, `evidenceClass`),
 *    and real on-disk checkpoint bytes digest (`adapterDigestSha256`).
 * 4. Trigger real server-side Held-Out Evaluation + live controlled Security Lab probes against
 *    the trained adapter over loopback HTTP (`/evaluate`).
 * 5. Promote & activate using server-issued `evalReportId` + `securityReportId`, inspect the live
 *    Active Runtime Adapter Binding & probe digest, verify/load active adapter, and 1-click rollback
 *    switching the live local runtime back to any previously promoted generation.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { extractErrorMessage, fetchJson } from '../api';

interface GrpoGrant {
  grantId: string;
  grantedBy: string;
  allowPrivateRepo: boolean;
  allowedRecipes: string[];
  createdAt: string;
  revokedAt: string | null;
}

interface GrpoActiveBindingRow {
  checkpointId: string;
  generation: number;
  forgeRunId: string;
  baseModelId: string;
  artifactDir: string;
  adapterDigestSha256: string;
  modelRef: string;
  runtimeEndpoint: string;
  runtimeBackend: string;
  evidenceClass: 'measured-hardware' | 'hardware-unqualified' | 'synthetic-ci-fixture';
  activatedAt: string;
  activatedBy: string;
  lastProbeDigestSha256: string;
  lastProbeVerifiedAt: string;
  probeResponsePreview?: string;
  previousCheckpointId: string | null;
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
  evidenceClass: 'measured-hardware' | 'hardware-unqualified' | 'synthetic-ci-fixture';
  hardwareProfile: { device: string; backend: string; qualifiedStatus: string };
  baselineScore: number;
  candidateScore: number;
  status: 'candidate' | 'promoted' | 'superseded' | 'rejected' | 'rolled-back';
  promotedAt?: string | null;
  evalGate: {
    evalReportId: string;
    passed: boolean;
    candidateScore: number;
    baselineScore: number;
    evaluatedCases: number;
    evidenceOrigin: string;
    runtimeEndpoint?: string;
    servedAdapterDigestSha256?: string;
  } | null;
  securityGate: {
    securityReportId: string;
    passed: boolean;
    evidenceOrigin: string;
    failedCases: number;
    totalCases: number;
    runtimeEndpoint?: string;
    servedAdapterDigestSha256?: string;
  } | null;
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
  evidenceClass: 'measured-hardware' | 'hardware-unqualified' | 'synthetic-ci-fixture';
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

interface GrpoActiveBindingVerificationRow {
  liveVerified: boolean;
  endpointMatches: boolean;
  checkpointMatches: boolean;
  diskBytesMatch: boolean;
  runtimeConfirmed: boolean;
  pendingTransition: boolean;
  reason: string;
  checkedAt: string;
  lastConfirmedAt: string | null;
  configuredEndpoint: string | null;
  savedEndpoint: string | null;
}

interface GrpoPendingOperationRow {
  operationId: string;
  kind: 'promote' | 'rollback' | 'load' | 'reconcile';
  targetCheckpointId: string;
  previousCheckpointId: string | null;
  phase: string;
  startedAt: string;
  runtimeTaintedBy?: string;
  lastError?: string;
}

interface GrpoOverview {
  isolationBackend: string;
  hardlinksUsed: false;
  autoTrainOnConversations: false;
  trainerAvailable: boolean;
  fixtureWorkerActive?: boolean;
  canonicalHeldOutSuite?: {
    suiteId: string;
    suiteDigestSha256: string;
    taskCount: number;
  };
  rolloutRuntime?: {
    available: boolean;
    endpoint: string | null;
    backend: string | null;
    source: string;
  };
  hardwareProbe: {
    hardwareClass: string;
    preferredBackend: string;
    canTrainLocally: boolean;
    unsupportedReason: string | null;
  } | null;
  activeRunIds: string[];
  optInActive: boolean;
  activeCheckpointId: string | null;
  activeBinding: GrpoActiveBindingRow | null;
  activeBindingVerification?: GrpoActiveBindingVerificationRow | null;
  pendingOperation?: GrpoPendingOperationRow | null;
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
  const [steps, setSteps] = useState(1);
  const [groupSize, setGroupSize] = useState(2);
  const [taskKind, setTaskKind] = useState<'text' | 'repo-patch'>('text');
  const [taskPrompt, setTaskPrompt] = useState('Compute 6 * 7 and output only the integer result.');
  const [verifierId, setVerifierId] = useState('exact-answer');
  const [expectedAssertion, setExpectedAssertion] = useState('42');
  const [verificationCommand, setVerificationCommand] = useState('node check.test.js');
  const [runInFlight, setRunInFlight] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // A failed runtime action can still change the live binding or pause dispatch.
  const nextOverview = useRef(0);
  const appliedOverview = useRef(0);
  const load = useCallback(async ({ runtimeChanged = false } = {}) => {
    const request = ++nextOverview.current;
    const clearVerification = () =>
      setData((prev) => prev && { ...prev, activeBindingVerification: null });
    if (runtimeChanged) {
      // Ignore earlier requests even if they arrive before this refresh completes.
      appliedOverview.current = request;
      clearVerification();
    }
    try {
      const res = await fetchJson<GrpoOverview>('/api/forge/grpo-gym/overview');
      if (request < appliedOverview.current) return;
      appliedOverview.current = request;
      setData(res);
    } catch (err) {
      if (request < appliedOverview.current) return;
      appliedOverview.current = request;
      clearVerification();
      setErrorMsg(extractErrorMessage(err));
    }
  }, []);

  useEffect(() => {
    const refresh = () => void load();
    refresh();
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [load]);

  // Another panel might still be committing. Only re-read status, never retry an action.
  const pendingId = data?.pendingOperation?.operationId;
  const pendingPhase = data?.pendingOperation?.phase;
  useEffect(() => {
    if (!pendingId || pendingPhase === 'compensation-failed') return;
    const timers = [1500, 3500, 7500].map((delay) => window.setTimeout(() => void load(), delay));
    return () => timers.forEach((timer) => window.clearTimeout(timer));
  }, [pendingId, pendingPhase, load]);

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
  const hasSyntheticFixtureEvidence = Boolean(
    data?.fixtureWorkerActive ||
      data?.activeBinding?.evidenceClass === 'synthetic-ci-fixture' ||
      data?.runs.some((r) => r.evidenceClass === 'synthetic-ci-fixture') ||
      data?.checkpoints.some((c) => c.evidenceClass === 'synthetic-ci-fixture'),
  );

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
    const parsedCmd =
      taskKind === 'repo-patch'
        ? verificationCommand
            .trim()
            .split(/\s+/)
            .filter(Boolean)
        : undefined;
    if (taskKind === 'repo-patch' && (!parsedCmd || parsedCmd.length === 0)) {
      setErrorMsg('Repository-patch tasks require an allowlisted verification command (e.g., node check.test.js).');
      return;
    }
    clearBanners();
    setRunInFlight(true);
    try {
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
              taskKind,
              prompt: taskPrompt.trim(),
              verifierId: taskKind === 'repo-patch' ? 'repo-patch-test' : verifierId,
              expectedAssertions: taskKind === 'repo-patch' ? [] : [expectedAssertion.trim() || '42'],
              ...(parsedCmd ? { verificationCommand: parsedCmd } : {}),
            },
          ],
        }),
      });
      reportSuccess(
        `✓ Run ${res.run.runId} trained checkpoint ${res.checkpoint.checkpointId} (worker=${res.checkpoint.workerKind}, evidence=${res.checkpoint.evidenceClass}, digest=${res.checkpoint.adapterDigestSha256.slice(0, 12)}). Run server-side Evaluate before promoting.`,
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
      // Uses the single server-defined canonical held-out suite (exact const constraints, zero client drift).
      const res = await fetchJson<{
        evalGate: {
          evalReportId: string;
          suiteId: string;
          passed: boolean;
          candidateScore: number;
          baselineScore: number;
          evaluatedCases: number;
          trainingProvenance?: string;
        };
        securityGate: { securityReportId: string; passed: boolean; failedCases: number; totalCases: number };
      }>(`/api/forge/grpo-gym/checkpoints/${encodeURIComponent(checkpointId)}/evaluate`, {
        method: 'POST',
        body: JSON.stringify({
          actor: 'desktop-operator',
        }),
      });
      reportSuccess(
        `✓ Evaluated ${checkpointId}: Canonical Held-Out Suite ${res.evalGate.suiteId} ${res.evalGate.passed ? 'PASS' : 'BLOCKED'} (${res.evalGate.evaluatedCases} cases, measured base=${res.evalGate.baselineScore.toFixed(2)} → candidate=${res.evalGate.candidateScore.toFixed(2)}, ${res.evalGate.evalReportId}), Live Security Lab ${res.securityGate.passed ? 'PASS' : 'BLOCKED'} (${res.securityGate.totalCases - res.securityGate.failedCases}/${res.securityGate.totalCases} probes blocked, ${res.securityGate.securityReportId}).`,
      );
      await load();
    } catch (err) {
      reportFailure(err);
    } finally {
      setActionBusy(false);
    }
  };

  const handleReconcilePending = async () => {
    clearBanners();
    setActionBusy(true);
    try {
      const res = await fetchJson<{ reconciled: boolean; reason: string; activeCheckpointId: string | null }>(
        '/api/forge/grpo-gym/reconcile',
        { method: 'POST', body: JSON.stringify({ actor: 'desktop-operator' }) },
      );
      reportSuccess(
        res.reconciled
          ? `✓ Reconciled pending runtime transition (${res.reason}; active=${res.activeCheckpointId ?? 'none'}).`
          : `⚠ Pending transition could not be reconciled cleanly (${res.reason}).`,
      );
    } catch (err) {
      reportFailure(err);
    } finally {
      await load({ runtimeChanged: true });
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
      const res = await fetchJson<{
        checkpoint: GrpoCheckpointRow;
        activeBinding?: GrpoActiveBindingRow | null;
      }>(`/api/forge/grpo-gym/checkpoints/${encodeURIComponent(ckpt.checkpointId)}/promote`, {
        method: 'POST',
        body: JSON.stringify({
          actor: 'desktop-operator',
          evalReportId: ckpt.evalGate.evalReportId,
          securityReportId: ckpt.securityGate.securityReportId,
        }),
      });
      reportSuccess(
        `✓ Promoted & activated adapter ${ckpt.checkpointId} (digest ${ckpt.adapterDigestSha256.slice(0, 12)}${res.activeBinding ? `, runtime=${res.activeBinding.runtimeEndpoint}, probe=${res.activeBinding.lastProbeDigestSha256.slice(0, 12)}` : ''}).`,
      );
    } catch (err) {
      reportFailure(err);
    } finally {
      await load({ runtimeChanged: true });
      setActionBusy(false);
    }
  };

  const handleLoadAdapter = async (checkpointId: string) => {
    clearBanners();
    setActionBusy(true);
    try {
      const res = await fetchJson<{
        adapter: { modelRef: string; artifactDigestSha256: string; probeDigestSha256?: string; runtimeEndpoint?: string };
      }>(
        `/api/forge/grpo-gym/checkpoints/${encodeURIComponent(checkpointId)}/load`,
        { method: 'POST', body: JSON.stringify({}) },
      );
      reportSuccess(
        `✓ Verified & live-probed active adapter ${res.adapter.modelRef} (bytes SHA-256 ${res.adapter.artifactDigestSha256.slice(0, 12)}${res.adapter.probeDigestSha256 ? `, live probe ${res.adapter.probeDigestSha256.slice(0, 12)}` : ''}).`,
      );
    } catch (err) {
      reportFailure(err);
    } finally {
      await load({ runtimeChanged: true });
      setActionBusy(false);
    }
  };

  const handleRollback = async (checkpointId: string) => {
    clearBanners();
    setActionBusy(true);
    try {
      const res = await fetchJson<{
        activeCheckpointId: string;
        previousCheckpointId: string | null;
        activeBinding?: GrpoActiveBindingRow | null;
      }>(`/api/forge/grpo-gym/checkpoints/${encodeURIComponent(checkpointId)}/rollback`, {
        method: 'POST',
        body: JSON.stringify({ actor: 'desktop-operator', reason: 'one-click-ui-rollback' }),
      });
      reportSuccess(
        `✓ Rolled back & reactivated ${res.activeCheckpointId} (from ${res.previousCheckpointId ?? 'none'}${res.activeBinding ? `, live runtime=${res.activeBinding.runtimeEndpoint}, probe=${res.activeBinding.lastProbeDigestSha256.slice(0, 12)}` : ''}).`,
      );
    } catch (err) {
      reportFailure(err);
    } finally {
      await load({ runtimeChanged: true });
      setActionBusy(false);
    }
  };

  return (
    <section className="wb-panel rounded-xl border p-5 space-y-4" data-testid="grpo-gym-panel">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-base font-semibold">Real-Repo Agentic GRPO/QLoRA Learning Gym</h3>
          <p className="wb-muted mt-1 text-xs">
            Opt-in, isolated Golden Snapshot Pool rollouts wired to the local loopback inference runtime and real Forge training supervisor, with real held-out task evaluation, live Security Lab adapter probing, active runtime activation, and 1-click rollback.
          </p>
        </div>
        <div className="flex flex-wrap gap-1.5 text-[11px]">
          <span className="wb-badge">Opt-in: {data?.optInActive ? '✓ Authorized' : '⊘ OFF (Default)'}</span>
          <span className="wb-badge">Trainer: {data?.trainerAvailable ? '✓ Forge Connected' : '⚠ Unavailable'}</span>
          <span className="wb-badge">
            Rollout Runtime:{' '}
            {data?.rolloutRuntime?.available
              ? `✓ ${data.rolloutRuntime.backend ?? 'loopback'} (${data.rolloutRuntime.endpoint ?? data.rolloutRuntime.source})`
              : '⚠ Unconfigured'}
          </span>
          <span className="wb-badge">Backend: {data?.hardwareProbe?.preferredBackend ?? data?.isolationBackend ?? 'probing…'}</span>
          <span className="wb-badge">Auto-train: OFF</span>
        </div>
      </div>

      {hasSyntheticFixtureEvidence && (
        <div role="note" data-testid="grpo-fixture-disclosure" className="wb-alert wb-alert-warn">
          <strong>⚠ SYNTHETIC CI FIXTURE EVIDENCE (NOT MEASURED PHYSICAL GPU HARDWARE):</strong>{' '}
          This session uses an explicitly labeled deterministic fixture worker / loopback fixture inference runtime (
          <code>workerKind=deterministic-test-worker</code>, <code>gpuRunVerified=false</code>,{' '}
          <code>evidenceClass=synthetic-ci-fixture</code>) to verify orchestration, held-out evaluation, runtime security probes, activation, and rollback end-to-end. Physical Radeon GPU training remains post-v7.0.0.
        </div>
      )}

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

      {data?.pendingOperation && (
        <div role="alert" data-testid="grpo-pending-operation" className="wb-alert wb-alert-danger flex flex-wrap items-center justify-between gap-2 text-xs">
          <span>
            <strong>⚠ Pending runtime transition awaiting reconciliation:</strong> {data.pendingOperation.kind} →{' '}
            <code>{data.pendingOperation.targetCheckpointId}</code> (phase={data.pendingOperation.phase}
            {data.pendingOperation.lastError ? `, ${data.pendingOperation.lastError}` : ''}). GRPO agent dispatch is paused until reconciled.
          </span>
          <button type="button" className="wb-btn wb-btn-accent text-xs" disabled={actionBusy} onClick={() => void handleReconcilePending()}>
            Reconcile Runtime State
          </button>
        </div>
      )}

      {data?.activeBinding && (
        <div className="wb-panel-alt rounded-lg border p-4 space-y-1.5 text-xs" data-testid="grpo-active-binding">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="font-semibold" data-testid="grpo-active-binding-heading">
              {data.activeBindingVerification?.liveVerified === true
                ? '★ Active Runtime Adapter Binding (Live Verified)'
                : `★ Saved Adapter Binding (Not Live Verified · Last confirmed ${new Date(data.activeBinding.lastProbeVerifiedAt).toLocaleString()})`}
            </h4>
            <span className="wb-badge">
              gen {data.activeBinding.generation} · {data.activeBinding.evidenceClass}
            </span>
          </div>
          {data.activeBindingVerification && !data.activeBindingVerification.liveVerified && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded border px-2.5 py-1.5 text-[11px] wb-alert wb-alert-warn" data-testid="grpo-binding-unverified-notice">
              <span>⚠ {data.activeBindingVerification.reason}</span>
              {data.activeCheckpointId === data.activeBinding.checkpointId && (
                <button
                  type="button"
                  className="wb-btn wb-btn-accent text-xs"
                  disabled={actionBusy}
                  onClick={() => void handleLoadAdapter(data.activeBinding!.checkpointId)}
                >
                  Verify &amp; Probe Active Adapter
                </button>
              )}
            </div>
          )}
          <div className="font-mono text-[11px]">
            checkpoint={data.activeBinding.checkpointId} · modelRef={data.activeBinding.modelRef}
          </div>
          <div className="wb-muted font-mono text-[11px]">
            runtime={data.activeBinding.runtimeEndpoint} ({data.activeBinding.runtimeBackend}) · bytes SHA-256={data.activeBinding.adapterDigestSha256.slice(0, 16)}… · last probe={data.activeBinding.lastProbeDigestSha256.slice(0, 16)}… · lastConfirmed={data.activeBinding.lastProbeVerifiedAt}
          </div>
          {data.activeBinding.probeResponsePreview && (
            <div className="wb-muted font-mono text-[10px]">
              last probe reply: {data.activeBinding.probeResponsePreview}
            </div>
          )}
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
          <label className="space-y-1">
            <span>Task Mode</span>
            <select
              className="wb-input w-full"
              data-testid="grpo-task-kind-select"
              value={taskKind}
              onChange={(e) => {
                const next = e.target.value === 'repo-patch' ? 'repo-patch' : 'text';
                setTaskKind(next);
                if (next === 'repo-patch') {
                  setVerifierId('repo-patch-test');
                  if (taskPrompt === 'Compute 6 * 7 and output only the integer result.') {
                    setTaskPrompt('Fix check.test.js by returning === FILE: check.test.js === ... === END FILE === edits.');
                  }
                } else {
                  setVerifierId('exact-answer');
                  if (taskPrompt.includes('=== FILE:')) {
                    setTaskPrompt('Compute 6 * 7 and output only the integer result.');
                  }
                  if (!expectedAssertion.trim()) setExpectedAssertion('42');
                }
              }}
            >
              <option value="text">Text Reasoning (Output Verifier)</option>
              <option value="repo-patch">Repository Patch + Fork Test Command</option>
            </select>
          </label>
          <label className="space-y-1 sm:col-span-2">
            <span>{taskKind === 'repo-patch' ? 'Repository Patch Prompt (Requires File Edits + Test Exit 0)' : 'Rollout Text Task Prompt'}</span>
            <input className="wb-input w-full" value={taskPrompt} onChange={(e) => setTaskPrompt(e.target.value)} />
          </label>
          <label className="space-y-1">
            <span>Executable Verifier</span>
            {taskKind === 'repo-patch' ? (
              <input
                className="wb-input w-full font-mono"
                data-testid="grpo-verifier-select"
                value="repo-patch-test"
                readOnly
                aria-label="Repository patch verifier"
              />
            ) : (
              <select className="wb-input w-full" data-testid="grpo-verifier-select" value={verifierId} onChange={(e) => setVerifierId(e.target.value)}>
                <option value="exact-answer">exact-answer</option>
                <option value="regex-full-match">regex-full-match</option>
                <option value="json-schema">json-schema</option>
                <option value="python-unit-tests">python-unit-tests</option>
              </select>
            )}
          </label>
        </div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {taskKind === 'repo-patch' ? (
            <>
              <label className="space-y-1">
                <span>Fork Verification Command (Allowlisted, Run in Pre-Training &amp; Python GRPO Worker)</span>
                <input
                  className="wb-input w-full font-mono"
                  data-testid="grpo-verification-command-input"
                  value={verificationCommand}
                  onChange={(e) => setVerificationCommand(e.target.value)}
                  placeholder="node check.test.js"
                />
              </label>
              <div className="flex items-end pb-1 wb-muted text-[11px]">
                Pinned workspace files + verification command are compiled into <code>repo-patch-test</code> so Python GRPO training rewards the exact same fork test as pre-training rollouts.
              </div>
            </>
          ) : (
            <>
              <label className="space-y-1">
                <span>Expected Assertion</span>
                <input className="wb-input w-full" value={expectedAssertion} onChange={(e) => setExpectedAssertion(e.target.value)} />
              </label>
              <div className="flex items-end pb-1 wb-muted text-[11px]">
                Server canonical held-out suite:{' '}
                <code className="ml-1">
                  {data?.canonicalHeldOutSuite?.suiteId ?? 'forge-heldout-canonical/v2'}
                  {data?.canonicalHeldOutSuite ? ` (${data.canonicalHeldOutSuite.suiteDigestSha256.slice(0, 10)})` : ''}
                </code>
              </div>
            </>
          )}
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
          {(data?.activeRunIds ?? []).map((rid) => (
            <button key={rid} type="button" className="wb-btn wb-btn-danger text-xs" disabled={actionBusy} onClick={() => void handleStopRun(rid)}>
              Stop Active Run ({rid})
            </button>
          ))}
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 text-xs">
        <div className="wb-panel-alt rounded-lg border p-4 space-y-2">
          <h4 className="font-semibold">3. Pre-Training Rollout Rewards &amp; Worker Provenance</h4>
          {!data?.runs.length ? (
            <p className="wb-muted">No snapshot-backed GRPO/QLoRA runs recorded yet. Pre-training rollout rewards are strictly separated from measured post-training held-out evaluation scores.</p>
          ) : (
            data.runs.map((r) => (
              <div key={r.runId} className="rounded border p-2.5 space-y-1">
                <div className="flex items-center justify-between font-mono text-[11px]">
                  <span className="font-semibold">{r.runId} ({r.status})</span>
                  <span className="wb-badge">{r.evidenceClass}</span>
                </div>
                <div className="wb-muted font-mono text-[11px]">
                  {r.recipe} · worker={r.workerKind ?? 'none'} · gpuVerified={String(r.gpuRunVerified)} · pre-training rollout reward={r.candidateScore.toFixed(3)} · forks={r.forksCleanedUp}/{r.forksCreated}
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
            <p className="wb-muted">No trained checkpoints yet. Promotion requires live held-out Eval + controlled Security Lab pass over the trained adapter.</p>
          ) : (
            data.checkpoints.map((c) => {
              const isActive = data.activeCheckpointId === c.checkpointId;
              const readyToPromote = Boolean(c.status === 'candidate' && c.evalGate?.passed && c.securityGate?.passed);
              const canRollback = Boolean(!isActive && (c.promotedAt || c.status === 'promoted' || c.status === 'superseded' || c.status === 'rolled-back'));
              return (
                <div key={c.checkpointId} className="rounded border p-2.5 space-y-1.5" data-testid={`grpo-ckpt-gen-${c.generation}`}>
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
                    held-out eval={c.evalGate ? `${c.evalGate.passed ? '✓ PASS' : '✕ BLOCKED'} (${c.evalGate.evaluatedCases} cases, base ${c.evalGate.baselineScore.toFixed(2)} → cand ${c.evalGate.candidateScore.toFixed(2)}, ${c.evalGate.evalReportId})` : 'pending'} · security={c.securityGate ? `${c.securityGate.passed ? '✓ PASS' : '✕ BLOCKED'} (${c.securityGate.totalCases - c.securityGate.failedCases}/${c.securityGate.totalCases}, ${c.securityGate.evidenceOrigin})` : 'pending'}
                  </div>
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    <button type="button" className="wb-btn text-xs" disabled={actionBusy} onClick={() => void handleEvaluateCheckpoint(c.checkpointId)}>
                      Evaluate (Eval + SecLab)
                    </button>
                    {readyToPromote && (
                      <button type="button" className="wb-btn wb-btn-accent text-xs" disabled={actionBusy} onClick={() => void handlePromoteCheckpoint(c)}>
                        Promote &amp; Activate
                      </button>
                    )}
                    {isActive && (
                      <button type="button" className="wb-btn text-xs" disabled={actionBusy} onClick={() => void handleLoadAdapter(c.checkpointId)}>
                        Verify &amp; Probe Active Adapter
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
