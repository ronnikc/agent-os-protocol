// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 60 / Sprint 60.0.3 (`V9-18`, `V9-19`) — Strict-CSP Unified Local Inference Compositor
 * & Tiered Routing Telemetry Panel.
 *
 * Honesty, CSP & Accessibility Invariants:
 * - Zero inline `style=` attributes, zero external CDNs, zero fabricated chip/GPU claims.
 * - Uses semantic `<article>` cards (`container-type: inline-size`) and a keyboard-scrollable
 *   responsive `<table>` (`@container` stacked cards below 600px).
 * - Clearly labels supported unmodified engines, actual host-measured tuples (separating
 *   `firstVerifiedTokenMs` from `draftGenerationMs`), unsupported Prefix/KV adapters, and
 *   untested physical devices (`noUniversalChipClaim: true`, `sharedMemoryCountedOnce: true`).
 * - Click-to-inspect live `/api/workbench/phase60/*` actions so offline/unpaired views emit
 *   zero unsolicited network requests.
 */

import { useCallback, useId, useState } from 'react';
import { Activity, Cpu, Play, RefreshCw, ShieldCheck } from 'lucide-react';
import {
  extractErrorMessage,
  fetchWorkbenchPhase60Status,
  runWorkbenchPhase60TieredBenchmark,
  triggerWorkbenchPhase60Discover,
  type WorkbenchPhase60EngineView,
  type WorkbenchPhase60StatusView,
} from '../api';

const BASELINE_SUPPORTED_ENGINES: readonly WorkbenchPhase60EngineView[] = [
  { id: 'ollama', family: 'ollama', baseUrl: 'http://127.0.0.1:11434', authorizationState: 'discovered_untrusted', health: 'unprobed', models: [], prefixKvAdapterStatus: 'exact_prefix_fallback', lastLatencyMs: null, lastError: null },
  { id: 'lmstudio', family: 'lmstudio', baseUrl: 'http://127.0.0.1:1234', authorizationState: 'discovered_untrusted', health: 'unprobed', models: [], prefixKvAdapterStatus: 'exact_prefix_fallback', lastLatencyMs: null, lastError: null },
  { id: 'llamacpp', family: 'llamacpp', baseUrl: 'http://127.0.0.1:8080', authorizationState: 'discovered_untrusted', health: 'unprobed', models: [], prefixKvAdapterStatus: 'exact_prefix_fallback', lastLatencyMs: null, lastError: null },
  { id: 'vllm', family: 'vllm', baseUrl: 'http://127.0.0.1:8000', authorizationState: 'discovered_untrusted', health: 'unprobed', models: [], prefixKvAdapterStatus: 'exact_prefix_fallback', lastLatencyMs: null, lastError: null },
  { id: 'sglang', family: 'sglang', baseUrl: 'http://127.0.0.1:30000', authorizationState: 'discovered_untrusted', health: 'unprobed', models: [], prefixKvAdapterStatus: 'exact_prefix_fallback', lastLatencyMs: null, lastError: null },
  { id: 'mlx', family: 'mlx', baseUrl: 'http://127.0.0.1:8081', authorizationState: 'discovered_untrusted', health: 'unprobed', models: [], prefixKvAdapterStatus: 'unsupported', lastLatencyMs: null, lastError: null },
  { id: 'unsloth', family: 'unsloth', baseUrl: 'http://127.0.0.1:8888', authorizationState: 'discovered_untrusted', health: 'unprobed', models: [], prefixKvAdapterStatus: 'exact_prefix_fallback', lastLatencyMs: null, lastError: null },
];

const BASELINE_UNSUPPORTED_ADAPTERS = [
  {
    adapterId: 'prefix-kv-mlx',
    engineFamily: 'mlx',
    status: 'unsupported' as const,
    reason: 'MLX does not expose a native Prefix/KV-Continuity slot handle; falls back to exact ordered prompt execution.',
  },
];

const BASELINE_UNTESTED_DEVICES = [
  {
    deviceLabel: 'AMD Ryzen AI Max+ 392 / Radeon 8060S (64 GB unified RAM)',
    status: 'untested' as const,
    reason: 'Physical hardware check O1-O8 pending separate Owner hardware qualification.',
  },
  {
    deviceLabel: 'NVIDIA CUDA discrete GPU',
    status: 'untested' as const,
    reason: 'No physical CUDA device measured in CI; no cross-chip extrapolation permitted.',
  },
  {
    deviceLabel: 'Apple Silicon MLX (M-series unified RAM)',
    status: 'untested' as const,
    reason: 'No physical Apple Silicon MLX inference measured in CI; MLX adapter remains unverified on hardware.',
  },
];

export interface LocalCompositorPanelProps {
  disableLiveFetch?: boolean;
}

