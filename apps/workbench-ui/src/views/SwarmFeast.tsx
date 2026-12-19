// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  extractErrorMessage,
  getFeastRoutingPolicy,
  getFeastTopology,
  getXaiModels,
  listRedBlueFindings,
  listWatercoolerBeacons,
  pinWatercoolerBeacon,
  requestFeastEscalation,
  saveFeastRoutingPolicy,
  startRedBlueSweep,
  type FeastMachineNodeView,
  type FeastRouteDecisionView,
  type FeastRoutingPolicyView,
  type InsightBeaconView,
  type RedBlueFindingView,
} from '../api';

const FEAST_LOBBY_ID = 'local-feast-lobby';

const LOCAL_ROLE_OPTIONS = ['backend', 'frontend', 'test', 'implementation', 'documentation'] as const;
const FRONTIER_ROLE_OPTIONS = ['planning', 'security', 'code-review', 'architecture', 'research'] as const;
const PROVIDER_DESTINATIONS = [
  { id: 'anthropic-compatible', label: 'Anthropic Claude' },
  { id: 'openai-compatible', label: 'OpenAI' },
  { id: 'gemini-compatible', label: 'Google Gemini' },
  { id: 'xai-compatible', label: 'xAI Grok' },
] as const;

const RED_BLUE_TARGETS = [
  { id: 'cbom-root', kind: 'cbom-inventory' as const, label: 'CBOM Quantum Risk Inventory', target: 'packages/' },
  { id: 'soc-policy', kind: 'soc-policy' as const, label: 'SOC Detection & Policy Rules', target: 'agent-os/' },
  { id: 'regression-core', kind: 'regression-suite' as const, label: 'Isolated Regression Suite', target: 'agent-os/scripts/' },
] as const;

function parseErr(err: unknown): string {
  const maybe = err as { response?: { data?: { error?: string } }; message?: string };
  return maybe?.response?.data?.error ?? extractErrorMessage(err);
}

function severityStyle(severity: RedBlueFindingView['severity']): { background: string; color: string; borderColor: string } {
  switch (severity) {
    case 'critical':
      return { background: '#4c0519', color: '#ffe4e6', borderColor: '#f43f5e' };
    case 'high':
      return { background: '#451a03', color: '#ffedd5', borderColor: '#f97316' };
    case 'medium':
      return { background: '#422006', color: '#fef9c3', borderColor: '#eab308' };
    default:
      return { background: '#0c4a6e', color: '#e0f2fe', borderColor: '#38bdf8' };
  }
}

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

