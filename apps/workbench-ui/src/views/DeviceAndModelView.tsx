// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 40 Sprint 40.0.3 — Device & Model Selection View (`D03`).
 * Separates detected hardware from verified runtime capability, counts unified/shared memory once,
 * ships zero LLMs, and enforces explicit egress review with zero silent cloud fallback.
 */

import { useCallback, useEffect, useState } from 'react';
import { Cpu, RefreshCw, ShieldCheck } from 'lucide-react';
import { extractErrorMessage, fetchJson } from '../api';
import { LocalCompositorPanel } from './LocalCompositorPanel';

interface HardwareProbeResponse {
  ok: boolean;
  detectedHardware: {
    platform: string;
    arch: string;
    cpuModel: string;
    cpuCores: number;
    totalRamGb: number;
    unifiedMemory: boolean;
    sharedMemoryCountedOnce: true;
    usableMemoryGb: number;
    gpuHint: string;
  };
  shipsWithModel: false;
  silentCloudFallback: false;
  selection: {
    mode: 'sample' | 'local' | 'provider';
    modelId: string;
    backend: string;
    dataLeavesDevice: boolean;
    egressDestination: string | null;
  };
}

interface VerifiedCapabilityResponse {
  ok: boolean;
  backend: string;
  driver: string;
  model: string;
  quantization: string;
  usableMemoryGb: number;
  inferenceVerified: boolean;
  trainingVerified: boolean;
  silentCloudFallback: false;
  fallbackReason: string | null;
}

