// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 51 (Sprint 51.0.3 / P22) — Unified Machines & Environments View.
 *
 * Combines Machines (This Machine on-device local_only + Paired Linux Nodes across Direct LAN,
 * Private WireGuard Mesh, and Opt-In Hosted Relay), Environments (digest-pinned runner images,
 * resource ceilings, incremental repo indexing & non-blocking P12 experiment), and Sharing & Access
 * (explicit Project remote offload opt-in, local_only protection, and 1-click revocation) into
 * one strict-CSP responsive workspace view.
 */

import { useCallback, useEffect, useState } from 'react';
import { RefreshCw, Server, ShieldAlert, ShieldCheck } from 'lucide-react';
import { extractErrorMessage, fetchJson } from '../api';

interface PairedNodeView {
  nodeId: string;
  displayName: string;
  platform: 'linux';
  transport: 'direct_lan' | 'wireguard_mesh' | 'hosted_relay';
  endpoint: string;
  keyFingerprintSha256: string;
  pinnedRunnerImages: string[];
  resourceCeilings: {
    maxCpuCores: number;
    maxRamMb: number;
    maxDiskMb: number;
    maxWallTimeMs: number;
    egressPolicy: 'none' | 'loopback_only';
  };
  status: 'paired' | 'offline' | 'revoked';
  nodeEpoch: number;
  lastHeartbeatAt: string | null;
  heartbeatFreshness: 'reported' | 'estimated' | 'stale' | 'unavailable';
  heartbeatProvesConnectivityOnly: true;
  credentialsMounted: false;
  walletAccess: false;
  revokedAt?: string;
  revocationReason?: string;
}

interface OffloadAttemptView {
  attemptId: string;
  workUnitId: string;
  executionTarget: 'paired_node' | 'local_desktop';
  nodeId: string | null;
  status: string;
  outboundBytes: number;
  orphanedWorkspaceCleaned: boolean;
  telemetry?: {
    snapshotTransferMs: number;
    cacheHit: boolean;
    queueDelayMs: number;
    executionMs: number;
    teardownMs: number;
    totalWallMs: number;
    localBaselineWallMs: number | null;
    laptopCpuSavedPct: number | null;
    laptopRamSavedMb: number | null;
    freshness: 'reported' | 'estimated' | 'stale' | 'unavailable';
  };
}

interface MachinesEnvironmentsSnapshot {
  ok: boolean;
  thisMachine: {
    platform: string;
    arch: string;
    cpuCores: number;
    totalRamGb: number;
    executionBoundary: 'on_device_local_only';
    shipsWithModel: false;
    silentCloudFallback: false;
  };
  supportedTransports: Array<{
    id: 'direct_lan' | 'wireguard_mesh' | 'hosted_relay';
    label: string;
    firstClass: boolean;
    requiresCloudRelay: boolean;
  }>;
  pairedNodes: PairedNodeView[];
  projectOffloadPolicies: Array<{
    projectId: string;
    localOnly: boolean;
    remoteOffloadApproved: boolean;
    approvedNodeId: string | null;
    approvedRunnerImage: string | null;
  }>;
  projects: Array<{ projectId: string; name: string; status: string; visibility: string }>;
  recentAttempts: OffloadAttemptView[];
  indexing: {
    noUniversalFlatVramClaim: true;
    lastUpdate: {
      totalFilesIndexed: number;
      unchangedFilesReused: number;
      changedFilesReindexed: number;
      skippedSecretFiles: number;
      diskWriteBytes: number;
      durationMs: number;
    } | null;
  };
  microSandboxExperiment: {
    experimentOnly: true;
    blocking: false;
    isolationParityStatus: string;
    recommendation: string;
    disclosure: string;
  };
}

interface PairingChallengeResponse {
  ok: boolean;
  challenge: {
    challengeId: string;
    nonce: string;
    transport: 'direct_lan' | 'wireguard_mesh' | 'hosted_relay';
    expiresAt: string;
  };
}