function ConfirmDialog({ open, title, description, confirmLabel, busy, onConfirm, onCancel }: ConfirmDialogProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    cancelBtnRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCancel();
        return;
      }
      if (e.key === 'Tab' && dialogRef.current) {
        const focusables = dialogRef.current.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        );
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onCancel, open]);

  if (!open) return null;
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
      role="presentation"
      onClick={onCancel}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="feast-confirm-title"
        className="wb-panel w-full max-w-md rounded-xl border p-5 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 id="feast-confirm-title" className="text-sm font-semibold">
          {title}
        </h3>
        <p className="wb-muted mt-2 text-xs leading-relaxed">{description}</p>
        <div className="mt-4 flex justify-end gap-2">
          <button ref={cancelBtnRef} type="button" className="wb-btn" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          <button type="button" className="wb-btn wb-btn-primary" onClick={onConfirm} disabled={busy}>
            {busy ? 'Running…' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

export function SwarmFeast({ workspaceDir }: { workspaceDir?: string }) {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [errorToast, setErrorToast] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const [machines, setMachines] = useState<FeastMachineNodeView[]>([]);
  const [distillationCount, setDistillationCount] = useState(0);
  const [rooms, setRooms] = useState<string[]>(['general', 'security', 'architecture']);
  const [topologyView, setTopologyView] = useState<'table' | 'cards'>('table');

  const [xaiModels, setXaiModels] = useState<string[]>(['grok-4', 'grok-3', 'grok-3-mini']);
  const [xaiSource, setXaiSource] = useState<'live' | 'fallback'>('fallback');
  const [selectedXaiModel, setSelectedXaiModel] = useState('grok-4');

  const [policy, setPolicy] = useState<FeastRoutingPolicyView>({
    workspaceId: workspaceDir || '',
    localPrimaryRoles: ['backend', 'frontend', 'test'],
    frontierTeacherRoles: ['planning', 'security', 'code-review'],
    escalateAfterRetries: 2,
    permittedDestinations: [],
    permittedInputClasses: ['diff', 'summary'],
    dataPolicyId: 'local-default-policy',
    costPolicyId: 'owner-cap-default',
    remainingBudgetUsd: 10,
    allowFrontierReview: false,
    allowFrontierTrainingReuse: false,
    allowFrontierExport: false,
  });

  const [escalationRole, setEscalationRole] = useState('security');
  const [escalationRetries, setEscalationRetries] = useState(2);
  const [escalationProvider, setEscalationProvider] = useState('xai-compatible');
  const [lastDecision, setLastDecision] = useState<FeastRouteDecisionView | null>(null);
  const [confirmEscalateOpen, setConfirmEscalateOpen] = useState(false);

  const [selectedRoom, setSelectedRoom] = useState('general');
  const [streamPaused, setStreamPaused] = useState(false);
  const [beacons, setBeacons] = useState<InsightBeaconView[]>([]);
  const [beaconSummary, setBeaconSummary] = useState('');
  const [beaconTags, setBeaconTags] = useState('policy, grok');

  const [findings, setFindings] = useState<RedBlueFindingView[]>([]);
  const [selectedTargets, setSelectedTargets] = useState<string[]>(['cbom-root', 'soc-policy']);
  const [budgetCapUsd, setBudgetCapUsd] = useState('0.25');
  const [confirmSweepOpen, setConfirmSweepOpen] = useState(false);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setErrorToast(null);
    try {
      const [topoRes, polRes, xaiRes, wcRes, rbRes] = await Promise.all([
        getFeastTopology(1, 50),
        getFeastRoutingPolicy(workspaceDir || undefined),
        getXaiModels(),
        listWatercoolerBeacons(FEAST_LOBBY_ID, selectedRoom, '', 1, 20),
        listRedBlueFindings(1, 20),
      ]);
      const topoList = (topoRes as { data?: FeastMachineNodeView[] }).data ?? topoRes.machines ?? [];
      setMachines(topoList);
      setDistillationCount(topoRes.distillationPairsCaptured ?? 0);
      if (Array.isArray(topoRes.rooms) && topoRes.rooms.length > 0) setRooms(topoRes.rooms);
      if (polRes.policy) {
        setPolicy(polRes.policy);
      } else if (polRes.workspaceId) {
        setPolicy((prev) => ({ ...prev, workspaceId: polRes.workspaceId }));
      }
      if (Array.isArray(xaiRes.models) && xaiRes.models.length > 0) {
        setXaiModels(xaiRes.models);
        setSelectedXaiModel(xaiRes.models[0]);
      }
      setXaiSource(xaiRes.source);
      setBeacons((wcRes as { data?: InsightBeaconView[] }).data ?? []);
      setFindings((rbRes as { data?: RedBlueFindingView[] }).data ?? []);
    } catch (err) {
      setErrorToast(parseErr(err));
    } finally {
      setLoading(false);
    }
  }, [selectedRoom, workspaceDir]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    if (streamPaused) return;
    const id = window.setInterval(() => {
      void listWatercoolerBeacons(FEAST_LOBBY_ID, selectedRoom, '', 1, 20)
        .then((res) => setBeacons((res as { data?: InsightBeaconView[] }).data ?? []))
        .catch(() => {
          // keep current stream view on transient poll errors
        });
    }, 8_000);
    return () => window.clearInterval(id);
  }, [selectedRoom, streamPaused]);

  const toggleInList = (list: string[], value: string): string[] =>
    list.includes(value) ? list.filter((x) => x !== value) : [...list, value];

  const handleSavePolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setErrorToast(null);
    setStatusMsg(null);
    try {
      const saved = await saveFeastRoutingPolicy({
        ...policy,
        escalateAfterRetries: Math.max(0, Math.floor(Number(policy.escalateAfterRetries) || 0)),
        remainingBudgetUsd: Math.max(0, Number(policy.remainingBudgetUsd) || 0),
      });
      setPolicy(saved.policy);
      setStatusMsg('Saved Hybrid Feast routing policy (review, training reuse, and export flags stored independently).');
    } catch (err) {
      setErrorToast(parseErr(err));
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmEscalate = async () => {
    setSaving(true);
    setErrorToast(null);
    setStatusMsg(null);
    try {
      const res = await requestFeastEscalation({
        workspaceId: policy.workspaceId,
        role: escalationRole,
        retriesSoFar: Math.max(0, Math.floor(Number(escalationRetries) || 0)),
        inputClass: 'diff',
        estimatedCostUsd: 0.05,
        preferredFrontierProvider: escalationProvider,
      });
      setLastDecision(res.decision);
      setStatusMsg(`Routing decision: ${res.decision.action} — ${res.decision.reason}`);
      setConfirmEscalateOpen(false);
    } catch (err) {
      setErrorToast(parseErr(err));
    } finally {
      setSaving(false);
    }
  };

  const handlePinBeacon = async (e: React.FormEvent) => {
    e.preventDefault();
    const summary = beaconSummary.trim();
    if (!summary) return;
    setSaving(true);
    setErrorToast(null);
    setStatusMsg(null);
    try {
      const tags = beaconTags
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);
      const res = await pinWatercoolerBeacon(FEAST_LOBBY_ID, {
        roomId: selectedRoom,
        summary,
        tags,
      });
      setBeacons((prev) => [res.beacon, ...prev]);
      setBeaconSummary('');
      setStatusMsg(`Pinned signed InsightBeacon ${res.beacon.beaconId} to room #${selectedRoom}.`);
    } catch (err) {
      setErrorToast(parseErr(err));
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmSweep = async () => {
    const cap = Number(budgetCapUsd);
    if (!Number.isFinite(cap) || cap <= 0) {
      setErrorToast('budgetCapUsd must be a positive number.');
      return;
    }
    const targets = RED_BLUE_TARGETS.filter((t) => selectedTargets.includes(t.id)).map((t) => ({
      id: t.id,
      kind: t.kind,
      target: t.target,
    }));
    if (targets.length === 0) {
      setErrorToast('Select at least one authorized Red/Blue target suite.');
      return;
    }
    setSaving(true);
    setErrorToast(null);
    setStatusMsg(null);
    try {
      const res = await startRedBlueSweep({
        workspaceDir: policy.workspaceId,
        targets,
        budgetCapUsd: cap,
      });
      setFindings((prev) => [...res.findings, ...prev]);
      setStatusMsg(`Sweep ${res.sweep.sweepId} finished ($${res.sweep.estimatedSpendUsd.toFixed(2)} / $${res.sweep.budgetCapUsd.toFixed(2)}). All findings require human review.`);
      setConfirmSweepOpen(false);
    } catch (err) {
      setErrorToast(parseErr(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      <section className="wb-panel rounded-xl border p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold">Hybrid Agent Feast, Watercooler &amp; Defensive Swarms</h2>
            <p className="wb-muted mt-0.5 text-xs">
              Coordinate local workstation students with frontier teachers (Claude, OpenAI, Gemini, xAI Grok) under owner-defined policy gates.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <span className="wb-panel-alt rounded border px-2 py-1 font-mono text-[11px]">
              Distilled pairs: {distillationCount}
            </span>
            <button
              type="button"
              className="wb-btn text-xs"
              aria-pressed={topologyView === 'table'}
              onClick={() => setTopologyView((v) => (v === 'table' ? 'cards' : 'table'))}
            >
              {topologyView === 'table' ? 'Card View' : 'Table View'}
            </button>
            <button type="button" className="wb-btn text-xs" onClick={() => void loadAll()} disabled={loading || saving}>
              Refresh
            </button>
          </div>
        </div>

        {errorToast && (
          <div
            role="alert"
            className="mt-3 flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs"
            style={{ background: '#4c0519', color: '#ffe4e6', borderColor: '#f43f5e' }}
          >
            <span>{errorToast}</span>
            <button type="button" className="wb-btn px-2 py-0.5 text-[11px]" onClick={() => setErrorToast(null)}>
              Dismiss
            </button>
          </div>
        )}
        {statusMsg && (
          <div
            role="status"
            className="mt-3 rounded-lg border px-3 py-2 text-xs"
            style={{ background: '#052e16', color: '#dcfce7', borderColor: '#22c55e' }}
          >
            {statusMsg}
          </div>
        )}

        {/* Multi-machine Topology: accessible keyboard-navigable table + cards */}
        <div className="mt-4">
          {topologyView === 'table' ? (
            <div className="overflow-x-auto rounded-lg border" style={{ borderColor: 'var(--wb-border)' }}>
              <table className="w-full text-left text-xs">
                <thead className="wb-panel-alt">
                  <tr>
                    <th scope="col" className="px-3 py-2 font-semibold">Node</th>
                    <th scope="col" className="px-3 py-2 font-semibold">Tier</th>
                    <th scope="col" className="px-3 py-2 font-semibold">Provider</th>
                    <th scope="col" className="px-3 py-2 font-semibold">Model</th>
                    <th scope="col" className="px-3 py-2 font-semibold">Roles</th>
                    <th scope="col" className="px-3 py-2 font-semibold">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {machines.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="wb-muted px-3 py-4 text-center">
                        {loading ? 'Loading topology…' : 'No machines registered.'}
                      </td>
                    </tr>
                  ) : (
                    machines.map((m) => (
                      <tr
                        key={m.machineId}
                        tabIndex={0}
                        className="border-t focus:outline-2 focus:outline-offset-[-2px]"
                        style={{ borderColor: 'var(--wb-border)' }}
                      >
                        <td className="px-3 py-2 font-medium">{m.label}</td>
                        <td className="px-3 py-2 font-mono">{m.kind}</td>
                        <td className="px-3 py-2 font-mono">{m.providerId}</td>
                        <td className="px-3 py-2 font-mono">
                          {m.providerId === 'xai-compatible' ? selectedXaiModel : m.model}
                        </td>
                        <td className="px-3 py-2">{m.roles.join(', ')}</td>
                        <td className="px-3 py-2">
                          <span
                            className="inline-block rounded border px-1.5 py-0.5 font-mono text-[10px]"
                            style={
                              m.online
                                ? { background: '#052e16', color: '#dcfce7', borderColor: '#22c55e' }
                                : { background: '#1e293b', color: '#e2e8f0', borderColor: '#64748b' }
                            }
                          >
                            {m.online ? 'online' : 'offline'}
                          </span>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {machines.map((m) => (
                <div key={m.machineId} className="wb-panel-alt rounded-lg border p-3 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold">{m.label}</span>
                    <span className="font-mono text-[10px]">{m.kind}</span>
                  </div>
                  <div className="wb-muted mt-1 font-mono text-[11px]">
                    {m.providerId} · {m.providerId === 'xai-compatible' ? selectedXaiModel : m.model}
                  </div>
                  <div className="mt-1 text-[11px]">{m.roles.join(', ')}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>

      {/* Routing Policy & xAI Grok Picker */}
      <section className="wb-panel rounded-xl border p-4">
        <h3 className="text-sm font-semibold">Routing Policy &amp; Distillation Permissions</h3>
        <form onSubmit={(e) => void handleSavePolicy(e)} className="mt-3 space-y-3 text-xs">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <label className="flex flex-col gap-1">
              <span className="wb-muted text-[11px]">Workspace ID</span>
              <input
                type="text"
                required
                value={policy.workspaceId}
                onChange={(e) => setPolicy((p) => ({ ...p, workspaceId: e.target.value }))}
                className="wb-panel-alt rounded border px-2 py-1.5 font-mono text-xs"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="wb-muted text-[11px]">Escalate After Retries</span>
              <input
                type="number"
                min={0}
                required
                value={policy.escalateAfterRetries}
                onChange={(e) => setPolicy((p) => ({ ...p, escalateAfterRetries: Number(e.target.value) }))}
                className="wb-panel-alt rounded border px-2 py-1.5 font-mono text-xs"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="wb-muted text-[11px]">Data Policy ID</span>
              <input
                type="text"
                required
                value={policy.dataPolicyId}
                onChange={(e) => setPolicy((p) => ({ ...p, dataPolicyId: e.target.value }))}
                className="wb-panel-alt rounded border px-2 py-1.5 font-mono text-xs"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="wb-muted text-[11px]">Cost Policy ID</span>
              <input
                type="text"
                required
                value={policy.costPolicyId}
                onChange={(e) => setPolicy((p) => ({ ...p, costPolicyId: e.target.value }))}
                className="wb-panel-alt rounded border px-2 py-1.5 font-mono text-xs"
              />
            </label>
          </div>

          <div className="grid gap-3 md:grid-cols-3">
            <label className="flex flex-col gap-1">
              <span className="wb-muted text-[11px]">Local Primary Roles</span>
              <select
                multiple
                size={4}
                value={policy.localPrimaryRoles}
                onChange={(e) =>
                  setPolicy((p) => ({
                    ...p,
                    localPrimaryRoles: [...e.target.selectedOptions].map((o) => o.value),
                  }))
                }
                className="wb-panel-alt rounded border px-2 py-1 text-xs"
              >
                {LOCAL_ROLE_OPTIONS.map((r) => (
                  <option key={r} value={r}>{r}</option>
                ))}
              </select>
            </label>

            <label className="flex flex-col gap-1">
              <span className="wb-muted text-[11px]">Frontier Teacher Roles</span>
              <select
                multiple
                size={4}
                value={policy.frontierTeacherRoles}
                onChange={(e) =>
                  setPolicy((p) => ({
                    ...p,
                    frontierTeacherRoles: [...e.target.selectedOptions].map((o) => o.value),
                  }))
                }
                className="wb-panel-alt rounded border px-2 py-1 text-xs"
              >
                {FRONTIER_ROLE_OPTIONS.map((r) => (
                  <option key={r} value={r}>{r}</option>
                ))}
              </select>
            </label>

            <div className="flex flex-col gap-1">
              <span className="wb-muted text-[11px]">Permitted Frontier Destinations</span>
              <div className="wb-panel-alt space-y-1 rounded border p-2">
                {PROVIDER_DESTINATIONS.map((dest) => (
                  <label key={dest.id} className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={policy.permittedDestinations.includes(dest.id)}
                      onChange={() =>
                        setPolicy((p) => ({
                          ...p,
                          permittedDestinations: toggleInList(p.permittedDestinations, dest.id),
                        }))
                      }
                    />
                    <span>{dest.label}</span>
                  </label>
                ))}
              </div>
              <label className="mt-1 flex items-center gap-2">
                <span className="wb-muted text-[11px]">xAI Grok model ({xaiSource}):</span>
                <select
                  aria-label="xAI Grok model picker"
                  value={selectedXaiModel}
                  onChange={(e) => setSelectedXaiModel(e.target.value)}
                  className="wb-panel-alt rounded border px-2 py-1 font-mono text-[11px]"
                >
                  {xaiModels.map((m) => (
                    <option key={m} value={m}>{m}</option>
                  ))}
                </select>
              </label>
            </div>
          </div>

          <div className="wb-panel-alt flex flex-wrap gap-4 rounded border p-3">
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={policy.allowFrontierReview}
                onChange={(e) => setPolicy((p) => ({ ...p, allowFrontierReview: e.target.checked }))}
              />
              <span>Permit operational frontier review</span>
            </label>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={policy.allowFrontierTrainingReuse}
                onChange={(e) => setPolicy((p) => ({ ...p, allowFrontierTrainingReuse: e.target.checked }))}
              />
              <span>Permit training reuse (independent)</span>
            </label>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={policy.allowFrontierExport}
                onChange={(e) => setPolicy((p) => ({ ...p, allowFrontierExport: e.target.checked }))}
              />
              <span>Permit dataset export (independent)</span>
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button type="submit" className="wb-btn wb-btn-primary text-xs" disabled={saving || loading}>
              {saving ? 'Saving…' : 'Save Routing Policy'}
            </button>
            <select
              aria-label="Escalation role"
              value={escalationRole}
              onChange={(e) => setEscalationRole(e.target.value)}
              className="wb-panel-alt rounded border px-2 py-1.5 text-xs"
            >
              {FRONTIER_ROLE_OPTIONS.map((r) => (
                <option key={r} value={r}>{r}</option>
              ))}
            </select>
            <select
              aria-label="Preferred frontier provider"
              value={escalationProvider}
              onChange={(e) => setEscalationProvider(e.target.value)}
              className="wb-panel-alt rounded border px-2 py-1.5 text-xs"
            >
              {PROVIDER_DESTINATIONS.map((d) => (
                <option key={d.id} value={d.id}>{d.label}</option>
              ))}
            </select>
            <input
              type="number"
              min={0}
              aria-label="Retries so far"
              value={escalationRetries}
              onChange={(e) => setEscalationRetries(Number(e.target.value))}
              className="wb-panel-alt w-20 rounded border px-2 py-1.5 font-mono text-xs"
            />
            <button
              type="button"
              className="wb-btn text-xs"
              disabled={saving || loading}
              onClick={() => setConfirmEscalateOpen(true)}
            >
              Escalate Task
            </button>
          </div>

          {lastDecision && (
            <div className="wb-panel-alt rounded border p-2.5 font-mono text-[11px]">
              action={lastDecision.action} · frontierCalled={String(lastDecision.frontierCalled)} · trainingReuse={String(lastDecision.trainingReusePermitted)} · export={String(lastDecision.exportPermitted)} · {lastDecision.reason}
            </div>
          )}
        </form>
      </section>

      {/* Agentic Watercooler */}
      <section className="wb-panel rounded-xl border p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">Agentic Watercooler (Signed Insight Beacons)</h3>
          <div className="flex items-center gap-2">
            <select
              aria-label="Watercooler room scope"
              value={selectedRoom}
              onChange={(e) => setSelectedRoom(e.target.value)}
              className="wb-panel-alt rounded border px-2 py-1 text-xs"
            >
              {rooms.map((room) => (
                <option key={room} value={room}>#{room}</option>
              ))}
            </select>
            <button
              type="button"
              className="wb-btn text-xs"
              aria-pressed={streamPaused}
              onClick={() => setStreamPaused((p) => !p)}
            >
              {streamPaused ? 'Resume Stream' : 'Pause Stream'}
            </button>
          </div>
        </div>

        <form onSubmit={(e) => void handlePinBeacon(e)} className="mt-3 flex flex-wrap items-end gap-2 text-xs">
          <label className="flex min-w-[220px] flex-1 flex-col gap-1">
            <span className="wb-muted text-[11px]">Beacon summary (max 280 chars, informational only)</span>
            <input
              type="text"
              maxLength={280}
              required
              value={beaconSummary}
              onChange={(e) => setBeaconSummary(e.target.value)}
              placeholder="Share compact cross-worktree insight…"
              className="wb-panel-alt rounded border px-2.5 py-1.5 text-xs"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="wb-muted text-[11px]">Tags (comma-separated)</span>
            <input
              type="text"
              value={beaconTags}
              onChange={(e) => setBeaconTags(e.target.value)}
              className="wb-panel-alt w-40 rounded border px-2 py-1.5 font-mono text-xs"
            />
          </label>
          <button type="submit" className="wb-btn wb-btn-primary text-xs" disabled={saving || loading}>
            Pin Beacon
          </button>
        </form>

        <div aria-live="polite" aria-atomic="false" className="mt-3 space-y-2">
          {beacons.length === 0 ? (
            <p className="wb-muted py-3 text-xs">
              {loading ? 'Loading Watercooler beacons…' : `No beacons pinned in #${selectedRoom} yet.`}
            </p>
          ) : (
            beacons.map((b) => (
              <div key={b.beaconId} className="wb-panel-alt rounded-lg border p-2.5 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-mono text-[11px]">#{b.roomId} · {b.authorId}</span>
                  <span className="wb-muted font-mono text-[10px]">informationalOnly · {b.signature.slice(0, 10)}</span>
                </div>
                <p className="mt-1">{b.summary}</p>
                {b.tags.length > 0 && (
                  <div className="wb-muted mt-1 font-mono text-[10px]">[{b.tags.join(', ')}]</div>
                )}
              </div>
            ))
          )}
        </div>
      </section>

      {/* Defensive Red/Blue Security Posture */}
      <section className="wb-panel rounded-xl border p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">Defensive Red/Blue Security Posture</h3>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <label className="flex items-center gap-1.5">
              <span className="wb-muted text-[11px]">Budget cap ($)</span>
              <input
                type="number"
                step="0.05"
                min="0.01"
                required
                value={budgetCapUsd}
                onChange={(e) => setBudgetCapUsd(e.target.value)}
                className="wb-panel-alt w-20 rounded border px-2 py-1 font-mono text-xs"
              />
            </label>
            <button
              type="button"
              className="wb-btn wb-btn-primary text-xs"
              disabled={saving || loading}
              onClick={() => setConfirmSweepOpen(true)}
            >
              Trigger Red/Blue Sweep
            </button>
          </div>
        </div>

        <div className="mt-2 flex flex-wrap gap-3 text-xs">
          {RED_BLUE_TARGETS.map((t) => (
            <label key={t.id} className="flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={selectedTargets.includes(t.id)}
                onChange={() => setSelectedTargets((prev) => toggleInList(prev, t.id))}
              />
              <span>{t.label}</span>
            </label>
          ))}
        </div>

        <div className="mt-3 overflow-x-auto rounded-lg border" style={{ borderColor: 'var(--wb-border)' }}>
          <table className="w-full text-left text-xs">
            <thead className="wb-panel-alt">
              <tr>
                <th scope="col" className="px-3 py-2 font-semibold">Severity</th>
                <th scope="col" className="px-3 py-2 font-semibold">Check</th>
                <th scope="col" className="px-3 py-2 font-semibold">Summary</th>
                <th scope="col" className="px-3 py-2 font-semibold">Review Gate</th>
              </tr>
            </thead>
            <tbody>
              {findings.length === 0 ? (
                <tr>
                  <td colSpan={4} className="wb-muted px-3 py-4 text-center">
                    No Red/Blue findings recorded yet.
                  </td>
                </tr>
              ) : (
                findings.map((f) => (
                  <tr key={f.findingId} className="border-t" style={{ borderColor: 'var(--wb-border)' }}>
                    <td className="px-3 py-2">
                      <span
                        className="inline-block rounded border px-1.5 py-0.5 font-mono text-[10px] uppercase"
                        style={severityStyle(f.severity)}
                      >
                        {f.severity}
                      </span>
                    </td>
                    <td className="px-3 py-2 font-mono">{f.kind}</td>
                    <td className="px-3 py-2">{f.summary}</td>
                    <td className="px-3 py-2 font-mono text-[11px]">
                      {f.humanReviewRequired ? 'Human review required' : 'Auto'}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      <ConfirmDialog
        open={confirmEscalateOpen}
        title="Confirm Feast Escalation Check"
        description={`Evaluate routing policy for role "${escalationRole}" (preferred: ${escalationProvider}, retries: ${escalationRetries}). Frontier providers are never called unless workspace policy, destination allowlist, and remaining budget all permit escalation.`}
        confirmLabel="Evaluate & Escalate"
        busy={saving}
        onConfirm={() => void handleConfirmEscalate()}
        onCancel={() => setConfirmEscalateOpen(false)}
      />

      <ConfirmDialog
        open={confirmSweepOpen}
        title="Confirm Defensive Red/Blue Sweep"
        description={`Run ${selectedTargets.length} authorized defensive check(s) against the active workspace within a $${budgetCapUsd} cap. Proposed patches are never auto-applied and always require human review.`}
        confirmLabel="Start Sweep"
        busy={saving}
        onConfirm={() => void handleConfirmSweep()}
        onCancel={() => setConfirmSweepOpen(false)}
      />
    </div>
  );
}
