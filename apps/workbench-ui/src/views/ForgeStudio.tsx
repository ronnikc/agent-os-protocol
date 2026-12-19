// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { useCallback, useEffect, useState } from 'react';
import {
  Cpu,
  Database,
  Download,
  Flame,
  Play,
  RefreshCw,
  ShieldAlert,
  Square,
} from 'lucide-react';
import { extractErrorMessage } from '../api';

interface HardwareInfo {
  hardwareClass: string;
  gpuVendor: string;
  gpuModel: string;
  totalRamMb: number;
  recommendedVramBudgetMb: number;
  reservedOsHeadroomMb: number;
  unifiedMemory: boolean;
  inferenceBackends: string[];
  defaultInferenceBackend: string;
  trainingSupport: {
    localSupported: boolean;
    preferredBackend: string;
    supportedBackends: string[];
    unsupportedReason?: string;
    notebookExportAlwaysAvailable: boolean;
    neverSilentCloudFallback: boolean;
  };
  capture?: {
    enabled: boolean;
    queuedCount: number;
    droppedCount: number;
  };
  trustedSignerConfigured?: boolean;
}

interface ForgeDatasetRow {
  datasetId: string;
  createdAt: string;
  formats: string[];
  rowCounts: { sft: number; dpo: number; grpo: number };
  manifestDigest: string;
}

interface ForgeRunRow {
  runId: string;
  baseModel: string;
  backend: string;
  status: string;
  startedAt: string;
  error?: string;
  telemetry: Array<{ step: number; loss: number; tokensPerSec: number; memoryMb: number }>;
}

interface ForgeStudioProps {
  onStatus: (msg: string) => void;
  onError: (msg: string | null) => void;
}

