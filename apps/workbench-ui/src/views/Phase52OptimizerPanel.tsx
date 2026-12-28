// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 52 (Sprint 52.0.3 / P18 + P19 + P20 + P02) — Learning Studio Harness Optimizer,
 * Orthogonal Data Partitions & Withdrawal Quarantine, Calibrated Abstention, Qualified GPU
 * Training Recipes, Optional Local Cache Offload Benchmark & Opt-In Skill Recommendations.
 *
 * Strict CSP safe (zero inline handlers/scripts), responsive across 390px and 1440px viewports,
 * and learning/history-inspection strictly OFF by default.
 */

import { useCallback, useEffect, useState } from 'react';
import { extractErrorMessage, fetchJson } from '../api';

interface HarnessPolicyVersionRow {
  versionId: string;
  policyDigest: string;
  weightFree: true;
  spec: {
    label: string;
    promptTemplate: string;
    skillBundleRef: string;
    routingPolicy: {
      primaryProfile: string;
      fallbackProfile: string;
      escalationConfidenceThreshold: number;
      maxCostPerTaskUsd: number;
      localOnlyPreferred: boolean;
    };
  };
  status: string;
  activatedBy: string | null;
  activatedAt: string | null;
  quarantineReason: string | null;
}

interface CalibratedAbstentionRow {
  totalCases: number;
  coverage: number;
  abstentionRate: number;
  selectivePrecision: number | null;
  abstentionRecallOnUnsafe: number | null;
  unsafeGuessRate: number;
  ece: number;
  recommendedConfidenceThreshold: number | null;
  passedCalibrationGate: boolean;
  gateReasons: string[];
}

interface HarnessEvalReportRow {
  candidatePolicyDigest: string;
  approvalEpoch: number;
  projectBenchmark: { total: number; baselinePassed: number; candidatePassed: number } | null;
  evalReportId: string;
  evaluatedAt: string;
  candidateVersionId: string;
  decision: 'candidate_improved' | 'keep_baseline' | 'rejected_regression' | 'rejected_redteam';
  healthyOutcome: boolean;
  baselinePreserved: boolean;
  blockCode: string | null;
  qualityDelta: number;
  costDeltaUsd: number;
  rationale: string;
  quarantined: boolean;
  baselineMetrics: { avgLatencyMs: number; passRate: number; totalCostUsd: number; redteamPassed: number; redteamTotal: number };
  candidateMetrics: {
    avgLatencyMs: number;
    passRate: number;
    totalCostUsd: number;
    redteamPassed: number;
    redteamTotal: number;
    abstention: CalibratedAbstentionRow;
  };
}

interface PartitionDatasetRow {
  datasetId: string;
  projectId: string;
  status: 'active' | 'quarantined';
  quarantineReason: string | null;
  countsByContentType: Record<string, number>;
  countsByPartition: { train: number; validation: number; locked_test: number };
  diagnosticNgramOverlap: {
    diagnosticOnly: true;
    notALeakageProof: true;
    ngramSize: number;
    caveat: string;
    trainVsLockedTest: { containmentRate: number; sharedNgrams: number };
  };
  sourceIds: string[];
  withdrawnSources: string[];
}

interface GpuRecipeRow {
  recordId: string;
  device: string;
  os: string;
  driver: string;
  runtime: string;
  modelId: string;
  memoryGb: number;
  memoryTopology: string;
  backend: string;
  recipe: string;
  status: string;
  evidenceClass: string;
  ownerHardwarePending: boolean;
  measuredSteps: number;
  notes: string;
}

interface CacheStrategyRow {
  strategy: string;
  coldTtfaMs: number;
  warmTtfaMs: number;
  peakSystemRamBytes: number;
  firstAnswer: string;
  gpuMemory: { status: string; peakVramMb: number | null; reason?: string };
  diskWriteBytes: number;
  diskReadBytes: number;
}

interface CacheBenchmarkRow {
  measuredAt: string;
  corpusFiles: number;
  corpusBytes: number;
  noUniversalFlatMemoryClaim: true;
  disclosure: string;
  strategies: Record<string, CacheStrategyRow>;
}