export function DeviceAndModelView({ onModelModeChanged }: { onModelModeChanged?: (mode: 'sample' | 'local' | 'provider') => void }) {
  const [probe, setProbe] = useState<HardwareProbeResponse | null>(null);
  const [verified, setVerified] = useState<VerifiedCapabilityResponse | null>(null);
  const [mode, setMode] = useState<'sample' | 'local' | 'provider'>('sample');
  const [backend, setBackend] = useState('ollama');
  const [modelId, setModelId] = useState('qwen2.5:7b');
  const [egressDestination, setEgressDestination] = useState('https://api.openai.com');
  const [egressReviewed, setEgressReviewed] = useState(false);
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadProbe = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchJson<HardwareProbeResponse>('/api/models/hardware-probe');
      setProbe(res);
      setMode(res.selection.mode);
      if (res.selection.mode !== 'sample') {
        setModelId(res.selection.modelId);
        setBackend(res.selection.backend);
        if (res.selection.egressDestination) setEgressDestination(res.selection.egressDestination);
      }
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadProbe();
  }, [loadProbe]);

  useEffect(() => {
    setEgressReviewed(false);
    setVerified(null);
    setMessage(null);
  }, [mode, backend, modelId, egressDestination]);

  const handleVerifyBackend = async () => {
    setLoading(true);
    setError(null);
    setMessage(null);
    try {
      const res = await fetchJson<VerifiedCapabilityResponse>('/api/models/verify-capability', {
        method: 'POST',
        body: JSON.stringify({ backend: mode === 'sample' ? 'offline-sample' : backend, model: modelId }),
      });
      setVerified(res);
      setMessage(res.fallbackReason ?? `Verified ${res.backend} (${res.model}) with zero silent cloud fallback.`);
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  const handleSelectModel = async () => {
    setLoading(true);
    setError(null);
    setMessage(null);
    try {
      const res = await fetchJson<{ ok: boolean; selection: { mode: 'sample' | 'local' | 'provider'; modelId: string } }>('/api/models/select', {
        method: 'POST',
        body: JSON.stringify({
          mode,
          backend: mode === 'sample' ? 'offline-sample' : backend,
          modelId: mode === 'sample' ? 'offline-guided-sample' : modelId,
          egressDestination: mode === 'provider' ? egressDestination : null,
          egressReviewed: mode === 'provider' ? egressReviewed : false,
        }),
      });
      setMessage(`Model mode saved: ${res.selection.mode} (${res.selection.modelId}). Zero silent cloud fallback.`);
      onModelModeChanged?.(res.selection.mode);
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <section className="wb-panel rounded-xl border p-5 space-y-4" data-testid="device-model-view">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="flex items-center gap-2 text-sm font-semibold">
            <Cpu size={15} style={{ color: 'var(--wb-accent)' }} aria-hidden="true" />
            Device &amp; Model Selection
          </h3>
          <p className="wb-muted text-xs">
            Agent OS ships without a model. Hardware detection stays strictly separate from verified runtime capabilities.
          </p>
        </div>
        <span className="wb-badge">Shared memory counted once · Zero silent cloud fallback</span>
      </div>

      {error && (
        <div role="alert" className="rounded-lg border px-3 py-2 text-xs" style={{ background: 'var(--wb-danger-bg)', color: 'var(--wb-danger)', borderColor: 'var(--wb-danger)' }}>
          {error}
        </div>
      )}
      {message && (
        <div role="status" aria-live="polite" className="wb-panel-alt rounded-lg border px-3 py-2 text-xs">
          {message}
        </div>
      )}

      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 text-xs">
        <div className="wb-panel-alt rounded-lg border p-3.5">
          <div className="wb-muted text-[11px] font-semibold uppercase">1. Detected Hardware (Not Verification)</div>
          {probe ? (
            <dl className="mt-2 space-y-1">
              <div className="flex justify-between gap-2"><dt className="wb-muted">CPU</dt><dd className="truncate font-mono">{probe.detectedHardware.cpuModel}</dd></div>
              <div className="flex justify-between gap-2"><dt className="wb-muted">Total memory</dt><dd className="font-mono">{probe.detectedHardware.totalRamGb} GB {probe.detectedHardware.unifiedMemory ? '(Unified · counted once)' : ''}</dd></div>
              <div className="flex justify-between gap-2"><dt className="wb-muted">Usable local budget</dt><dd className="font-mono">{probe.detectedHardware.usableMemoryGb} GB</dd></div>
              <div className="flex justify-between gap-2"><dt className="wb-muted">Shipped LLM</dt><dd className="font-mono">None (BYO model)</dd></div>
            </dl>
          ) : (
            <p className="wb-muted mt-2">Probing local host…</p>
          )}
        </div>

        <div className="wb-panel-alt rounded-lg border p-3.5">
          <div className="wb-muted text-[11px] font-semibold uppercase">2. Verified Runtime Capability</div>
          {verified ? (
            <dl className="mt-2 space-y-1">
              <div className="flex justify-between gap-2"><dt className="wb-muted">Backend / Driver</dt><dd className="font-mono">{verified.backend} · {verified.driver}</dd></div>
              <div className="flex justify-between gap-2"><dt className="wb-muted">Inference verified</dt><dd className="font-mono">{verified.inferenceVerified ? 'Yes' : 'No'}</dd></div>
              <div className="flex justify-between gap-2"><dt className="wb-muted">Training verified</dt><dd className="font-mono">{verified.trainingVerified ? 'Yes' : 'Not verified'}</dd></div>
              <div className="flex justify-between gap-2"><dt className="wb-muted">Cloud fallback</dt><dd className="font-mono" style={{ color: 'var(--wb-success)' }}>Disabled (Never silent)</dd></div>
            </dl>
          ) : (
            <p className="wb-muted mt-2">Test an installed Ollama model with a short local prompt. Use Forge for managed servers. Provider settings never enable automatic fallback.</p>
          )}
          <button type="button" className="wb-btn mt-3 min-h-[40px]" disabled={loading || mode === 'provider'} onClick={() => void handleVerifyBackend()}>
            <RefreshCw size={12} className={loading ? 'animate-spin' : ''} aria-hidden="true" />
            {loading ? 'Verifying…' : 'Verify backend'}
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3 text-xs">
        <label className="flex flex-col gap-1">
          <span className="wb-muted font-medium">Model source</span>
          <select className="wb-input min-h-[44px]" value={mode} disabled={loading} onChange={(e) => setMode(e.target.value as 'sample' | 'local' | 'provider')}>
            <option value="sample">Guided sample (Ready offline · $0)</option>
            <option value="local">Local model (Installed in Ollama)</option>
            <option value="provider">Provider preference (Review destination first)</option>
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className="wb-muted font-medium">Runtime / Provider</span>
          <input className="wb-input min-h-[44px]" value={backend} onChange={(e) => setBackend(e.target.value)} disabled={loading || mode === 'sample'} />
        </label>
        <label className="flex flex-col gap-1">
          <span className="wb-muted font-medium">Model identifier</span>
          <input className="wb-input min-h-[44px]" value={modelId} onChange={(e) => setModelId(e.target.value)} disabled={loading || mode === 'sample'} />
        </label>
      </div>

      {mode === 'provider' && (
        <div className="wb-panel-alt space-y-2 rounded-lg border p-3 text-xs">
          <label className="flex flex-col gap-1">
            <span className="wb-muted font-medium">Provider destination (saved preference only)</span>
            <input className="wb-input min-h-[40px]" value={egressDestination} disabled={loading} onChange={(e) => setEgressDestination(e.target.value)} />
          </label>
          <label className="flex min-h-[40px] cursor-pointer items-center gap-2">
            <input type="checkbox" checked={egressReviewed} disabled={loading} onChange={(e) => setEgressReviewed(e.target.checked)} />
            <span>I reviewed this destination for future provider use. Local jobs and private trials stay on this device.</span>
          </label>
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        <button type="button" className="wb-btn wb-btn-accent min-h-[44px] px-4" disabled={loading || (mode === 'provider' && !egressReviewed) || (mode === 'local' && !verified?.inferenceVerified)} onClick={() => void handleSelectModel()}>
          <ShieldCheck size={14} aria-hidden="true" />
          {loading ? 'Saving…' : 'Save model selection'}
        </button>
      </div>

      <LocalCompositorPanel />
    </section>
  );
}