export function LocalCompositorPanel({ disableLiveFetch = false }: LocalCompositorPanelProps) {
  const enginesCaptionId = useId();
  const tuplesCaptionId = useId();
  const [liveStatus, setLiveStatus] = useState<WorkbenchPhase60StatusView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string>(
    'Loopback-only OpenAI-compatible gateway (agent-os serve-local · 127.0.0.1:11435 · Browse only $0).',
  );

  const loadStatus = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetchWorkbenchPhase60Status();
      setLiveStatus(res);
      setStatusMessage(
        `${res.gatewayConnected ? 'Connected to serve-local' : 'Gateway disconnected. Desktop configuration only'} (${res.supportedEngines.length} allowlisted engines, ${res.measuredTuples.length} measured tuples).`,
      );
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }, []);

  const handleDiscover = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await triggerWorkbenchPhase60Discover();
      setLiveStatus(res);
      const healthy = res.supportedEngines.filter((e) => e.health === 'healthy').length;
      setStatusMessage(
        `Bounded loopback discovery complete: ${healthy} reachable engine(s); discovered engines remain untrusted until explicitly enrolled.`,
      );
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }, []);

  const handleBenchmark = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await runWorkbenchPhase60TieredBenchmark();
      setLiveStatus(res.status);
      setStatusMessage(
        `Simulated model responses on this host (draft rollback=${res.benchmark.draftRollbackVerified}, cross-tenant isolation=${res.benchmark.crossTenantIsolationVerified}, prefix mismatch=${res.benchmark.prefixMismatchVerified}).`,
      );
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }, []);

  const engines = liveStatus?.supportedEngines ?? BASELINE_SUPPORTED_ENGINES;
  const tuples = liveStatus?.measuredTuples ?? [];
  const unsupportedAdapters = liveStatus?.unsupportedAdapters ?? BASELINE_UNSUPPORTED_ADAPTERS;
  const untestedDevices = liveStatus?.untestedDevices ?? BASELINE_UNTESTED_DEVICES;
  const bindHost = liveStatus?.bindHost ?? '127.0.0.1';
  const bindPort = liveStatus?.bindPort ?? 11435;

  return (
    <section
      className="p60-shell wb-panel rounded-xl border"
      data-testid="p60-local-compositor-panel"
      aria-label="Unified Local Inference Compositor and Tiered Routing Control Plane"
    >
      <header className="p60-header">
        <div className="p60-title-group">
          <h3 className="p60-heading">
            <Cpu size={15} className="p60-accent-icon" aria-hidden="true" />
            Unified Local Inference Compositor (<code>agent-os serve-local</code>)
          </h3>
          <p className="wb-muted p60-subtitle">
            One governed loopback gateway (<code>{bindHost}:{bindPort}</code>) across 7 unmodified local engines with private-until-verified tiered rollback and 8-key isolated Prefix/KV continuity.
          </p>
        </div>
        <div className="p60-badge-row">
          <span className="wb-badge">Loopback-only default · 403 LAN blocked</span>
          <span className="wb-badge">local_only → 503 (0 silent cloud failover)</span>
          <span className="wb-badge">noUniversalChipClaim: true · $0</span>
        </div>
      </header>

      <div className="p60-actions">
        <button
          type="button"
          className="wb-btn"
          data-testid="p60-load-status-btn"
          disabled={busy || disableLiveFetch}
          onClick={() => void loadStatus()}
        >
          <RefreshCw size={13} aria-hidden="true" />
          <span>Inspect Live Compositor</span>
        </button>
        <button
          type="button"
          className="wb-btn"
          data-testid="p60-discover-btn"
          disabled={busy || disableLiveFetch}
          onClick={() => void handleDiscover()}
        >
          <Activity size={13} aria-hidden="true" />
          <span>Discover Loopback Engines</span>
        </button>
        <button
          type="button"
          className="wb-btn wb-btn-accent"
          data-testid="p60-benchmark-btn"
          disabled={busy || disableLiveFetch}
          onClick={() => void handleBenchmark()}
        >
          <Play size={13} aria-hidden="true" />
          <span>Run simulated rollback check</span>
        </button>
      </div>

      <p className="p60-status-banner" role="status" aria-live="polite" data-testid="p60-status-banner">
        {statusMessage}
      </p>

      {error && (
        <div role="alert" className="p60-error-banner" data-testid="p60-error-banner">
          {error}
        </div>
      )}

      {/* 1. Supported Local Engines Table (Responsive @container stacked cards) */}
      <div
        tabIndex={0}
        role="region"
        aria-labelledby={enginesCaptionId}
        className="p60-table-wrapper"
        data-testid="p60-engines-table-region"
      >
        <table className="p60-table p60-table--engines">
          <caption id={enginesCaptionId}>
            Supported Unmodified Local Engines (Discovery alone never authorizes an engine)
          </caption>
          <thead>
            <tr>
              <th scope="col">Engine</th>
              <th scope="col">Endpoint</th>
              <th scope="col">Authorization</th>
              <th scope="col">Health</th>
              <th scope="col">Prefix/KV Adapter</th>
              <th scope="col">Latency</th>
            </tr>
          </thead>
          <tbody>
            {engines.map((eng) => (
              <tr key={eng.id} data-testid={`p60-engine-row-${eng.id}`}>
                <th scope="row">
                  <span className="p60-mono">{eng.id}</span> ({eng.family})
                </th>
                <td className="p60-mono">{eng.baseUrl}</td>
                <td>{eng.authorizationState}</td>
                <td>{eng.health}</td>
                <td>{eng.prefixKvAdapterStatus}</td>
                <td className="p60-mono">
                  {eng.lastTurn && <>
                    <div>Last non-streaming turn · {eng.lastTurn.route}</div>
                    <div>Verified {eng.lastTurn.firstVerifiedTokenMs} ms · Draft {eng.lastTurn.draftGenerationMs?.toFixed(1) ?? 'n/a'} ms</div>
                    <div>{eng.lastTurn.tokensPerSec?.toFixed(1) ?? 'Unavailable'} tok/s · Gateway RSS {(eng.lastTurn.sampledRssBytes / 1048576).toFixed(1)} MiB</div>
                  </>}
                  {eng.lastLatencyMs !== null ? `${eng.lastLatencyMs} ms` : 'unavailable'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* 2. Actual Host-Measured Tuples (First Verified Token Time separate from Draft Generation) */}
      <div
        tabIndex={0}
        role="region"
        aria-labelledby={tuplesCaptionId}
        className="p60-table-wrapper"
        data-testid="p60-tuples-table-region"
      >
        <table className="p60-table p60-table--tuples">
          <caption id={tuplesCaptionId}>
            Simulation timings on this host · Fixture tokens only (firstVerifiedTokenMs recorded separately from draftGenerationMs)
          </caption>
          <thead>
            <tr>
              <th scope="col">Tuple / Host</th>
              <th scope="col">Engine &amp; Model</th>
              <th scope="col">Draft Gen</th>
              <th scope="col">First Verified Token</th>
              <th scope="col">Throughput</th>
              <th scope="col">RSS / GPU VRAM</th>
              <th scope="col">Rollbacks</th>
            </tr>
          </thead>
          <tbody>
            {tuples.length > 0 ? (
              tuples.map((t) => (
                <tr key={t.tupleId} data-testid={`p60-tuple-row-${t.tupleId}`}>
                  <th scope="row">
                    <span className="p60-mono">{t.tupleId}</span> · {t.platform}/{t.arch} ({t.evidenceClass})
                  </th>
                  <td className="p60-mono">
                    {t.engineId} · {t.model}
                  </td>
                  <td className="p60-mono">
                    {t.draftGenerationMs !== null ? `${t.draftGenerationMs} ms` : 'n/a (direct)'}
                  </td>
                  <td className="p60-mono">{t.firstVerifiedTokenMs} ms</td>
                  <td className="p60-mono">{t.tokensPerSec} tok/s</td>
                  <td className="p60-mono">
                    {(t.peakRssBytes / (1024 * 1024)).toFixed(1)} MiB RSS · VRAM:{' '}
                    {t.gpuMemoryStatus === 'measured' && t.peakVramMb !== null
                      ? `${t.peakVramMb} MB`
                      : 'unavailable'}
                  </td>
                  <td className="p60-mono">{t.rollbackCount}</td>
                </tr>
              ))
            ) : (
              <tr>
                <th scope="row">No host tuple recorded yet</th>
                <td colSpan={6}>
                  Click <strong>Run simulated rollback check</strong> to measure draft generation, first verified token latency, rollback safety, and cross-tenant KV isolation on this host.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* 3. Explicit Honest Disclosures: Unsupported Adapters & Untested Physical Devices */}
      <div className="p60-disclosure-grid">
        <article className="p60-card" data-testid="p60-unsupported-adapters-card">
          <h4 className="p60-card-title">
            <ShieldCheck size={14} aria-hidden="true" />
            Unsupported Prefix/KV Adapters (Explicit Fallback)
          </h4>
          <ul className="p60-list">
            {unsupportedAdapters.map((a) => (
              <li key={a.adapterId}>
                <strong>{a.adapterId}</strong> ({a.engineFamily} · <code>{a.status}</code>): {a.reason}
              </li>
            ))}
          </ul>
        </article>

        <article className="p60-card" data-testid="p60-untested-devices-card">
          <h4 className="p60-card-title">
            <ShieldCheck size={14} aria-hidden="true" />
            Untested Physical Hardware Devices (Zero Extrapolation)
          </h4>
          <ul className="p60-list">
            {untestedDevices.map((d) => (
              <li key={d.deviceLabel}>
                <strong>{d.deviceLabel}</strong> (<code>{d.status}</code>): {d.reason}
              </li>
            ))}
          </ul>
        </article>
      </div>
    </section>
  );
}