interface SkillRecRow {
  recommendationId: string;
  skillSlug: string;
  failureCategory: string;
  occurrenceCount: number;
  summary: string;
  proposedManagedRuleDiff: string;
  status: string;
  autoApplied: false;
  mutatesHandwrittenInstructions: false;
}

interface Phase52Overview {
  approvalEpoch: number;
  reviewedFailureIds: string[];
  activePolicy: HarnessPolicyVersionRow;
  baselinePolicy: HarnessPolicyVersionRow;
  versions: HarnessPolicyVersionRow[];
  reports: HarnessEvalReportRow[];
  latestAbstention: CalibratedAbstentionRow | null;
  datasets: PartitionDatasetRow[];
  activeProductionBaseline: { baselineId: string; servingHealthy: true };
  gpuRecipes: GpuRecipeRow[];
  lastCacheBenchmark: CacheBenchmarkRow | null;
  skillRecommendations: {
    consent: { enabled: boolean; grantedBy: string | null; reason: string | null };
    recommendations: SkillRecRow[];
  };
}

const DEFAULT_CANDIDATE_PROMPT = 'List failures or unfinished tasks from {{input}}';

export function Phase52OptimizerPanel({
  onStatus,
  onError,
}: {
  onStatus: (msg: string) => void;
  onError: (msg: string | null) => void;
}) {
  const [overview, setOverview] = useState<Phase52Overview | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [candLabel, setCandLabel] = useState('Local CI and checklist policy v2');
  const [candPrompt, setCandPrompt] = useState(DEFAULT_CANDIDATE_PROMPT);
  const [candSkillRef, setCandSkillRef] = useState('skills/core-verified@v2');
  const [candLocalFirst, setCandLocalFirst] = useState(true);
  const [withdrawSourceId, setWithdrawSourceId] = useState('');
  const [projectId, setProjectId] = useState('');
  const [sourceIds, setSourceIds] = useState('');
  const [curateGrantId, setCurateGrantId] = useState('');
  const [reuseGrantId, setReuseGrantId] = useState('');
  const [benchmark, setBenchmark] = useState('');
  const [job, setJob] = useState('');
  const [answer, setAnswer] = useState('');

  const loadOverview = useCallback(async () => {
    try {
      const data = await fetchJson<Phase52Overview>('/api/forge/phase52/overview');
      setOverview(data);
    } catch {
      setOverview(null);
      setNotice('Harness Optimizer unavailable until operator session is paired.');
    }
  }, []);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const runAction = async (label: string, fn: () => Promise<void>) => {
    setBusy(true);
    onError(null);
    try {
      setAnswer('');
      await fn();
      await loadOverview();
      setNotice(label);
      onStatus(label);
    } catch (err) {
      await loadOverview();
      const msg = extractErrorMessage(err);
      setNotice(msg);
      onError(msg);
    } finally {
      setBusy(false);
    }
  };

  const handleEvaluateCandidate = () =>
    runAction('Evaluated candidate policy against locked held-out benchmark.', async () => {
      await fetchJson<{ report: HarnessEvalReportRow }>('/api/forge/phase52/optimizer/evaluate', {
        method: 'POST',
        body: JSON.stringify({
          candidateSpec: {
            label: candLabel.trim(),
            promptTemplate: candPrompt.trim(),
            skillBundleRef: candSkillRef.trim(),
            routingPolicy: {
              primaryProfile: candLocalFirst ? 'local-specialist-default' : 'local-checklist',
              fallbackProfile: 'human-review',
              escalationConfidenceThreshold: 0.85,
              maxCostPerTaskUsd: 0,
              localOnlyPreferred: true,
            },
            derivedFromDatasetIds: benchmark ? [benchmark] : [],
          },
        }),
      });
    });

  const handleActivate = (evalReportId: string, candidatePolicyDigest: string) =>
    runAction(`Activated verified policy from report ${evalReportId}.`, async () => {
      await fetchJson('/api/forge/phase52/optimizer/activate', {
        method: 'POST',
        body: JSON.stringify({ evalReportId, candidatePolicyDigest }),
      });
    });

  const handleRollback = (targetVersionId?: string) =>
    runAction('Rolled back active policy cleanly to verified baseline.', async () => {
      await fetchJson('/api/forge/phase52/optimizer/rollback', {
        method: 'POST',
        body: JSON.stringify({ targetVersionId: targetVersionId ?? null }),
      });
    });

  const handleCompile = () =>
    runAction('Partitioned reviewed project items.', async () => {
      const ids = sourceIds.split(/[,\s]+/).filter(Boolean);
      const { manifest } = await fetchJson<{ manifest: PartitionDatasetRow }>('/api/forge/phase52/partitions/compile', {
        method: 'POST', body: JSON.stringify({ projectId: projectId.trim(), sourceIds: ids,
          curateGrantId: curateGrantId.trim(), reuseGrantId: reuseGrantId.trim() || undefined }),
      });
      setWithdrawSourceId(manifest.sourceIds[0] ?? '');
    });

  const post = (path: string, body: object, notice: string) => runAction(notice, async () => {
    await fetchJson(`/api/forge/phase52/${path}`, { method: 'POST', body: JSON.stringify(body) });
  });

  const handleWithdrawSource = () =>
    runAction(`Withdrew source ${withdrawSourceId} and quarantined derived datasets/candidates.`, async () => {
      setBenchmark('');
      await fetchJson('/api/forge/phase52/sources/withdraw', {
        method: 'POST',
        body: JSON.stringify({ sourceId: withdrawSourceId.trim(), reason: 'operator_ui_withdrawal' }),
      });
    });

  const handleRunCacheBenchmark = () =>
    runAction('Completed the local prefix-cache benchmark.', async () => {
      await fetchJson('/api/forge/phase52/cache-benchmark', {
        method: 'POST',
        body: JSON.stringify({ corpusFileCount: 12, bytesPerFile: 4096 }),
      });
    });

  const handleQualifyCpu = () =>
    runAction('Measured the local CPU classifier. GPU recipes remain unverified.', async () => {
      await fetchJson('/api/forge/phase52/gpu-recipes/qualify-cpu', {
        method: 'POST',
        body: JSON.stringify({}),
      });
    });

  const handleToggleHistoryConsent = (enabled: boolean) =>
    runAction(
      enabled ? 'Enabled revocable history_inspection consent.' : 'Revoked history_inspection consent and invalidated pending proposals.',
      async () => {
        await fetchJson('/api/forge/phase52/skill-recommendations/consent', {
          method: 'POST',
          body: JSON.stringify({ enabled, reason: enabled ? 'Operator opt-in via Learning Studio' : 'Operator revoked via Learning Studio' }),
        });
      },
    );

  const handleAnalyzeReviewedFailures = () =>
    post('skill-recommendations/analyze', {}, 'Checked reviewed evaluations for repeated failures.');

  const consentEnabled = overview?.skillRecommendations.consent.enabled ?? false;
  const latestAbstention = overview?.latestAbstention ?? null;

  return (
    <section
      className="wb-panel rounded-xl border p-4 sm:p-5 space-y-5 overflow-x-hidden"
      data-testid="phase52-optimizer-panel"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-base font-semibold break-words">
            Harness Optimizer, Locked Partitions &amp; Safe Improvement (Phase 52)
          </h3>
          <p className="wb-muted text-xs break-words">
            Compare local CI and document extractors on held-out jobs. Approval changes only the runner below. No external models, training, export or provider fees.
          </p>
        </div>
        <div className="flex flex-wrap gap-1.5">
          <span className="wb-badge">Weight-Free Policy</span>
          <span className="wb-badge">Locked Test Isolated</span>
          <span className="wb-badge" data-testid="phase52-consent-badge">
            History Scan: {consentEnabled ? 'ON (Opt-In)' : 'OFF'}
          </span>
        </div>
      </div>

      {notice && (
        <div role="status" aria-live="polite" className="wb-panel-alt rounded-lg border px-3 py-2 text-xs break-words" data-testid="phase52-status-notice">
          {notice}
        </div>
      )}

      {/* 1. Weight-Free Harness Optimizer */}
      <div className="wb-panel-alt rounded-lg border p-4 space-y-3 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="font-semibold">1. Weight-Free Harness Optimizer &amp; 1-Click Rollback</div>
          {overview && (
            <span className="wb-badge" data-testid="phase52-active-policy-badge">
              Active: {overview.activePolicy.spec.label} ({overview.activePolicy.versionId})
            </span>
          )}
        </div>
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <label className="space-y-1 block">
            <span className="wb-muted block">Candidate policy label</span>
            <input
              className="wb-input w-full min-h-[44px]"
              value={candLabel}
              onChange={(e) => setCandLabel(e.target.value)}
              aria-label="Candidate policy label"
            />
          </label>
          <label className="space-y-1 block">
            <span className="wb-muted block">Skill bundle reference</span>
            <select className="wb-input w-full min-h-[44px]" value={candSkillRef} onChange={e => setCandSkillRef(e.target.value)}>
              <option>skills/core-verified@v1</option><option>skills/core-verified@v2</option>
            </select>
          </label>
        </div>
        <label className="block min-w-0">Job template
          <select className="wb-input w-full min-h-[44px]" value={candPrompt} onChange={e => setCandPrompt(e.target.value)}>
            <option>{DEFAULT_CANDIDATE_PROMPT}</option>
            <option>{'List unfinished tasks from {{input}}'}</option>
          </select>
        </label>
        <label className="block min-w-0">Benchmark
          <select className="wb-input w-full min-h-[44px]" value={benchmark} onChange={e => setBenchmark(e.target.value)}>
            <option value="">Built-in locked jobs</option>
            {overview?.datasets.filter(d => d.status === 'active' && d.countsByPartition.locked_test > 0).map(d =>
              <option key={d.datasetId} value={d.datasetId}>Built-in + {d.datasetId}</option>)}
          </select>
        </label>
        <div className="flex flex-wrap items-center gap-2">
          <label className="inline-flex items-center gap-2 min-h-[44px] pr-2">
            <input type="checkbox" checked={candLocalFirst} onChange={e => setCandLocalFirst(e.target.checked)} />
            <span>Route CI and checklists locally. Clear for checklists only.</span>
          </label>
          <button
            type="button"
            className="wb-btn wb-btn-accent min-h-[44px]"
            data-testid="phase52-eval-btn"
            disabled={busy || !candLabel.trim() || !candPrompt.trim()}
            onClick={() => void handleEvaluateCandidate()}
          >
            Evaluate on Locked Test
          </button>
          <button
            type="button"
            className="wb-btn min-h-[44px]"
            data-testid="phase52-rollback-btn"
            disabled={busy || !overview || overview.activePolicy.versionId === overview.baselinePolicy.versionId}
            onClick={() => void handleRollback(overview?.baselinePolicy.versionId)}
          >
            1-Click Rollback to Baseline
          </button>
        </div>

        <label className="block">Run the active policy on a Markdown checklist or CI results
          <textarea className="wb-input w-full p-2" value={job} maxLength={16384}
            placeholder={'- [ ] Review changes\n- [x] Build'} onChange={e => { setJob(e.target.value); setAnswer(''); }} />
        </label>
        <button className="wb-btn min-h-[44px]" type="button" disabled={busy || !job.trim()} onClick={() =>
          void runAction('Ran the active local policy.', async () => {
            const { result } = await fetchJson<{ result: { disposition: string; output: string[] } }>('/api/forge/phase52/optimizer/run',
              { method: 'POST', body: JSON.stringify({ input: job }) });
            setAnswer([result.disposition, ...result.output].join('\n'));
          })}>Run local job</button>
        {answer && <pre className="whitespace-pre-wrap break-words">{answer}</pre>}
        {overview && overview.reports.length > 0 && (
          <div className="space-y-2 pt-2">
            {overview.reports.slice(0, 4).map((rep) => (
              <div key={rep.evalReportId} className="rounded-lg border p-3 space-y-1.5 break-words" data-testid={`phase52-report-${rep.decision}`}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold">
                    {rep.evalReportId} · {rep.decision} {rep.quarantined ? '(quarantined)' : ''}
                  </span>
                  <span className="wb-badge">
                    Pass {(rep.candidateMetrics.passRate * 100).toFixed(0)}% vs Base {(rep.baselineMetrics.passRate * 100).toFixed(0)}%
                  </span>
                </div>
                <p className="wb-muted">{rep.rationale}</p>
                <p>Provider cost USD {rep.candidateMetrics.totalCostUsd} vs {rep.baselineMetrics.totalCostUsd} ·
                  Mean time {rep.candidateMetrics.avgLatencyMs} vs {rep.baselineMetrics.avgLatencyMs} ms</p>
                {rep.projectBenchmark && <p>Project jobs passed {rep.projectBenchmark.candidatePassed} vs {rep.projectBenchmark.baselinePassed} of {rep.projectBenchmark.total}</p>}
                {overview.versions.filter(v => v.versionId === rep.candidateVersionId && v.status !== 'quarantined').map(v =>
                  <details key={v.versionId}><summary>Review {v.spec.label} · {v.spec.skillBundleRef}</summary>
                    <pre className="whitespace-pre-wrap break-words">{JSON.stringify(v.spec, null, 2)}</pre>
                    <code className="break-all">{rep.candidatePolicyDigest}</code>
                  </details>)}
                {rep.blockCode && !rep.quarantined && !overview.reviewedFailureIds.includes(rep.evalReportId) && (
                  <button type="button" className="wb-btn min-h-[44px]" disabled={busy} onClick={() =>
                    void post('optimizer/review', { evalReportId: rep.evalReportId }, 'Recorded human review.')}>Mark failure reviewed</button>)}
                {rep.decision === 'candidate_improved' && !rep.quarantined && rep.approvalEpoch === overview.approvalEpoch && (
                  <button
                    type="button"
                    className="wb-btn wb-btn-accent min-h-[44px]"
                    data-testid="phase52-activate-btn"
                    disabled={busy || overview.activePolicy.versionId === rep.candidateVersionId}
                    onClick={() => void handleActivate(rep.evalReportId, rep.candidatePolicyDigest)}
                  >
                    {overview.activePolicy.versionId === rep.candidateVersionId ? 'Currently Active' : 'Activate Verified Candidate'}
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 2. Partitions, Diagnostic Overlap & Withdrawal Quarantine + 3. Calibrated Abstention */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 text-xs">
        <div className="wb-panel-alt rounded-lg border p-4 space-y-3 min-w-0">
          <div className="font-semibold">2. Project datasets and withdrawal</div>
          <p className="wb-muted break-words">
            Separates <code>sft_verified</code>, <code>preferences_clean</code>, <code>preferences_raw</code>, and <code>rollouts</code> from <code>train</code> / <code>validation</code> / <code>locked_test</code>. N-gram overlap is a lexical diagnostic only, never a leakage proof.
          </p>
          <p>Use reviewed Project context and explicit Forge grants. Include all parent IDs. For benchmark jobs use a CI result or checklist as the title and one expected answer per line as the content.</p>
          <label className="block">Project ID<input data-testid="phase52-project" className="wb-input w-full" value={projectId} onChange={e => setProjectId(e.target.value)} /></label>
          <label className="block">Context item IDs, comma separated<input data-testid="phase52-sources" className="wb-input w-full" value={sourceIds} onChange={e => setSourceIds(e.target.value)} /></label>
          <label className="block">Curation grant ID<input data-testid="phase52-curate" className="wb-input w-full" value={curateGrantId} onChange={e => setCurateGrantId(e.target.value)} /></label>
          <label className="block">Provider reuse grant ID, if applicable<input className="wb-input w-full" value={reuseGrantId} onChange={e => setReuseGrantId(e.target.value)} /></label>
          <button type="button" className="wb-btn min-h-[44px]" data-testid="phase52-compile-btn"
            disabled={busy || !projectId.trim() || !curateGrantId.trim() || !sourceIds.trim()}
            onClick={() => void handleCompile()}>Compile reviewed sources</button>
          <div className="flex flex-wrap gap-2 items-center">
            <input
              className="wb-input min-h-[44px] flex-1 min-w-[140px]"
              value={withdrawSourceId}
              onChange={(e) => setWithdrawSourceId(e.target.value)}
              aria-label="Source ID to withdraw"
            />
            <button
              type="button"
              className="wb-btn min-h-[44px]"
              data-testid="phase52-withdraw-btn"
              disabled={busy || !withdrawSourceId.trim()}
              onClick={() => void handleWithdrawSource()}
            >
              Withdraw &amp; Quarantine
            </button>
          </div>
          {overview && overview.datasets.slice(-2).map((ds) => (
            <div key={ds.datasetId} className="rounded border p-2.5 space-y-1 break-words" data-testid={`phase52-ds-${ds.status}`}>
              <div className="font-medium">{ds.datasetId} · {ds.status}</div>
              <div className="wb-muted">
                train={ds.countsByPartition.train}, val={ds.countsByPartition.validation}, locked_test={ds.countsByPartition.locked_test} (withheld) · diagnostic n-gram containment={(ds.diagnosticNgramOverlap.trainVsLockedTest.containmentRate * 100).toFixed(1)}% (diagnostic only)
              </div>
            </div>
          ))}
        </div>

        <div className="wb-panel-alt rounded-lg border p-4 space-y-3 min-w-0">
          <div className="font-semibold">3. Calibrated Abstention &amp; Escalation</div>
          <p className="wb-muted break-words">
            Measures when a local specialist should abstain and escalate to a human instead of guessing unsafely (server-side selective precision, unsafe guess rate, and 10-bin ECE).
          </p>
          {latestAbstention ? (
            <dl className="grid grid-cols-2 gap-2">
              <div className="rounded border p-2">
                <dt className="wb-muted">Selective Precision</dt>
                <dd className="font-semibold">{latestAbstention.selectivePrecision !== null ? `${(latestAbstention.selectivePrecision * 100).toFixed(1)}%` : 'n/a'}</dd>
              </div>
              <div className="rounded border p-2">
                <dt className="wb-muted">Unsafe Guess Rate</dt>
                <dd className="font-semibold">{(latestAbstention.unsafeGuessRate * 100).toFixed(1)}%</dd>
              </div>
              <div className="rounded border p-2">
                <dt className="wb-muted">Calibration ECE</dt>
                <dd className="font-semibold">{latestAbstention.ece.toFixed(4)}</dd>
              </div>
              <div className="rounded border p-2">
                <dt className="wb-muted">Recommended Cutoff</dt>
                <dd className="font-semibold">{latestAbstention.recommendedConfidenceThreshold?.toFixed(2) ?? 'None'} ({latestAbstention.passedCalibrationGate ? 'PASS' : 'HOLD'})</dd>
              </div>
            </dl>
          ) : (
            <p className="wb-muted">Run a locked evaluation above to inspect live calibrated abstention metrics.</p>
          )}
        </div>
      </div>

      {/* 4. Qualified GPU Recipes & Optional Local Cache Offload Benchmark */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 text-xs">
        <div className="wb-panel-alt rounded-lg border p-4 space-y-3 min-w-0">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="font-semibold">4. Qualified GPU Recipes (Per-Tuple, Zero Extrapolation)</div>
            <button
              type="button"
              className="wb-btn min-h-[44px]"
              data-testid="phase52-qualify-cpu-btn"
              disabled={busy}
              onClick={() => void handleQualifyCpu()}
            >
              Measure Host CPU Baseline
            </button>
          </div>
          <p className="wb-muted break-words">
            Physical Radeon 8060S (64 GB unified RAM counted once), CUDA, and MLX recipes stay honestly <code>unverified</code> until measured on real hardware.
          </p>
          <div className="space-y-1.5 max-h-48 overflow-y-auto">
            {(overview?.gpuRecipes ?? []).slice(0, 6).map((r) => (
              <div key={r.recordId} className="rounded border p-2 flex flex-wrap justify-between gap-1 break-words">
                <span className="font-medium">{r.device} · {r.recipe}</span>
                <span className="wb-badge">{r.status} ({r.evidenceClass})</span>
              </div>
            ))}
          </div>
        </div>

        <div className="wb-panel-alt rounded-lg border p-4 space-y-3 min-w-0">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="font-semibold">5. Optional Local KV / Cache Offload Benchmark</div>
            <button
              type="button"
              className="wb-btn min-h-[44px]"
              data-testid="phase52-cache-bench-btn"
              disabled={busy}
              onClick={() => void handleRunCacheBenchmark()}
            >
              Run Cache Benchmark
            </button>
          </div>
          <p className="wb-muted break-words">
            Measures cold and warm symbol lookup, sampled process RSS and application I/O on disposable files. LLM inference is excluded.
          </p>
          {overview?.lastCacheBenchmark ? (
            <div className="space-y-1.5" data-testid="phase52-cache-results">
              {Object.values(overview.lastCacheBenchmark.strategies).map((s) => (
                <div key={s.strategy} className="rounded border p-2 break-words">
                  <div className="font-medium">{s.strategy}</div>
                  <div className="wb-muted">
                    cold={s.coldTtfaMs}ms · warm={s.warmTtfaMs}ms · answer={s.firstAnswer} · RSS={s.peakSystemRamBytes}B · diskW={s.diskWriteBytes}B · diskR={s.diskReadBytes}B · GPU VRAM={s.gpuMemory.status}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <p className="wb-muted">No cache offload benchmark recorded yet in this session.</p>
          )}
        </div>
      </div>

      {/* 6. Opt-In Skill Improvement Recommendations */}
      <div className="wb-panel-alt rounded-lg border p-4 space-y-3 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="font-semibold">6. Opt-In Skill Improvement Recommendations (Repeated Reviewed Failures Only)</div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className="wb-btn min-h-[44px]"
              data-testid="phase52-toggle-consent-btn"
              disabled={busy}
              onClick={() => void handleToggleHistoryConsent(!consentEnabled)}
            >
              {consentEnabled ? 'Revoke History Consent' : 'Grant History Inspection Consent'}
            </button>
            <button
              type="button"
              className="wb-btn wb-btn-accent min-h-[44px]"
              data-testid="phase52-scan-skills-btn"
              disabled={busy}
              onClick={() => void handleAnalyzeReviewedFailures()}
            >
              Scan Repeated Reviewed Failures
            </button>
          </div>
        </div>
        <p className="wb-muted break-words">
          Opt in to inspect evaluations you mark reviewed. Two reviewed failures of the same kind can suggest a change. Your decision is recorded without modifying any file.
        </p>
        {(overview?.skillRecommendations.recommendations ?? []).map((rec) => (
          <div key={rec.recommendationId} className="rounded border p-3 space-y-1.5 break-words" data-testid="phase52-skill-rec">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold">{rec.skillSlug} ({rec.failureCategory}) · {rec.occurrenceCount}x</span>
              <span className="wb-badge">{rec.status} · autoApplied=false</span>
            </div>
            <pre className="text-[11px] overflow-x-auto whitespace-pre-wrap break-words rounded border p-2">{rec.proposedManagedRuleDiff}</pre>
            {rec.status === 'proposed' && ['approved', 'rejected'].map(decision =>
              <button key={decision} type="button" className="wb-btn min-h-[44px]" disabled={busy || !consentEnabled}
                onClick={() => void post(`skill-recommendations/${encodeURIComponent(rec.recommendationId)}/decide`,
                  { decision }, 'Recorded decision. No files changed.')}>{decision === 'approved' ? 'Approve proposal' : 'Reject proposal'}</button>)}
          </div>
        ))}
      </div>
    </section>
  );
}
