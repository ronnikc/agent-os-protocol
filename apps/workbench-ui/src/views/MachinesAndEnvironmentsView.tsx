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
import { ElasticSlotDensityPanel } from './ElasticSlotDensityPanel';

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
  lines: string[];
  outputDigest?: string;
  passed?: boolean;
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
  operatorPublicKeyPem: string;
  operations: Array<{ projectId: string; operationId: string; workUnitId: string; revision: number; repoSha: string }>;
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

  const [proof, setProof] = useState('');
  const [nodeId, setNodeId] = useState('');
  const [operationId, setOperationId] = useState('');
  const [runnerImage, setRunnerImage] = useState('');
  const [entry, setEntry] = useState('');
  const [paths, setPaths] = useState('');
  const [busy, setBusy] = useState(false);
  const [review, setReview] = useState<{ approval: string; reviewedDiffDigest: string; input: unknown } | null>(null);
  const operation = snapshot?.operations.find(o => o.operationId === operationId);
  const node = snapshot?.pairedNodes.find(n => n.nodeId === nodeId && n.status !== 'revoked');
  const policy = snapshot?.projectOffloadPolicies.find(p => p.projectId === operation?.projectId && p.remoteOffloadApproved);
  const approved = !!node && policy?.approvedNodeId === node.nodeId && policy?.approvedRunnerImage === runnerImage;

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

  useEffect(() => { setReview(null); }, [nodeId, operationId, entry, paths, runnerImage]);
  useEffect(() => {
    if (!busy && !snapshot?.recentAttempts.some(a => a.status === 'dispatched' && a.executionTarget === 'paired_node')) return;
    const timer = window.setInterval(() => { void loadSnapshot(); }, 1500);
    return () => window.clearInterval(timer);
  }, [busy, loadSnapshot, snapshot]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.hidden || busy) return;
      void (async () => {
        const data = await fetchJson<MachinesEnvironmentsSnapshot>('/api/workbench/machines-environments');
        const ids = new Set(data.projectOffloadPolicies.filter(p => p.remoteOffloadApproved).map(p => p.approvedNodeId));
        for (const nodeId of ids) {
          await fetchJson('/api/workbench/machines-environments/heartbeat', {
            method: 'POST', body: JSON.stringify({ nodeId }),
          }).catch(() => {});
        }
        if (ids.size) await loadSnapshot();
      })().catch(() => {});
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [busy, loadSnapshot]);

  async function perform(action: string, specific?: Record<string, unknown>) {
    setError(null);
    setStatusMsg(null);
    if (action === 'run' || action === 'baseline') setBusy(true);
    try {
      const body = specific ?? { projectId: operation?.projectId, operationId, nodeId, runnerImage, entry,
        paths: paths.split(/\r?\n/).map(p => p.trim()).filter(Boolean), approval: review?.approval,
        reviewedDiffDigest: review?.reviewedDiffDigest };
      const result = await fetchJson<{ approval: string; reviewedDiffDigest: string; input: unknown;
        baseline?: { localBaselineWallMs: number }; attempt?: OffloadAttemptView }>(
        '/api/workbench/machines-environments/' + action, { method: 'POST', body: JSON.stringify(body) });
      if (action === 'review') setReview(result);
      else if (action === 'baseline') setStatusMsg('Local run measured ' + result.baseline?.localBaselineWallMs + ' ms.');
      else {
        if (action === 'pair-complete') { setActiveChallenge(null); setProof(''); }
        setReview(null);
        setStatusMsg(result.attempt ? 'Assignment ' + result.attempt.status : 'Machine settings updated.');
      }
    } catch (err) {
      setReview(null);
      await loadSnapshot();
      setError(extractErrorMessage(err));
      return;
    } finally { if (action === 'run' || action === 'baseline') setBusy(false); }
    await loadSnapshot();
  }

  async function finishPairing() {
    try {
      const data = JSON.parse(proof);
      if (!activeChallenge || data.challengeId !== activeChallenge.challengeId || Date.parse(activeChallenge.expiresAt) <= Date.now()) {
        throw new Error('Start a fresh challenge and sign it on the worker.');
      }
      const der = atob(String(data.publicKeyPem).replace(/-----(BEGIN|END) PUBLIC KEY-----|\s/g, ''));
      const digest = await crypto.subtle.digest('SHA-256', Uint8Array.from(der, c => c.charCodeAt(0)));
      const fp = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
      const details = [data.nodeId, data.endpoint, fp, ...data.pinnedRunnerImages, JSON.stringify(data.resourceCeilings)];
      if (window.confirm(['Compare the fingerprint and limits with your worker before approving.', ...details].join('\n'))) {
        await perform('pair-complete', data);
      }
    } catch { setError('Check the signed pairing response and challenge expiry.'); }
  }

  const handleStartPairing = async () => {
    setLoading(true);
    setError(null);
    setStatusMsg(null);
    try {
      const res = await fetchJson<PairingChallengeResponse>('/api/workbench/machines-environments/pair-challenge', {
        method: 'POST',
        body: JSON.stringify({ transport, displayNameHint, ttlMs: 60_000 }),
      });
      setProof('');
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
          <details>
            <summary>Operator public key for worker setup</summary>
            <pre className="whitespace-pre-wrap break-all">{snapshot?.operatorPublicKeyPem}</pre>
          </details>
          {activeChallenge && (
            <div className="rounded border border-[var(--wb-border)] p-2 space-y-0.5 break-all" data-testid="p51-active-challenge">
              <div className="font-semibold">Challenge: <code>{activeChallenge.challengeId}</code> ({activeChallenge.transport})</div>
              <div className="wb-muted">Nonce: <code>{activeChallenge.nonce}</code></div>
              <div className="wb-muted">Expires: {activeChallenge.expiresAt}</div>
              <textarea readOnly className="wb-input w-full" aria-label="Challenge JSON" value={JSON.stringify(activeChallenge)} />
              <textarea className="wb-input w-full" aria-label="Signed worker response" placeholder="Paste the signed worker response"
                value={proof} onChange={e => setProof(e.target.value)} />
              <button type="button" className="wb-btn" disabled={!proof} onClick={() => void finishPairing()}>Review and pair</button>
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
                  {node.status !== 'revoked' && <button className="wb-btn" type="button"
                    onClick={() => void perform('heartbeat', { nodeId: node.nodeId })}>Check connection</button>}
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
                  Endpoint: <code>{node.endpoint}</code> · Key SHA-256: <code>{node.keyFingerprintSha256}</code> · Epoch {node.nodeEpoch}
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

      {snapshot && <CoordinatorQueuePanel machines={snapshot} />}

      <section className="wb-panel-alt rounded-lg border p-3 space-y-2 text-xs" data-testid="p51-dispatch">
        <strong>Project access and reviewed execution</strong>
        <p>Only active, owner-controlled assignments eligible for remote verification appear here. Source stays on this device until you approve a run.</p>
        {!snapshot?.operations.length ? <p>No eligible assignments.</p> : <>
          <select aria-label="Assignment" className="wb-input w-full" value={operationId} onChange={e => setOperationId(e.target.value)}>
            <option value="">Choose assignment</option>
            {snapshot.operations.map(o => <option key={o.operationId} value={o.operationId}>
              {snapshot.projects.find(p => p.projectId === o.projectId)?.name ?? o.projectId} · {o.workUnitId} · revision {o.revision}
            </option>)}
          </select>
          <select aria-label="Paired node" className="wb-input w-full" value={nodeId}
            onChange={e => { setNodeId(e.target.value); setRunnerImage(''); }}>
            <option value="">Choose execution node</option>
            {snapshot.pairedNodes.filter(n => n.status !== 'revoked').map(n => <option key={n.nodeId} value={n.nodeId}>{n.displayName} · {n.nodeId}</option>)}
          </select>
          <select aria-label="Pinned image" className="wb-input w-full" value={runnerImage} onChange={e => setRunnerImage(e.target.value)}>
            <option value="">Choose pinned image</option>
            {node?.pinnedRunnerImages.map(image => <option key={image}>{image}</option>)}
          </select>
          <p className="break-all">{runnerImage}</p>
          {!approved && <button className="wb-btn" type="button" disabled={!runnerImage || !operation || busy}
            onClick={() => void perform('offload-policy')}>Approve this project, node and image</button>}
          {approved && <>
            <input aria-label="Node verifier" className="wb-input w-full" value={entry} placeholder="tests/check.mjs" onChange={e => setEntry(e.target.value.trim())} />
            <textarea className="wb-input w-full" aria-label="Reviewed paths" placeholder="Tracked files, one relative path per line, including the verifier"
              value={paths} onChange={e => setPaths(e.target.value)} />
            <button className="wb-btn" type="button" disabled={busy || !entry || !paths} onClick={() => void perform('review')}>Preview exact files and edits</button>
            {review && <>
              <p className="break-all">Review SHA-256 {review.reviewedDiffDigest}</p>
              <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all">{JSON.stringify(review.input, null, 2)}</pre>
              <button className="wb-btn" type="button" disabled={busy} onClick={() => void perform('baseline')}>Measure locally in Linux Docker</button>
              <button className="wb-btn wb-btn-accent" type="button" disabled={busy} onClick={() => void perform('run')}>Approve and send reviewed files</button>
            </>}
          </>}
        </>}
        {snapshot?.projectOffloadPolicies.filter(p => p.remoteOffloadApproved).map(p => <div key={p.projectId} className="break-all">
          {p.projectId} · {p.approvedNodeId} · {p.approvedRunnerImage}{' '}
          <button className="wb-btn" type="button" onClick={() => void perform('offload-policy', { projectId: p.projectId, disable: true })}>Disable access</button>
        </div>)}
      </section>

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
                  {att.orphanedWorkspaceCleaned && <span className="wb-badge">workspace cleaned</span>}
                </div>
                {att.lines.length > 0 && <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all">{att.lines.join('\n')}</pre>}
                {att.executionTarget === 'paired_node' && att.status === 'dispatched' &&
                  <button className="wb-btn" type="button" onClick={() => void perform('stop', { attemptId: att.attemptId })}>Stop and fence</button>}
                {att.outputDigest && <p className="break-all">Verified {att.passed ? 'PASS' : 'FAIL'} · Output {att.outputDigest}</p>}
                {att.executionTarget === 'paired_node' && ['failed', 'fenced'].includes(att.status) &&
                  <button type="button" className="wb-btn" onClick={() => void perform('recover', { attemptId: att.attemptId })}>Return to Desktop with a fresh lease</button>}
                {att.outputDigest && snapshot.pairedNodes.some(n => n.nodeId === att.nodeId && n.status === 'paired'
                  && n.transport === 'hosted_relay') && <button type="button" className="wb-btn" onClick={() => {
                    const proposalId = window.prompt('Approved Workstation Bridge proposal ID. Send verdict, digests, timing and machine IDs only.');
                    if (proposalId?.trim()) void perform('share', { attemptId: att.attemptId, proposalId: proposalId.trim() });
                  }}>Share verified summary with Hosted</button>}
                {att.telemetry && (
                  <p className="wb-muted break-words">
                    Total {att.telemetry.totalWallMs}ms (transfer and reply {att.telemetry.snapshotTransferMs}ms · {att.telemetry.cacheHit ? 'warm cache' : 'cold build'} · queue {att.telemetry.queueDelayMs}ms · exec {att.telemetry.executionMs}ms · teardown {att.telemetry.teardownMs}ms) · Local baseline {att.telemetry.localBaselineWallMs == null ? 'unavailable' : att.telemetry.localBaselineWallMs + 'ms'} · Estimated process savings{' '}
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
      <ElasticSlotDensityPanel />
    </section>
  );
}


interface CoordinatorState {
  assignments: Array<{ projectId: string; operationId: string; revision: number; workUnitId: string; canOffload: boolean }>;
  queue: {
    nodes: Array<{ nodeId: string; displayName: string; activeUnits: number; maxConcurrentUnits: number; status: string }>;
    items: Array<{ unitId: string; projectId: string; coordinatorThreadId: string; assignmentEpoch: number;
      status: string; title: string; priority: number; activeAttempt: { nodeId: string } | null }>;
  };
}

function CoordinatorQueuePanel({ machines }: { machines: MachinesEnvironmentsSnapshot }) {
  const [state, setState] = useState<CoordinatorState | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState('');
  const [target, setTarget] = useState('local_desktop');
  const [fallback, setFallback] = useState(false);
  const [priority, setPriority] = useState(50);
  const [slots, setSlots] = useState(1);
  const [kind, setKind] = useState('code_work');
  const assignment = state?.assignments.find(a => a.operationId + ':' + a.revision === selected);
  const policy = machines.projectOffloadPolicies.find(p => p.projectId === assignment?.projectId
    && p.remoteOffloadApproved && !p.localOnly && assignment?.canOffload);
  const choices = [{ nodeId: 'local_desktop', displayName: 'This desktop', transport: 'local_desktop' },
    ...machines.pairedNodes.filter(n => n.status === 'paired' && n.heartbeatFreshness === 'reported')];
  const eligible = state?.queue.nodes.filter(n => n.status === 'paired'
    && (n.nodeId === 'local_desktop' || n.nodeId === policy?.approvedNodeId)) ?? [];
  const remote = target !== 'local_desktop';
  const canFallback = remote && eligible.some(n => n.nodeId === 'local_desktop');

  async function update(action = '', body?: object) {
    const url = '/api/workbench/phase54/queue';
    setBusy(true);
    setError('');
    try {
      if (action) await fetchJson(url + '/' + action, { method: 'POST', body: JSON.stringify(body) });
      setState(await fetchJson<CoordinatorState>(url));
    } catch (err) {
      setError(extractErrorMessage(err));
      setState(null);
      setSelected('');
      setTarget('local_desktop');
    } finally { setBusy(false); }
  }

  return <section className="wb-panel-alt rounded-lg border p-3 text-xs space-y-2" data-testid="p54-coordinator">
    <div className="flex flex-wrap items-center gap-2">
      <strong>Coordinator queue</strong>
      <button type="button" className="wb-btn" disabled={busy} onClick={() => void update()}>
        {state ? 'Refresh queue' : 'Open queue'}
      </button>
    </div>
    {error && <p role="alert" className="break-words">{error}</p>}
    {state && <fieldset className="min-w-0 space-y-2" disabled={busy}>
      <p>Reserve capacity for an active assignment. Remote execution still needs your review and approval below.
        Refresh to reconcile signed results and peer availability.</p>
      <div className="flex flex-wrap gap-2 items-center">
        <label>Slots <input type="number" className="wb-input w-16" min={1} max={32} value={slots}
          onChange={e => setSlots(Number(e.target.value))} /></label>
        {choices.map(n => <button key={n.nodeId} className="wb-btn" type="button"
          disabled={!!state.queue.nodes.find(v => v.nodeId === n.nodeId && v.status === 'revoked')}
          onClick={() => void update('nodes', { nodeId: n.nodeId, transport: n.transport, maxConcurrentUnits: slots,
            supportedTaskKinds: ['code_work', 'verification', 'batch_render', 'non_code'] })}>
          Set slots on {n.displayName}
        </button>)}
      </div>
      {state.queue.nodes.map(n => <div key={n.nodeId} className="flex items-center gap-2 flex-wrap break-all">
        <strong>{n.displayName}</strong> {n.status} · {n.activeUnits}/{n.maxConcurrentUnits} reserved
        {n.status === 'paired' && <button type="button" className="wb-btn"
          onClick={() => void update('failover', { nodeId: n.nodeId, nextStatus: 'offline' })}>Take offline and rebalance</button>}
      </div>)}
      <select aria-label="Queue assignment" className="wb-input w-full" value={selected}
        onChange={e => { setSelected(e.target.value); setTarget('local_desktop'); setFallback(false); }}>
        <option value="">{state.assignments.length ? 'Choose a project assignment' : 'No active assignments'}</option>
        {state.assignments.map(a => <option key={a.operationId} value={a.operationId + ':' + a.revision}>
          {machines.projects.find(p => p.projectId === a.projectId)?.name ?? a.projectId} · {a.workUnitId} · revision {a.revision}
        </option>)}
      </select>
      <div className="flex flex-wrap gap-2 items-center">
        <select aria-label="Reserve on" className="wb-input max-w-full" value={target}
          onChange={e => { setTarget(e.target.value); setFallback(false); }}>
          {!eligible.some(n => n.nodeId === target) && <option value={target}>Choose an enrolled machine</option>}
          {eligible.map(n => <option key={n.nodeId} value={n.nodeId}>{n.displayName}</option>)}
        </select>
        {canFallback && <label><input type="checkbox" checked={fallback} onChange={e => setFallback(e.target.checked)} /> Include this desktop in load balancing</label>}
        <select aria-label="Task kind" className="wb-input" value={kind} onChange={e => setKind(e.target.value)}>
          <option value="code_work">Code</option><option value="verification">Verification</option>
          <option value="batch_render">Batch render</option><option value="non_code">Non-code</option>
        </select>
        <label>Priority <input type="number" className="wb-input w-16" min={0} max={100} value={priority}
          onChange={e => setPriority(Number(e.target.value))} /></label>
        <button type="button" className="wb-btn wb-btn-accent" disabled={!assignment || !eligible.some(n => n.nodeId === target)}
          onClick={() => assignment && void update('enqueue', { projectId: assignment.projectId,
            unitId: assignment.operationId, revision: assignment.revision, taskKind: kind, priority,
            localOnly: !remote, approvedNodeIds: canFallback && fallback ? [target, 'local_desktop'] : [target] })}>Reserve</button>
      </div>
      {state.queue.items.map(i => <div key={i.unitId} className="flex flex-wrap items-center gap-2 break-all border-t pt-2">
        <strong>{i.title}</strong> {i.coordinatorThreadId} · {i.priority} · {i.activeAttempt ? 'Reserved on ' + i.activeAttempt.nodeId : i.status}
        {i.status === 'queued' && <button type="button" className="wb-btn" onClick={() => void update('reprioritize',
          { unitId: i.unitId, projectId: i.projectId, newPriority: priority })}>Set priority to {priority}</button>}
        {(i.status === 'queued' || i.status === 'dispatched') && <button type="button" className="wb-btn"
          onClick={() => void update('cancel', { projectId: i.projectId, unitId: i.unitId, assignmentEpoch: i.assignmentEpoch })}>
          Cancel reservation
        </button>}
      </div>)}
    </fieldset>}
  </section>;
}