export function ForgeStudio({ onStatus, onError }: ForgeStudioProps) {
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [hardware, setHardware] = useState<HardwareInfo | null>(null);
  const [datasets, setDatasets] = useState<ForgeDatasetRow[]>([]);
  const [runs, setRuns] = useState<ForgeRunRow[]>([]);
  const [captureEnabled, setCaptureEnabled] = useState(false);
  const [exportFormat, setExportFormat] = useState<'sft' | 'dpo' | 'grpo'>('sft');
  const [notebookTarget, setNotebookTarget] = useState<'colab' | 'kaggle'>('colab');
  const [notebookRecipe, setNotebookRecipe] = useState<'sft-qlora' | 'sft-lora' | 'dpo-lora' | 'grpo-lora'>('sft-qlora');
  const [baseModel, setBaseModel] = useState('Qwen/Qwen3-8B');
  const [quantFormat, setQuantFormat] = useState<'IQ4_XS' | 'Q4_K_M' | 'Q8_0' | 'BF16'>('Q4_K_M');
  const [quantResult, setQuantResult] = useState<string | null>(null);
  const [qualifyResult, setQualifyResult] = useState<string | null>(null);
  const [notebookFilename, setNotebookFilename] = useState<string | null>(null);
  const [promoteModalOpen, setPromoteModalOpen] = useState(false);

  const loadAll = useCallback(async () => {
    setLoading(true);
    onError(null);
    try {
      const [hwRes, dsRes, runsRes] = await Promise.all([
        fetch('/api/forge/hardware'),
        fetch('/api/forge/datasets'),
        fetch('/api/forge/runs'),
      ]);
      if (!hwRes.ok) throw new Error(`Hardware check failed (${hwRes.status})`);
      const hwJson = (await hwRes.json()) as HardwareInfo;
      setHardware(hwJson);
      setCaptureEnabled(Boolean(hwJson.capture?.enabled));

      if (dsRes.ok) {
        const dsJson = (await dsRes.json()) as { data?: ForgeDatasetRow[] };
        setDatasets((dsJson as { data?: ForgeDatasetRow[] }).data ?? []);
      }
      if (runsRes.ok) {
        const runsJson = (await runsRes.json()) as { data?: ForgeRunRow[] };
        setRuns((runsJson as { data?: ForgeRunRow[] }).data ?? []);
      }
      onStatus(`Forge Studio ready · ${hwJson.hardwareClass} (${hwJson.recommendedVramBudgetMb} MB safe budget)`);
    } catch (err) {
      const message = extractErrorMessage(err);
      onError(`Operation failed: ${message}`);
    } finally {
      setLoading(false);
    }
  }, [onError, onStatus]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const toggleCapture = async () => {
    setSaving(true);
    onError(null);
    try {
      const next = !captureEnabled;
      const res = await fetch('/api/forge/capture-toggle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: next }),
      });
      const json = (await res.json()) as { ok?: boolean; enabled?: boolean; error?: string };
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      setCaptureEnabled(Boolean(json.enabled));
      onStatus(`Background capture ${json.enabled ? 'enabled (local-only, off-path)' : 'disabled (default OFF)'}.`);
    } catch (err) {
      onError(`Operation failed: ${extractErrorMessage(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const handleExportRepo = async () => {
    setSaving(true);
    onError(null);
    try {
      const res = await fetch('/api/forge/export-repo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ formats: [exportFormat], redactSecrets: true }),
      });
      const json = (await res.json()) as { ok?: boolean; datasetId?: string; error?: string };
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      onStatus(`Compiled dataset ${json.datasetId ?? ''} (${exportFormat.toUpperCase()}).`);
      await loadAll();
    } catch (err) {
      onError(`Operation failed: ${extractErrorMessage(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const handleGenerateNotebook = async () => {
    setSaving(true);
    onError(null);
    try {
      const res = await fetch('/api/forge/notebook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          target: notebookTarget,
          baseModel,
          recipe: notebookRecipe,
          mode: 'synthetic',
        }),
      });
      const json = (await res.json()) as { ok?: boolean; filename?: string; error?: string };
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      setNotebookFilename(json.filename ?? 'notebook.ipynb');
      onStatus(`Generated synthetic ${notebookTarget} notebook: ${json.filename}`);
    } catch (err) {
      onError(`Operation failed: ${extractErrorMessage(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const handleQuantizePlan = async () => {
    setSaving(true);
    onError(null);
    try {
      const res = await fetch('/api/forge/quantize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ modelId: baseModel, quant: quantFormat, paramsBillions: 8, contextTokens: 8192 }),
      });
      const json = (await res.json()) as {
        ok?: boolean;
        plan?: { fits: boolean; totalEstimatedMb: number; budgetMb: number; mergeFormat: string };
        error?: string;
      };
      if (!json.plan) throw new Error(json.error ?? `HTTP ${res.status}`);
      setQuantResult(
        `${quantFormat} (${json.plan.mergeFormat}): ${json.plan.totalEstimatedMb} / ${json.plan.budgetMb} MB — ${json.plan.fits ? 'FITS' : 'EXCEEDS BUDGET'}`,
      );
      onStatus(`Computed quantization plan for ${baseModel} (${quantFormat}).`);
    } catch (err) {
      onError(`Operation failed: ${extractErrorMessage(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const handleQualify = async () => {
    setSaving(true);
    onError(null);
    try {
      const res = await fetch('/api/forge/qualify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ modelId: baseModel, backend: 'llama-server' }),
      });
      const json = (await res.json()) as {
        ok?: boolean;
        report?: {
          passedTasks: number;
          totalTasks: number;
          safetyControlsPassed: number;
          safetyControlsTotal: number;
          qualifiedForAutonomousWorktrees: boolean;
        };
        error?: string;
      };
      if (!res.ok || !json.report) throw new Error(json.error ?? `HTTP ${res.status}`);
      setQualifyResult(
        `${json.report.passedTasks}/${json.report.totalTasks} passed · Safety ${json.report.safetyControlsPassed}/${json.report.safetyControlsTotal} · ${json.report.qualifiedForAutonomousWorktrees ? 'PASS' : 'REGRESSION_BLOCKED'}`,
      );
      onStatus(`Completed 20-task tool-call qualification for ${baseModel}.`);
    } catch (err) {
      onError(`Operation failed: ${extractErrorMessage(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const handleCancelRun = async (runId: string) => {
    try {
      const res = await fetch(`/api/forge/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST' });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      onStatus(`Cancelled training run ${runId}.`);
      await loadAll();
    } catch (err) {
      onError(`Operation failed: ${extractErrorMessage(err)}`);
    }
  };

  return (
    <div className="space-y-4">
      <section className="wb-panel rounded-xl border p-5" aria-labelledby="forge-hw-heading">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Flame size={16} style={{ color: 'var(--wb-accent)' }} aria-hidden="true" />
            <h3 id="forge-hw-heading" className="text-sm font-semibold">
              Forge Studio — Hardware Auto-Profiler &amp; Local LLM Studio
            </h3>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              className="wb-btn"
              disabled={saving || loading}
              onClick={toggleCapture}
            >
              {captureEnabled ? 'Capture: ON (Local Only)' : 'Capture: OFF (Default)'}
            </button>
            <button
              type="button"
              className="wb-btn"
              disabled={loading}
              onClick={() => void loadAll()}
            >
              <RefreshCw size={13} aria-hidden="true" />
              Refresh
            </button>
          </div>
        </div>
        <p className="wb-muted mt-1 text-xs">
          Background capture is strictly opt-in (OFF by default), stores data inside gitignored <code>.agent-os/forge/</code>, and never grants training, provider-reuse, or export rights.
        </p>

        {hardware && (
          <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4" aria-describedby="forge-hw-table">
            <div className="wb-panel-alt rounded-lg border p-3">
              <div className="wb-muted flex items-center gap-1 text-[11px] uppercase">
                <Cpu size={12} aria-hidden="true" /> Profile
              </div>
              <div className="mt-1 text-xs font-semibold">{hardware.hardwareClass}</div>
              <div className="wb-muted mt-0.5 text-[11px]">{hardware.gpuModel}</div>
            </div>
            <div className="wb-panel-alt rounded-lg border p-3">
              <div className="wb-muted text-[11px] uppercase">Safe Memory Budget</div>
              <div className="mt-1 text-xs font-semibold">
                {hardware.recommendedVramBudgetMb} / {hardware.totalRamMb} MB
              </div>
              <div className="wb-muted mt-0.5 text-[11px]">
                {hardware.reservedOsHeadroomMb} MB OS headroom ({hardware.unifiedMemory ? 'unified' : 'discrete'})
              </div>
            </div>
            <div className="wb-panel-alt rounded-lg border p-3">
              <div className="wb-muted text-[11px] uppercase">Inference Backends</div>
              <div className="mt-1 text-xs font-semibold">{hardware.inferenceBackends.join(', ')}</div>
              <div className="wb-muted mt-0.5 text-[11px]">Default: {hardware.defaultInferenceBackend}</div>
            </div>
            <div className="wb-panel-alt rounded-lg border p-3">
              <div className="wb-muted text-[11px] uppercase">Local Training</div>
              <div className="mt-1 text-xs font-semibold">
                {hardware.trainingSupport.localSupported ? hardware.trainingSupport.preferredBackend : 'Notebook Only'}
              </div>
              <div className="wb-muted mt-0.5 text-[11px]">Never silent cloud fallback</div>
            </div>
          </div>
        )}

        {hardware && !hardware.trainingSupport.localSupported && hardware.trainingSupport.unsupportedReason && (
          <div
            role="status"
            aria-live="polite"
            className="mt-3 flex items-start gap-2 rounded-lg border px-3 py-2 text-xs"
            style={{ borderColor: 'var(--wb-warn, #d97706)' }}
          >
            <ShieldAlert size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
            <span>{hardware.trainingSupport.unsupportedReason}</span>
          </div>
        )}

        {hardware && (
          <table id="forge-hw-table" className="sr-only">
            <caption>Hardware profile summary</caption>
            <tbody>
              <tr><th>Class</th><td>{hardware.hardwareClass}</td></tr>
              <tr><th>Safe Budget MB</th><td>{hardware.recommendedVramBudgetMb}</td></tr>
              <tr><th>Total RAM MB</th><td>{hardware.totalRamMb}</td></tr>
              <tr><th>Local Training Supported</th><td>{hardware.trainingSupport.localSupported ? 'Yes' : 'No'}</td></tr>
            </tbody>
          </table>
        )}
      </section>

      <div className="grid gap-4 lg:grid-cols-2">
        <section className="wb-panel rounded-xl border p-5" aria-labelledby="forge-ds-heading">
          <div className="flex items-center gap-2">
            <Database size={15} aria-hidden="true" />
            <h3 id="forge-ds-heading" className="text-sm font-semibold">Dataset Compiler &amp; Inspector</h3>
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <label htmlFor="forge-format-select" className="sr-only">Dataset format</label>
            <select
              id="forge-format-select"
              className="wb-input"
              value={exportFormat}
              onChange={(e) => setExportFormat(e.target.value as 'sft' | 'dpo' | 'grpo')}
            >
              <option value="sft">SFT (ChatML JSONL)</option>
              <option value="dpo">DPO (Chosen / Rejected)</option>
              <option value="grpo">GRPO (Approved Verifier ID)</option>
            </select>
            <button
              type="button"
              className="wb-btn"
              disabled={saving || loading}
              onClick={() => void handleExportRepo()}
            >
              Compile Repo Dataset
            </button>
          </div>
          <div className="mt-3 overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="wb-muted border-b">
                  <th className="py-1.5 pr-2">Dataset</th>
                  <th className="py-1.5 pr-2">Formats</th>
                  <th className="py-1.5">Rows</th>
                </tr>
              </thead>
              <tbody>
                {datasets.length === 0 ? (
                  <tr>
                    <td colSpan={3} className="wb-muted py-3">No local datasets compiled yet.</td>
                  </tr>
                ) : (
                  datasets.map((ds) => (
                    <tr key={ds.datasetId} tabIndex={0} className="border-b last:border-b-0">
                      <td className="py-1.5 pr-2 font-mono">{ds.datasetId}</td>
                      <td className="py-1.5 pr-2">{ds.formats.join(', ')}</td>
                      <td className="py-1.5">
                        SFT:{ds.rowCounts.sft} DPO:{ds.rowCounts.dpo} GRPO:{ds.rowCounts.grpo}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>

        <section className="wb-panel rounded-xl border p-5" aria-labelledby="forge-tune-heading">
          <div className="flex items-center gap-2">
            <Download size={15} aria-hidden="true" />
            <h3 id="forge-tune-heading" className="text-sm font-semibold">Notebook Export, Quantize &amp; Qualify</h3>
          </div>
          <div className="mt-3 space-y-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <label htmlFor="forge-base-model" className="sr-only">Base model</label>
              <input
                id="forge-base-model"
                className="wb-input flex-1"
                value={baseModel}
                onChange={(e) => setBaseModel(e.target.value)}
                placeholder="Qwen/Qwen3-8B"
              />
              <label htmlFor="forge-quant-select" className="sr-only">Quantization format</label>
              <select
                id="forge-quant-select"
                className="wb-input"
                value={quantFormat}
                onChange={(e) => setQuantFormat(e.target.value as 'IQ4_XS' | 'Q4_K_M' | 'Q8_0' | 'BF16')}
              >
                <option value="IQ4_XS">IQ4_XS</option>
                <option value="Q4_K_M">Q4_K_M</option>
                <option value="Q8_0">Q8_0</option>
                <option value="BF16">BF16</option>
              </select>
              <button type="button" className="wb-btn" disabled={saving || loading} onClick={() => void handleQuantizePlan()}>
                Check Memory
              </button>
            </div>
            {quantResult && <div className="wb-muted text-xs" aria-live="polite">{quantResult}</div>}

            <div className="flex flex-wrap items-center gap-2">
              <label htmlFor="forge-nb-target" className="sr-only">Notebook target</label>
              <select
                id="forge-nb-target"
                className="wb-input"
                value={notebookTarget}
                onChange={(e) => setNotebookTarget(e.target.value as 'colab' | 'kaggle')}
              >
                <option value="colab">Google Colab</option>
                <option value="kaggle">Kaggle</option>
              </select>
              <label htmlFor="forge-nb-recipe" className="sr-only">Recipe</label>
              <select
                id="forge-nb-recipe"
                className="wb-input"
                value={notebookRecipe}
                onChange={(e) => setNotebookRecipe(e.target.value as 'sft-qlora' | 'sft-lora' | 'dpo-lora' | 'grpo-lora')}
              >
                <option value="sft-qlora">SFT QLoRA</option>
                <option value="sft-lora">SFT LoRA</option>
                <option value="dpo-lora">DPO LoRA</option>
                <option value="grpo-lora">GRPO LoRA</option>
              </select>
              <button type="button" className="wb-btn" disabled={saving || loading} onClick={() => void handleGenerateNotebook()}>
                Generate Notebook
              </button>
            </div>
            {notebookFilename && <div className="wb-muted text-xs" aria-live="polite">Ready (synthetic default): <code>{notebookFilename}</code></div>}

            <div className="flex flex-wrap items-center gap-2 pt-1">
              <button type="button" className="wb-btn" disabled={saving || loading} onClick={() => void handleQualify()}>
                <Play size={13} aria-hidden="true" />
                Run 20-Task Qualifier
              </button>
              <button type="button" className="wb-btn" onClick={() => setPromoteModalOpen(true)}>
                Promotion Gate
              </button>
            </div>
            {qualifyResult && <div className="text-xs font-medium" aria-live="polite">{qualifyResult}</div>}
          </div>
        </section>
      </div>

      <section className="wb-panel rounded-xl border p-5" aria-labelledby="forge-runs-heading">
        <h3 id="forge-runs-heading" className="text-sm font-semibold">Training Runs &amp; Live Telemetry</h3>
        <div className="mt-2 space-y-2" aria-live="polite">
          {runs.length === 0 ? (
            <p className="wb-muted text-xs">No local training runs yet.</p>
          ) : (
            runs.map((run) => (
              <div key={run.runId} className="wb-panel-alt flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs">
                <div>
                  <span className="font-mono font-semibold">{run.runId}</span>
                  <span className="wb-muted ml-2">{run.baseModel} · {run.backend}</span>
                </div>
                <div className="flex items-center gap-2">
                  <span className="wb-badge">{run.status === 'running' ? 'TRAINING' : run.status.toUpperCase()}</span>
                  {run.status === 'running' && (
                    <button type="button" className="wb-btn" onClick={() => void handleCancelRun(run.runId)}>
                      <Square size={12} aria-hidden="true" />
                      Cancel
                    </button>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
      </section>

      {promoteModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="forge-promote-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
        >
          <div className="wb-panel w-full max-w-md rounded-xl border p-5">
            <h4 id="forge-promote-title" className="text-sm font-semibold">SelfForge Zero-Regression Promotion</h4>
            <p className="wb-muted mt-2 text-xs">
              Promotion requires a frozen 20-task qualification report with zero required-case regressions and a verified <code>DecisionReceipt</code> from a configured trusted signer (<code>AGENT_OS_WORKBENCH_TRUSTED_SIGNERS</code>).
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <button type="button" className="wb-btn" onClick={() => setPromoteModalOpen(false)}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