export function MachinesAndEnvironmentsView() {
  const [snapshot, setSnapshot] = useState<MachinesEnvironmentsSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [transport, setTransport] = useState<'direct_lan' | 'wireguard_mesh' | 'hosted_relay'>('direct_lan');
  const [displayNameHint, setDisplayNameHint] = useState('Linux Build Node');
  const [activeChallenge, setActiveChallenge] = useState<PairingChallengeResponse['challenge'] | null>(null);

  const loadSnapshot = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchJson<MachinesEnvironmentsSnapshot>('/api/workbench/machines-environments');
      setSnapshot(res);
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadSnapshot();
  }, [loadSnapshot]);

  const handleStartPairing = async () => {
    setLoading(true);
    setError(null);
    setStatusMsg(null);
    try {
      const res = await fetchJson<PairingChallengeResponse>('/api/workbench/machines-environments/pair-challenge', {
        method: 'POST',
        body: JSON.stringify({ transport, displayNameHint, ttlMs: 60_000 }),
      });
      setActiveChallenge(res.challenge);
      setStatusMsg(`60-second Ed25519 challenge ${res.challenge.challengeId} created for ${res.challenge.transport}.`);
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  const handleRevokeNode = async (nodeId: string) => {
    setLoading(true);
    setError(null);
    setStatusMsg(null);
    try {
      const res = await fetchJson<{ ok: boolean; fencedAttemptIds: string[] }>(
        `/api/workbench/machines-environments/nodes/${encodeURIComponent(nodeId)}/revoke`,
        {
          method: 'POST',
          body: JSON.stringify({ reason: 'operator_revoked_from_ui' }),
        },
      );
      setStatusMsg(`Revoked node "${nodeId}". Fenced ${res.fencedAttemptIds.length} active attempt(s) (409 WORK_UNIT_FENCED).`);
      await loadSnapshot();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  const handleRunIndexBench = async () => {
    setLoading(true);
    setError(null);
    setStatusMsg(null);
    try {
      const res = await fetchJson<{ ok: boolean; stats: { totalFilesIndexed: number; unchangedFilesReused: number; durationMs: number } }>(
        '/api/workbench/machines-environments/index-benchmark',
        { method: 'POST', body: JSON.stringify({}) },
      );
      setStatusMsg(
        `Incremental index updated: ${res.stats.totalFilesIndexed} files (${res.stats.unchangedFilesReused} reused) in ${res.stats.durationMs}ms.`,
      );
      await loadSnapshot();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <section
      className="wb-panel rounded-xl border p-5 space-y-4"
      data-testid="machines-environments-view"
      aria-labelledby="p51-machines-env-heading"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 id="p51-machines-env-heading" className="flex items-center gap-2 text-sm font-semibold">
            <Server size={15} style={{ color: 'var(--wb-accent)' }} aria-hidden="true" />
            Machines &amp; Environments (Unified Pairing, Runner Digests &amp; Access)
          </h3>
          <p className="wb-muted text-xs">
            Pair one owner-controlled Linux execution node over Direct LAN, Private WireGuard Mesh, or opt-in Hosted Relay.
            Remote nodes never receive GitHub tokens, wallet keys, or <code>local_only</code> projects.
          </p>
        </div>
        <button
          type="button"
          className="wb-btn text-xs inline-flex items-center gap-1"
          disabled={loading}
          onClick={() => void loadSnapshot()}
        >
          <RefreshCw size={12} aria-hidden="true" />
          Refresh
        </button>
      </div>

      {error && (
        <div role="alert" className="rounded-lg border px-3 py-2 text-xs" style={{ background: 'var(--wb-danger-bg)', color: 'var(--wb-danger)', borderColor: 'var(--wb-danger)' }}>
          {error}
        </div>
      )}
      {statusMsg && (
        <div role="status" aria-live="polite" className="wb-panel-alt rounded-lg border px-3 py-2 text-xs" data-testid="p51-status-msg">
          {statusMsg}
        </div>
      )}

      {/* 1. Machines: On-Device Local Boundary vs Paired Remote Nodes */}
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 text-xs">
        <div className="wb-panel-alt rounded-lg border p-3 space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-1">
            <strong>This Machine (On-Device Local Only)</strong>
            <span className="wb-badge">local_only safe</span>
          </div>
          {snapshot ? (
            <p className="wb-muted break-words">
              {snapshot.thisMachine.platform} / {snapshot.thisMachine.arch} · {snapshot.thisMachine.cpuCores} cores · {snapshot.thisMachine.totalRamGb} GB RAM · Zero bundled LLM
            </p>
          ) : (
            <p className="wb-muted">Loading machine boundary…</p>
          )}
          <p className="wb-muted">
            Projects marked <code>local_only</code> always execute strictly on this machine and fail closed before transferring any bytes to remote nodes.
          </p>
        </div>

        <div className="wb-panel-alt rounded-lg border p-3 space-y-2" data-testid="p51-pairing-card">
          <div className="flex flex-wrap items-center justify-between gap-1">
            <strong>Guided 60-Second Ed25519 Node Pairing</strong>
            <span className="wb-badge">LAN · WireGuard · Hosted Relay</span>
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <label className="space-y-1">
              <span className="wb-muted block">Transport</span>
              <select
                className="wb-input w-full text-xs"
                data-testid="p51-transport-select"
                value={transport}
                onChange={(e) => setTransport(e.target.value as 'direct_lan' | 'wireguard_mesh' | 'hosted_relay')}
              >
                <option value="direct_lan">Direct LAN (First-Class)</option>
                <option value="wireguard_mesh">Private WireGuard Mesh (First-Class)</option>
                <option value="hosted_relay">Opt-In Hosted Relay</option>
              </select>
            </label>
            <label className="space-y-1">
              <span className="wb-muted block">Node Label</span>
              <input
                type="text"
                className="wb-input w-full text-xs"
                value={displayNameHint}
                onChange={(e) => setDisplayNameHint(e.target.value)}
                maxLength={80}
              />
            </label>
          </div>
          <button
            type="button"
            className="wb-btn wb-btn-accent text-xs"
            data-testid="p51-start-pairing-btn"
            disabled={loading}
            onClick={() => void handleStartPairing()}
          >
            Start 60s Ed25519 Pairing Challenge
          </button>
          {activeChallenge && (
            <div className="rounded border border-[var(--wb-border)] p-2 space-y-0.5 break-all" data-testid="p51-active-challenge">
              <div className="font-semibold">Challenge: <code>{activeChallenge.challengeId}</code> ({activeChallenge.transport})</div>
              <div className="wb-muted">Nonce: <code>{activeChallenge.nonce}</code></div>
              <div className="wb-muted">Expires: {activeChallenge.expiresAt}</div>
            </div>
          )}
        </div>
      </div>

      {/* 2. Paired Execution Nodes & Turnaround / Savings Telemetry */}
      <div className="space-y-2 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <strong>Paired Linux Execution Nodes ({snapshot?.pairedNodes.length ?? 0})</strong>
          <span className="wb-muted">Digest-pinned runner images only · Zero mounted credentials · Heartbeats prove connectivity only</span>
        </div>
        {!snapshot || snapshot.pairedNodes.length === 0 ? (
          <p className="wb-muted wb-panel-alt rounded-lg border p-3">
            No remote Linux execution node paired yet. Start a 60-second Ed25519 pairing challenge above for Direct LAN, Private WireGuard Mesh, or opt-in Hosted Relay.
          </p>
        ) : (
          <div className="space-y-2" data-testid="p51-paired-nodes-list">
            {snapshot.pairedNodes.map((node) => (
              <div key={node.nodeId} className="wb-panel-alt rounded-lg border p-3 space-y-1.5" data-testid={`p51-node-${node.nodeId}`}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                    {node.status === 'paired' ? (
                      <ShieldCheck size={14} className="text-emerald-400" aria-hidden="true" />
                    ) : (
                      <ShieldAlert size={14} className="text-amber-400" aria-hidden="true" />
                    )}
                    <strong className="break-words">{node.displayName}</strong>
                    <span className="wb-badge">{node.status}</span>
                    <span className="wb-badge">{node.transport}</span>
                    <span className="wb-badge">heartbeat: {node.heartbeatFreshness}</span>
                    <span className="wb-badge">0 credentials · 0 wallet</span>
                  </div>
                  {node.status !== 'revoked' && (
                    <button
                      type="button"
                      className="wb-btn text-xs"
                      data-testid="p51-revoke-node-btn"
                      disabled={loading}
                      onClick={() => void handleRevokeNode(node.nodeId)}
                    >
                      Revoke Node
                    </button>
                  )}
                </div>
                <div className="wb-muted break-all">
                  Endpoint: <code>{node.endpoint}</code> · Key SHA-256: <code>{node.keyFingerprintSha256.slice(0, 16)}…</code> · Epoch {node.nodeEpoch}
                </div>
                <div className="wb-muted break-all">
                  Pinned runners: {node.pinnedRunnerImages.map((img) => <code key={img} className="mr-1.5">{img}</code>)}
                </div>
                <div className="wb-muted">
                  Ceilings: {node.resourceCeilings.maxCpuCores} CPU · {node.resourceCeilings.maxRamMb} MB RAM · {node.resourceCeilings.maxDiskMb} MB disk · {Math.round(node.resourceCeilings.maxWallTimeMs / 1000)}s max wall · egress={node.resourceCeilings.egressPolicy}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 3. Recent Offload Turnaround & Laptop Resource Savings */}
      {snapshot && snapshot.recentAttempts.length > 0 && (
        <div className="space-y-2 text-xs" data-testid="p51-attempts-list">
          <strong>Recent Offload Runs &amp; Turnaround Telemetry ({snapshot.recentAttempts.length})</strong>
          <div className="space-y-1.5">
            {snapshot.recentAttempts.map((att) => (
              <div key={att.attemptId} className="wb-panel-alt rounded-lg border p-2.5 space-y-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <code>{att.attemptId}</code>
                  <span className="wb-badge">{att.status}</span>
                  <span className="wb-badge">{att.executionTarget}</span>
                  {att.orphanedWorkspaceCleaned && <span className="wb-badge">orphan cleaned</span>}
                </div>
                {att.telemetry && (
                  <p className="wb-muted break-words">
                    Total {att.telemetry.totalWallMs}ms (transfer {att.telemetry.snapshotTransferMs}ms · {att.telemetry.cacheHit ? 'warm cache' : 'cold build'} · queue {att.telemetry.queueDelayMs}ms · exec {att.telemetry.executionMs}ms · teardown {att.telemetry.teardownMs}ms) · Laptop savings:{' '}
                    {att.telemetry.freshness === 'reported'
                      ? `CPU ${att.telemetry.laptopCpuSavedPct ?? 'unavailable'}% · RAM ${att.telemetry.laptopRamSavedMb ?? 'unavailable'} MB`
                      : 'unavailable (no local baseline)'}
                  </p>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 4. Environments: Incremental Repo Indexing (P20) & Non-Blocking P12 Experiment + Sharing & Access */}
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 text-xs">
        <div className="wb-panel-alt rounded-lg border p-3 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <strong>Incremental Repo Index (P20) &amp; P12 Probe</strong>
            <button
              type="button"
              className="wb-btn text-xs"
              data-testid="p51-run-index-btn"
              disabled={loading}
              onClick={() => void handleRunIndexBench()}
            >
              Run Index Sync
            </button>
          </div>
          {snapshot?.indexing.lastUpdate ? (
            <p className="wb-muted" data-testid="p51-index-stats">
              Indexed {snapshot.indexing.lastUpdate.totalFilesIndexed} file(s) · reused {snapshot.indexing.lastUpdate.unchangedFilesReused} · reindexed {snapshot.indexing.lastUpdate.changedFilesReindexed} · secrets skipped {snapshot.indexing.lastUpdate.skippedSecretFiles} · {snapshot.indexing.lastUpdate.durationMs}ms (no universal flat-VRAM claim).
            </p>
          ) : (
            <p className="wb-muted">File-aligned SHA-256 index ready (stored outside checkout; skips secrets &amp; escaping symlinks).</p>
          )}
          <p className="wb-muted">
            <strong>P12 Micro-Sandbox Experiment (Non-Blocking):</strong>{' '}
            {snapshot?.microSandboxExperiment.disclosure ?? 'Zero-import WASM pure-compute probe only; does not replace OS confinement.'}
          </p>
        </div>

        <div className="wb-panel-alt rounded-lg border p-3 space-y-1.5">
          <strong>Sharing &amp; Access Policy Boundaries</strong>
          <p className="wb-muted">
            Approved Project offload policies: <strong>{snapshot?.projectOffloadPolicies.filter((p) => p.remoteOffloadApproved).length ?? 0}</strong> · Tracked Projects: <strong>{snapshot?.projects.length ?? 0}</strong>.
          </p>
          <p className="wb-muted">
            Unreviewed dirty diffs and secret-bearing files fail closed before transfer (<code>UNREVIEWED_OR_SECRET_DIFF_BLOCKED</code>). Revoked or disconnected nodes are fenced (<code>409 WORK_UNIT_FENCED</code>) with orphan cleanup.
          </p>
        </div>
      </div>
    </section>
  );
}
