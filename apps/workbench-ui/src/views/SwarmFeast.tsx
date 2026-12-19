// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  captureFeastDistillationPair,
  extractErrorMessage,
  getFeastPolicies,
  getFeastRoutingPolicy,
  getFeastTopology,
  getXaiModels,
  listFeastDistillationPairs,
  listRedBlueFindings,
  listRedBlueTargets,
  listWatercoolerBeacons,
  pinWatercoolerBeacon,
  requestFeastEscalation,
  reviewRedBlueFinding,
  saveFeastRoutingPolicy,
  startRedBlueSweep,
  type FeastCostPolicyView,
  type FeastDataPolicyView,
  type FeastDistillationPairView,
  type FeastEscalationResponse,
  type FeastRoutingPolicyResponse,
  type FeastRoutingPolicyView,
  type FeastTopologyResponse,
  type InsightBeaconView,
  type RedBlueCheckKindView,
  type RedBlueFindingView,
  type RedBlueSweepView,
  type RedBlueTargetOptionView,
} from '../api';

const FEAST_LOBBY_ID = 'local-feast-lobby';

const LOCAL_ROLE_OPTIONS = ['backend', 'frontend', 'test', 'implementation', 'documentation'] as const;
const FRONTIER_ROLE_OPTIONS = ['planning', 'security', 'code-review', 'architecture', 'research'] as const;
const INPUT_CLASS_OPTIONS = ['summary', 'diff', 'test-output', 'error-log', 'source-code'] as const;
const PROVIDER_DESTINATIONS = [
  { id: 'anthropic-compatible', label: 'Anthropic Claude' },
  { id: 'openai-compatible', label: 'OpenAI' },
  { id: 'gemini-compatible', label: 'Google Gemini' },
  { id: 'xai-compatible', label: 'xAI Grok' },
] as const;
const XAI = 'xai-compatible';
const RED_BLUE_MIN_BUDGET = 0.01;
const RED_BLUE_MAX_BUDGET = 100;
const AGENTS_PAGE_SIZE = 20;
const LIST_PAGE_SIZE = 20;
const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

type Section = 'topology' | 'policy' | 'findings' | 'beacons';
type SectionErrors = Partial<Record<'topology' | 'policy' | 'xai' | 'pairs' | 'findings' | 'targets', string>>;

function parseErr(err: unknown): string {
  const maybe = err as { response?: { data?: { error?: string; code?: string } }; message?: string };
  const msg = maybe?.response?.data?.error ?? extractErrorMessage(err);
  const code = maybe?.response?.data?.code;
  return code ? `${msg} (${code})` : msg;
}

function isAbort(err: unknown): boolean {
  return !!err && typeof err === 'object' && (err as { name?: string }).name === 'AbortError';
}

/** Latest-request guard: aborts the previous request and ignores stale responses. */
function useLatestRequest(): () => { signal: AbortSignal; isCurrent: () => boolean } {
  const seqRef = useRef(0);
  const ctrlRef = useRef<AbortController | null>(null);
  useEffect(() => () => ctrlRef.current?.abort(), []);
  return useCallback(() => {
    ctrlRef.current?.abort();
    const ctrl = new AbortController();
    ctrlRef.current = ctrl;
    const seq = ++seqRef.current;
    return { signal: ctrl.signal, isCurrent: () => seq === seqRef.current && !ctrl.signal.aborted };
  }, []);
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

const OK_BADGE = { background: '#052e16', color: '#dcfce7', borderColor: '#22c55e' };
const MUTED_BADGE = { background: '#1e293b', color: '#e2e8f0', borderColor: '#64748b' };
const WARN_BADGE = { background: '#422006', color: '#fef9c3', borderColor: '#eab308' };

function Badge({ tone, children }: { tone: 'ok' | 'muted' | 'warn'; children: React.ReactNode }) {
  return (
    <span
      className="inline-block rounded border px-1.5 py-0.5 font-mono text-[10px]"
      style={tone === 'ok' ? OK_BADGE : tone === 'warn' ? WARN_BADGE : MUTED_BADGE}
    >
      {children}
    </span>
  );
}

function SectionError({ message, onRetry }: { message?: string; onRetry?: () => void }) {
  if (!message) return null;
  return (
    <div
      role="alert"
      className="mt-2 flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs"
      style={{ background: '#4c0519', color: '#ffe4e6', borderColor: '#f43f5e' }}
    >
      <span>{message}</span>
      {onRetry && (
        <button type="button" className="wb-btn px-2 py-0.5 text-[11px]" onClick={onRetry}>
          Retry
        </button>
      )}
    </div>
  );
}

function Pager({ label, page, total, pageSize, onPage }: { label: string; page: number; total: number; pageSize: number; onPage: (p: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  if (total <= pageSize) return null;
  return (
    <nav aria-label={`${label} pages`} className="mt-2 flex items-center gap-2 text-[11px]">
      <button type="button" className="wb-btn px-2 py-0.5" disabled={page <= 1} onClick={() => onPage(page - 1)}>
        Previous
      </button>
      <span className="wb-muted">
        Page {page} of {pages} ({total})
      </span>
      <button type="button" className="wb-btn px-2 py-0.5" disabled={page >= pages} onClick={() => onPage(page + 1)}>
        Next
      </button>
    </nav>
  );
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

/**
 * Modal confirmation with a focus trap: Tab / Shift+Tab cycle inside the dialog (also while its
 * buttons are disabled), Escape cancels (unless busy), and focus returns to the opener on close.
 * The effect depends on `open` only; the latest `onCancel` / `busy` are read through refs.
 */
function ConfirmDialog({ open, title, description, confirmLabel, busy, onConfirm, onCancel }: ConfirmDialogProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);
  const onCancelRef = useRef(onCancel);
  const busyRef = useRef(busy);
  onCancelRef.current = onCancel;
  busyRef.current = busy;

  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const initial = cancelBtnRef.current && !cancelBtnRef.current.disabled ? cancelBtnRef.current : dialogRef.current;
    initial?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      const dialog = dialogRef.current;
      if (!dialog) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        if (!busyRef.current) onCancelRef.current();
        return;
      }
      if (e.key !== 'Tab') return;
      const focusables = [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE)];
      if (focusables.length === 0) {
        e.preventDefault();
        dialog.focus();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (!active || !dialog.contains(active)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (e.shiftKey && (active === first || active === dialog)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    const onFocusIn = (e: FocusEvent) => {
      const dialog = dialogRef.current;
      if (dialog && e.target instanceof Node && !dialog.contains(e.target)) dialog.focus();
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('focusin', onFocusIn);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('focusin', onFocusIn);
      if (opener && opener.isConnected) opener.focus();
    };
  }, [open]);

  if (!open) return null;
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
      role="presentation"
      onClick={() => {
        if (!busy) onCancel();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="feast-confirm-title"
        aria-describedby="feast-confirm-desc"
        aria-busy={busy}
        tabIndex={-1}
        className="wb-panel w-full max-w-md rounded-xl border p-5 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 id="feast-confirm-title" className="text-sm font-semibold">
          {title}
        </h3>
        <p id="feast-confirm-desc" className="wb-muted mt-2 text-xs leading-relaxed">
          {description}
        </p>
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

function validatePolicy(p: FeastRoutingPolicyView): string[] {
  const errors: string[] = [];
  if (!Number.isInteger(p.escalateAfterRetries) || p.escalateAfterRetries < 0 || p.escalateAfterRetries > 100) {
    errors.push('Escalate after retries must be a whole number between 0 and 100.');
  }
  if (!Number.isFinite(p.remainingBudgetUsd) || p.remainingBudgetUsd < 0 || p.remainingBudgetUsd > 10_000) {
    errors.push('Remaining frontier budget must be between $0 and $10,000.');
  }
  const overlap = p.localPrimaryRoles.filter((r) => p.frontierTeacherRoles.includes(r));
  if (overlap.length) errors.push(`A role cannot be both local-primary and frontier-teacher: ${overlap.join(', ')}.`);
  if (p.allowFrontierReview && p.permittedDestinations.length === 0) {
    errors.push('Select at least one permitted frontier destination before enabling frontier review.');
  }
  if (!p.dataPolicyId) errors.push('Choose a data policy.');
  if (!p.costPolicyId) errors.push('Choose a cost policy.');
  return errors;
}

export function SwarmFeast({ workspaceDir }: { workspaceDir?: string }) {
  const [sectionLoading, setSectionLoading] = useState<Record<Section, boolean>>({
    topology: true,
    policy: true,
    findings: true,
    beacons: true,
  });
  const loading = Object.values(sectionLoading).some(Boolean);
  const setLoadingFor = useCallback((s: Section, v: boolean) => setSectionLoading((prev) => (prev[s] === v ? prev : { ...prev, [s]: v })), []);
  const [saving, setSaving] = useState(false);
  const [errorToast, setErrorToast] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [sectionErrors, setSectionErrors] = useState<SectionErrors>({});
  const setSectionError = useCallback(
    (k: keyof SectionErrors, v: string | undefined) => setSectionErrors((prev) => ({ ...prev, [k]: v })),
    [],
  );

  // ── Topology ──────────────────────────────────────────────────────────────
  const [topology, setTopology] = useState<FeastTopologyResponse | null>(null);
  const [agentsPage, setAgentsPage] = useState(1);
  const [topologyView, setTopologyView] = useState<'table' | 'cards'>('table');
  const [rooms, setRooms] = useState<string[]>(['general', 'security', 'architecture']);
  const nextTopologyRequest = useLatestRequest();

  // ── Policy & Grok picker ──────────────────────────────────────────────────
  const [policy, setPolicy] = useState<FeastRoutingPolicyView | null>(null);
  const [policyMeta, setPolicyMeta] = useState<Omit<FeastRoutingPolicyResponse, 'ok' | 'policy'> | null>(null);
  const [dataPolicies, setDataPolicies] = useState<FeastDataPolicyView[]>([]);
  const [costPolicies, setCostPolicies] = useState<FeastCostPolicyView[]>([]);
  const [policyDirty, setPolicyDirty] = useState(false);
  const policyDirtyRef = useRef(false);
  policyDirtyRef.current = policyDirty;
  const [policyTouched, setPolicyTouched] = useState(false);
  const nextPolicyRequest = useLatestRequest();

  const [xaiModels, setXaiModels] = useState<string[]>([]);
  const [xaiSource, setXaiSource] = useState<'live' | 'fallback' | null>(null);
  const [selectedXaiModel, setSelectedXaiModel] = useState('');
  const nextXaiRequest = useLatestRequest();

  // ── Escalation & distillation ─────────────────────────────────────────────
  const [escalationRole, setEscalationRole] = useState('security');
  const [escalationRetries, setEscalationRetries] = useState('0');
  const [escalationProvider, setEscalationProvider] = useState('');
  const [escalationInputClass, setEscalationInputClass] = useState<string>('diff');
  const [escalationCost, setEscalationCost] = useState('0.05');
  const [escalationExecute, setEscalationExecute] = useState(false);
  const [escalationTask, setEscalationTask] = useState('');
  const [escalationLocalAttempt, setEscalationLocalAttempt] = useState('');
  const [lastEscalation, setLastEscalation] = useState<FeastEscalationResponse | null>(null);
  const [lastEscalationHadAttempt, setLastEscalationHadAttempt] = useState(false);
  const [confirmEscalateOpen, setConfirmEscalateOpen] = useState(false);
  const [captureFormat, setCaptureFormat] = useState<'sft' | 'dpo'>('sft');
  const [captureMethod, setCaptureMethod] = useState<'human-review' | 'tests-passed' | 'verifier'>('human-review');
  const [captureVerified, setCaptureVerified] = useState(false);
  const [captureResult, setCaptureResult] = useState<string | null>(null);

  const [pairs, setPairs] = useState<FeastDistillationPairView[]>([]);
  const [pairsTotal, setPairsTotal] = useState(0);
  const [pairsPage, setPairsPage] = useState(1);
  const [includeQuarantined, setIncludeQuarantined] = useState(false);
  const nextPairsRequest = useLatestRequest();

  const [selectedRoom, setSelectedRoom] = useState('general');
  const [streamPaused, setStreamPaused] = useState(false);
  const [beacons, setBeacons] = useState<InsightBeaconView[]>([]);
  const [beaconSummary, setBeaconSummary] = useState('');
  const [beaconTags, setBeaconTags] = useState('policy, grok');

  // ── Red/Blue ──────────────────────────────────────────────────────────────
  const [findings, setFindings] = useState<RedBlueFindingView[]>([]);
  const [findingsTotal, setFindingsTotal] = useState(0);
  const [findingsPage, setFindingsPage] = useState(1);
  const [lastSweep, setLastSweep] = useState<RedBlueSweepView | null>(null);
  const [targetOptions, setTargetOptions] = useState<RedBlueTargetOptionView[]>([]);
  const [targetKinds, setTargetKinds] = useState<Array<{ kind: RedBlueCheckKindView; label: string }>>([]);
  const [pickKind, setPickKind] = useState<RedBlueCheckKindView>('cbom-inventory');
  const [pickTarget, setPickTarget] = useState('');
  const [selectedTargets, setSelectedTargets] = useState<Array<{ id: string; kind: RedBlueCheckKindView; target: string }>>([]);
  const [budgetCapUsd, setBudgetCapUsd] = useState('0.25');
  const [budgetTouched, setBudgetTouched] = useState(false);
  const [reviewer, setReviewer] = useState('local-operator');
  const [confirmSweepOpen, setConfirmSweepOpen] = useState(false);
  const nextFindingsRequest = useLatestRequest();
  const nextTargetsRequest = useLatestRequest();

  // ── Loaders (independent: one failing section never blanks the others) ───
  const loadTopology = useCallback(
    async (refresh = false, page = agentsPage) => {
      const r = nextTopologyRequest();
      setLoadingFor('topology', true);
      try {
        const res = await getFeastTopology(page, AGENTS_PAGE_SIZE, { refresh, signal: r.signal });
        if (!r.isCurrent()) return;
        setTopology(res);
        if (Array.isArray(res.rooms) && res.rooms.length > 0) setRooms(res.rooms);
        setSectionError('topology', undefined);
      } catch (err) {
        if (!isAbort(err) && r.isCurrent()) setSectionError('topology', parseErr(err));
      } finally {
        if (r.isCurrent()) setLoadingFor('topology', false);
      }
    },
    [agentsPage, nextTopologyRequest, setLoadingFor, setSectionError],
  );

  const loadPolicy = useCallback(async () => {
    const r = nextPolicyRequest();
    setLoadingFor('policy', true);
    try {
      const [polRes, catalog] = await Promise.all([getFeastRoutingPolicy(r.signal), getFeastPolicies(r.signal)]);
      if (!r.isCurrent()) return;
      const { policy: serverPolicy, ok: _ok, ...meta } = polRes;
      setPolicyMeta(meta);
      setDataPolicies(catalog.dataPolicies);
      setCostPolicies(catalog.costPolicies);
      // Never overwrite unsaved edits with a background reload.
      if (!policyDirtyRef.current) setPolicy(serverPolicy);
      setSectionError('policy', undefined);
    } catch (err) {
      if (!isAbort(err) && r.isCurrent()) setSectionError('policy', parseErr(err));
    } finally {
      if (r.isCurrent()) setLoadingFor('policy', false);
    }
  }, [nextPolicyRequest, setLoadingFor, setSectionError]);

  const loadXai = useCallback(async () => {
    const r = nextXaiRequest();
    try {
      const res = await getXaiModels(r.signal);
      if (!r.isCurrent()) return;
      setXaiModels(Array.isArray(res.models) ? res.models : []);
      setXaiSource(res.source);
      setSectionError('xai', res.warning);
    } catch (err) {
      if (!isAbort(err) && r.isCurrent()) setSectionError('xai', parseErr(err));
    }
  }, [nextXaiRequest, setSectionError]);

  const loadPairs = useCallback(
    async (page = pairsPage) => {
      const r = nextPairsRequest();
      try {
        const res = await listFeastDistillationPairs(page, LIST_PAGE_SIZE, { includeQuarantined, signal: r.signal });
        if (!r.isCurrent()) return;
        setPairs((res as { data?: FeastDistillationPairView[] }).data ?? []);
        setPairsTotal(res.total ?? 0);
        setSectionError('pairs', undefined);
      } catch (err) {
        if (!isAbort(err) && r.isCurrent()) setSectionError('pairs', parseErr(err));
      }
    },
    [includeQuarantined, nextPairsRequest, pairsPage, setSectionError],
  );

  const loadFindings = useCallback(
    async (page = findingsPage) => {
      const r = nextFindingsRequest();
      setLoadingFor('findings', true);
      try {
        const res = await listRedBlueFindings(page, LIST_PAGE_SIZE, r.signal);
        if (!r.isCurrent()) return;
        setFindings((res as { data?: RedBlueFindingView[] }).data ?? []);
        setFindingsTotal(res.total ?? 0);
        setSectionError('findings', undefined);
      } catch (err) {
        if (!isAbort(err) && r.isCurrent()) setSectionError('findings', parseErr(err));
      } finally {
        if (r.isCurrent()) setLoadingFor('findings', false);
      }
    },
    [findingsPage, nextFindingsRequest, setLoadingFor, setSectionError],
  );

  const loadTargets = useCallback(async () => {
    const r = nextTargetsRequest();
    try {
      const res = await listRedBlueTargets(r.signal);
      if (!r.isCurrent()) return;
      setTargetOptions(res.targets ?? []);
      setTargetKinds(res.kinds ?? []);
      setSectionError('targets', undefined);
    } catch (err) {
      if (!isAbort(err) && r.isCurrent()) setSectionError('targets', parseErr(err));
    }
  }, [nextTargetsRequest, setSectionError]);

  const loadBeacons = useCallback(async () => {
    setLoadingFor('beacons', true);
    try {
      const res = await listWatercoolerBeacons(FEAST_LOBBY_ID, selectedRoom, '', 1, 20);
      setBeacons((res as { data?: InsightBeaconView[] }).data ?? []);
    } catch (err) {
      setErrorToast(parseErr(err));
    } finally {
      setLoadingFor('beacons', false);
    }
  }, [selectedRoom, setLoadingFor]);

  useEffect(() => {
    void loadTopology();
  }, [loadTopology]);
  useEffect(() => {
    void loadPolicy();
    void loadXai();
    void loadTargets();
  }, [loadPolicy, loadXai, loadTargets, workspaceDir]);
  useEffect(() => {
    void loadPairs();
  }, [loadPairs]);
  useEffect(() => {
    void loadFindings();
  }, [loadFindings]);
  useEffect(() => {
    void loadBeacons();
  }, [loadBeacons]);

  // Grok picker: the policy's stored model wins; otherwise the first discovered model.
  useEffect(() => {
    if (xaiModels.length === 0) return;
    const stored = policy?.frontierModels?.[XAI];
    setSelectedXaiModel((cur) => (stored && xaiModels.includes(stored) ? stored : cur && xaiModels.includes(cur) ? cur : xaiModels[0]));
  }, [policy?.frontierModels, xaiModels]);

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

  const refreshAll = () => {
    void loadTopology(true);
    void loadPolicy();
    void loadXai();
    void loadPairs();
    void loadFindings();
    void loadTargets();
    void loadBeacons();
  };

  const toggleInList = (list: string[], value: string): string[] =>
    list.includes(value) ? list.filter((x) => x !== value) : [...list, value];

  const editPolicy = (fn: (p: FeastRoutingPolicyView) => FeastRoutingPolicyView) => {
    setPolicy((p) => (p ? fn(p) : p));
    setPolicyDirty(true);
  };

  const policyErrors = useMemo(() => (policy ? validatePolicy(policy) : []), [policy]);

  const handleSavePolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    setPolicyTouched(true);
    if (!policy || policyErrors.length > 0) return;
    setSaving(true);
    setErrorToast(null);
    setStatusMsg(null);
    try {
      const frontierModels = { ...(policy.frontierModels ?? {}) };
      if (policy.permittedDestinations.includes(XAI) && selectedXaiModel) frontierModels[XAI] = selectedXaiModel;
      else delete frontierModels[XAI];
      const saved = await saveFeastRoutingPolicy({ ...policy, frontierModels });
      setPolicy(saved.policy);
      setPolicyDirty(false);
      setPolicyTouched(false);
      setStatusMsg(
        `Saved routing policy (review, training reuse and export resolved independently: training=${String(saved.permissions.trainingReuse)}, export=${String(saved.permissions.export)}).${saved.purgedPairs ? ` Purged ${saved.purgedPairs} distillation pair(s).` : ''}`,
      );
      void loadPolicy();
      void loadTopology(true);
      void loadPairs();
    } catch (err) {
      setErrorToast(parseErr(err));
    } finally {
      setSaving(false);
    }
  };

  const allRoles = useMemo(
    () => [...new Set([...(policy?.frontierTeacherRoles ?? []), ...(policy?.localPrimaryRoles ?? []), ...FRONTIER_ROLE_OPTIONS, ...LOCAL_ROLE_OPTIONS])],
    [policy?.frontierTeacherRoles, policy?.localPrimaryRoles],
  );
  const retriesNum = Number(escalationRetries);
  const costNum = Number(escalationCost);
  const escalationErrors: string[] = [];
  if (!/^\d+$/.test(escalationRetries) || retriesNum > 1000) escalationErrors.push('Retries so far must be a whole number (0–1000).');
  if (!Number.isFinite(costNum) || costNum < 0 || costNum > 1000 || escalationCost.trim() === '') escalationErrors.push('Estimated cost must be a number between 0 and 1000.');
  if (escalationExecute && !escalationTask.trim()) escalationErrors.push('Describe the task to send when executing.');

  const handleConfirmEscalate = async () => {
    if (!policy || escalationErrors.length > 0) return;
    setSaving(true);
    setErrorToast(null);
    setStatusMsg(null);
    setCaptureResult(null);
    try {
      const res = await requestFeastEscalation({
        workspaceId: policy.workspaceId,
        role: escalationRole,
        retriesSoFar: retriesNum,
        inputClass: escalationInputClass,
        estimatedCostUsd: costNum,
        ...(escalationProvider ? { preferredFrontierProvider: escalationProvider } : {}),
        ...(escalationProvider === XAI && selectedXaiModel ? { frontierModel: selectedXaiModel } : {}),
        ...(escalationExecute
          ? { execute: true, task: escalationTask, ...(escalationLocalAttempt.trim() ? { localAttempt: escalationLocalAttempt } : {}) }
          : {}),
      });
      setLastEscalation(res);
      setLastEscalationHadAttempt(escalationExecute && !!escalationLocalAttempt.trim());
      setCaptureFormat('sft');
      setCaptureVerified(false);
      setStatusMsg(
        `Routing decision: ${res.decision.action}${res.decision.model ? ` → ${res.decision.providerId} / ${res.decision.model}` : ''}${res.executed ? ' (dispatched)' : ''} — ${res.decision.reason}`,
      );
      setConfirmEscalateOpen(false);
      if (res.executed) {
        void loadPolicy();
        void loadTopology();
      }
    } catch (err) {
      setErrorToast(parseErr(err));
      setConfirmEscalateOpen(false);
    } finally {
      setSaving(false);
    }
  };

  const handleCapture = async () => {
    const dispatch = lastEscalation?.dispatch;
    if (!dispatch) return;
    setSaving(true);
    setCaptureResult(null);
    try {
      const res = await captureFeastDistillationPair({
        dispatchId: dispatch.dispatchId,
        format: captureFormat,
        verification: { verified: captureVerified, method: captureMethod, verifiedBy: reviewer.trim() || 'local-operator' },
      });
      setCaptureResult(`Captured a redacted ${captureFormat.toUpperCase()} pair (${res.pairsCaptured} in this workspace).`);
      void loadPairs();
      void loadTopology();
    } catch (err) {
      const reasons = (err as { response?: { data?: { reasons?: unknown } } })?.response?.data?.reasons;
      setCaptureResult(`Not captured: ${parseErr(err)}${Array.isArray(reasons) && reasons.length ? ` — ${reasons.join(', ')}` : ''}`);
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

  // ── Red/Blue helpers ──────────────────────────────────────────────────────
  const optionsForKind = useMemo(() => targetOptions.filter((o) => o.kind === pickKind), [pickKind, targetOptions]);
  useEffect(() => {
    if (!optionsForKind.some((o) => o.target === pickTarget)) setPickTarget(optionsForKind[0]?.target ?? '');
  }, [optionsForKind, pickTarget]);

  const targetSeq = useRef(0);
  const addTarget = () => {
    if (!pickTarget) return;
    const id = `t${++targetSeq.current}-${pickKind}`;
    setSelectedTargets((prev) =>
      prev.some((t) => t.kind === pickKind && t.target === pickTarget) || prev.length >= 20
        ? prev
        : [...prev, { id, kind: pickKind, target: pickTarget }],
    );
  };

  const budgetNum = Number(budgetCapUsd);
  const budgetError =
    budgetCapUsd.trim() === '' || !Number.isFinite(budgetNum) || budgetNum < RED_BLUE_MIN_BUDGET || budgetNum > RED_BLUE_MAX_BUDGET
      ? `Budget must be between $${RED_BLUE_MIN_BUDGET.toFixed(2)} and $${RED_BLUE_MAX_BUDGET}.`
      : null;

  const handleConfirmSweep = async () => {
    setBudgetTouched(true);
    if (budgetError || selectedTargets.length === 0 || !policy) {
      setConfirmSweepOpen(false);
      if (selectedTargets.length === 0) setErrorToast('Add at least one authorized Red/Blue target.');
      return;
    }
    setSaving(true);
    setErrorToast(null);
    setStatusMsg(null);
    try {
      const res = await startRedBlueSweep({ workspaceDir: policy.workspaceId, targets: selectedTargets, budgetCapUsd: budgetNum });
      setLastSweep(res.sweep);
      setFindingsPage(1);
      void loadFindings(1);
      const unavailable = res.sweep.checks.filter((c) => c.status === 'unavailable').length;
      setStatusMsg(
        `Sweep ${res.sweep.sweepId}: ${res.findings.length} finding(s), $${res.sweep.spendUsd.toFixed(4)} of $${res.sweep.budgetCapUsd.toFixed(2)} metered` +
          `${res.skippedTargets.length ? `, ${res.skippedTargets.length} target(s) skipped` : ''}${unavailable ? `, ${unavailable} check(s) unavailable` : ''}. All findings require human review.`,
      );
      setConfirmSweepOpen(false);
    } catch (err) {
      setErrorToast(parseErr(err));
      setConfirmSweepOpen(false);
    } finally {
      setSaving(false);
    }
  };

  const handleReview = async (finding: RedBlueFindingView, decision: 'approve' | 'reject') => {
    if (!reviewer.trim()) {
      setErrorToast('Enter a reviewer name before approving or rejecting findings.');
      return;
    }
    setSaving(true);
    setErrorToast(null);
    try {
      const res = await reviewRedBlueFinding(finding.findingId, { decision, reviewer: reviewer.trim() });
      setFindings((prev) => prev.map((f) => (f.findingId === res.finding.findingId ? res.finding : f)));
      setStatusMsg(
        `Finding ${decision === 'approve' ? 'approved' : 'rejected'} (nothing is applied automatically). Training reuse: ${res.finding.eligibleForTrainingReuse ? 'eligible' : `not eligible (${(res.finding.trainingEligibilityReasons ?? []).join(', ')})`}.`,
      );
    } catch (err) {
      setErrorToast(parseErr(err));
    } finally {
      setSaving(false);
    }
  };

  const agents = (topology as { data?: FeastTopologyResponse['data'] } | null)?.data ?? [];
  const permitted = policy?.permittedDestinations ?? [];

  return (
    <div className="space-y-4">
      <section className="wb-panel rounded-xl border p-4" aria-labelledby="feast-topology-heading">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 id="feast-topology-heading" className="text-sm font-semibold">
              Hybrid Agent Feast, Watercooler &amp; Defensive Swarms
            </h2>
            <p className="wb-muted mt-0.5 text-xs">
              Live topology of this machine, Workstation Bridge nodes and keyed frontier teachers, routed under owner-defined policy gates.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <span className="wb-panel-alt rounded border px-2 py-1 font-mono text-[11px]">
              Distilled pairs: {topology?.distillationPairsCaptured ?? 0}
            </span>
            <button
              type="button"
              className="wb-btn text-xs"
              aria-pressed={topologyView === 'table'}
              onClick={() => setTopologyView((v) => (v === 'table' ? 'cards' : 'table'))}
            >
              {topologyView === 'table' ? 'Card View' : 'Table View'}
            </button>
            <button type="button" className="wb-btn text-xs" onClick={refreshAll} disabled={saving}>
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
          <div role="status" className="mt-3 rounded-lg border px-3 py-2 text-xs" style={OK_BADGE}>
            {statusMsg}
          </div>
        )}
        <SectionError message={sectionErrors.topology} onRetry={() => void loadTopology(true)} />

        {topology && (
          <div className="mt-3 grid gap-2 text-xs md:grid-cols-3">
            <div className="wb-panel-alt rounded-lg border p-2.5">
              <div className="font-semibold">Machines</div>
              <ul className="mt-1 space-y-1">
                {topology.machines.map((m) => (
                  <li key={m.machineId} className="flex flex-wrap items-center gap-2">
                    <span>{m.label}</span>
                    <span className="wb-muted font-mono text-[10px]">
                      {m.platform}
                      {m.hardware ? ` · ${m.hardware.hardwareClass} · ${m.hardware.gpuModel || m.hardware.gpuVendor} · ${Math.round(m.hardware.totalRamMb / 1024)} GB` : ''}
                    </span>
                    <Badge tone={m.online ? 'ok' : 'muted'}>{m.online ? 'online' : 'offline'}</Badge>
                  </li>
                ))}
              </ul>
              <div className="wb-muted mt-1 text-[10px]">
                Lobby: {topology.lobby.mode}
                {topology.lobby.mode === 'swarm' ? ` · ${topology.lobby.connected ? `${topology.lobby.nodeCount} bridge node(s)` : 'not connected'}` : ''}
                {topology.lobby.error ? ` · ${topology.lobby.error}` : ''}
              </div>
            </div>
            <div className="wb-panel-alt rounded-lg border p-2.5">
              <div className="font-semibold">Local runtimes</div>
              <ul className="mt-1 space-y-1">
                {topology.localRuntimes.map((rt) => (
                  <li key={rt.runtime} className="flex items-center gap-2">
                    <span className="font-mono">{rt.runtime}</span>
                    <Badge tone={rt.reachable ? 'ok' : 'muted'}>{rt.reachable ? `${rt.models.length} model(s)` : 'not running'}</Badge>
                  </li>
                ))}
              </ul>
            </div>
            <div className="wb-panel-alt rounded-lg border p-2.5">
              <div className="font-semibold">Frontier teachers</div>
              {topology.frontierProviders.length === 0 ? (
                <p className="wb-muted mt-1">No provider API key configured.</p>
              ) : (
                <ul className="mt-1 space-y-1">
                  {topology.frontierProviders.map((p) => (
                    <li key={p.providerId} className="flex items-center gap-2">
                      <span className="font-mono">{p.providerId}</span>
                      <Badge tone={p.online ? 'ok' : 'warn'}>{p.status}</Badge>
                    </li>
                  ))}
                </ul>
              )}
              <div className="wb-muted mt-1 text-[10px]">Probed {new Date(topology.probedAt).toLocaleTimeString()}{topology.cached ? ' (cached)' : ''}</div>
            </div>
          </div>
        )}

        {/* Agents: accessible keyboard-navigable table + cards */}
        <div className="mt-4">
          {topologyView === 'table' ? (
            <div className="overflow-x-auto rounded-lg border" style={{ borderColor: 'var(--wb-border)' }}>
              <table className="w-full text-left text-xs">
                <caption className="sr-only">Connected local and frontier agents</caption>
                <thead className="wb-panel-alt">
                  <tr>
                    <th scope="col" className="px-3 py-2 font-semibold">Agent</th>
                    <th scope="col" className="px-3 py-2 font-semibold">Tier</th>
                    <th scope="col" className="px-3 py-2 font-semibold">Provider</th>
                    <th scope="col" className="px-3 py-2 font-semibold">Model</th>
                    <th scope="col" className="px-3 py-2 font-semibold">Roles</th>
                    <th scope="col" className="px-3 py-2 font-semibold">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {agents.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="wb-muted px-3 py-4 text-center">
                        {sectionLoading.topology ? 'Probing topology…' : 'No agents online: start a local runtime (Ollama, LM Studio, Unsloth, llama.cpp) or configure a provider key.'}
                      </td>
                    </tr>
                  ) : (
                    agents.map((m) => (
                      <tr
                        key={m.machineId}
                        tabIndex={0}
                        className="border-t focus:outline-2 focus:outline-offset-[-2px]"
                        style={{ borderColor: 'var(--wb-border)' }}
                      >
                        <td className="px-3 py-2 font-medium">{m.label}</td>
                        <td className="px-3 py-2 font-mono">{m.kind === 'frontier' ? 'teacher' : 'student'}</td>
                        <td className="px-3 py-2 font-mono">{m.providerId}</td>
                        <td className="px-3 py-2 font-mono">{m.model}</td>
                        <td className="px-3 py-2">{m.roles.join(', ')}</td>
                        <td className="px-3 py-2">
                          <Badge tone={m.online ? 'ok' : 'muted'}>{m.online ? 'online' : 'offline'}</Badge>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          ) : (
            <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {agents.map((m) => (
                <li key={m.machineId} className="wb-panel-alt rounded-lg border p-3 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold">{m.label}</span>
                    <Badge tone={m.online ? 'ok' : 'muted'}>{m.online ? 'online' : 'offline'}</Badge>
                  </div>
                  <div className="wb-muted mt-1 font-mono text-[11px]">
                    {m.providerId} · {m.model}
                  </div>
                  <div className="mt-1 text-[11px]">{m.roles.join(', ')}</div>
                </li>
              ))}
            </ul>
          )}
          <Pager
            label="Agents"
            page={agentsPage}
            total={topology?.total ?? 0}
            pageSize={AGENTS_PAGE_SIZE}
            onPage={(p) => setAgentsPage(p)}
          />
        </div>
      </section>

      {/* Routing Policy & xAI Grok Picker */}
      <section className="wb-panel rounded-xl border p-4" aria-labelledby="feast-policy-heading">
        <h3 id="feast-policy-heading" className="text-sm font-semibold">
          Routing Policy &amp; Distillation Permissions
        </h3>
        <SectionError message={sectionErrors.policy} onRetry={() => void loadPolicy()} />
        {!policy ? (
          <p className="wb-muted mt-3 text-xs">{sectionLoading.policy ? 'Loading routing policy…' : 'Routing policy unavailable.'}</p>
        ) : (
          <form onSubmit={(e) => void handleSavePolicy(e)} noValidate className="mt-3 space-y-3 text-xs" aria-describedby={policyTouched && policyErrors.length ? 'feast-policy-errors' : undefined}>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
              <div className="flex flex-col gap-1">
                <span className="wb-muted text-[11px]">Workspace (pinned to the active Panel workspace)</span>
                <output className="wb-panel-alt truncate rounded border px-2 py-1.5 font-mono text-xs" title={policy.workspaceId}>
                  {policy.workspaceId}
                </output>
              </div>
              <label className="flex flex-col gap-1">
                <span className="wb-muted text-[11px]">Escalate after retries (required)</span>
                <input
                  type="number"
                  min={0}
                  max={100}
                  step={1}
                  required
                  aria-invalid={policyTouched && !Number.isInteger(policy.escalateAfterRetries)}
                  value={Number.isFinite(policy.escalateAfterRetries) ? policy.escalateAfterRetries : ''}
                  onChange={(e) => editPolicy((p) => ({ ...p, escalateAfterRetries: e.target.value === '' ? Number.NaN : Number(e.target.value) }))}
                  className="wb-panel-alt rounded border px-2 py-1.5 font-mono text-xs"
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="wb-muted text-[11px]">Remaining frontier budget ($)</span>
                <input
                  type="number"
                  min={0}
                  max={10000}
                  step="0.01"
                  required
                  value={Number.isFinite(policy.remainingBudgetUsd) ? policy.remainingBudgetUsd : ''}
                  onChange={(e) => editPolicy((p) => ({ ...p, remainingBudgetUsd: e.target.value === '' ? Number.NaN : Number(e.target.value) }))}
                  className="wb-panel-alt rounded border px-2 py-1.5 font-mono text-xs"
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="wb-muted text-[11px]">Data policy</span>
                <select
                  required
                  value={policy.dataPolicyId}
                  onChange={(e) => editPolicy((p) => ({ ...p, dataPolicyId: e.target.value }))}
                  className="wb-panel-alt rounded border px-2 py-1.5 text-xs"
                >
                  {dataPolicies.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1">
                <span className="wb-muted text-[11px]">Cost policy</span>
                <select
                  required
                  value={policy.costPolicyId}
                  onChange={(e) => editPolicy((p) => ({ ...p, costPolicyId: e.target.value }))}
                  className="wb-panel-alt rounded border px-2 py-1.5 text-xs"
                >
                  {costPolicies.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div className="grid gap-3 md:grid-cols-3">
              <label className="flex flex-col gap-1">
                <span className="wb-muted text-[11px]">Local student roles (never auto-escalate)</span>
                <select
                  multiple
                  size={5}
                  value={policy.localPrimaryRoles}
                  onChange={(e) => editPolicy((p) => ({ ...p, localPrimaryRoles: [...e.target.selectedOptions].map((o) => o.value) }))}
                  className="wb-panel-alt rounded border px-2 py-1 text-xs"
                >
                  {[...new Set([...LOCAL_ROLE_OPTIONS, ...policy.localPrimaryRoles])].map((r) => (
                    <option key={r} value={r}>
                      {r}
                    </option>
                  ))}
                </select>
              </label>

              <label className="flex flex-col gap-1">
                <span className="wb-muted text-[11px]">Frontier teacher roles</span>
                <select
                  multiple
                  size={5}
                  value={policy.frontierTeacherRoles}
                  onChange={(e) => editPolicy((p) => ({ ...p, frontierTeacherRoles: [...e.target.selectedOptions].map((o) => o.value) }))}
                  className="wb-panel-alt rounded border px-2 py-1 text-xs"
                >
                  {[...new Set([...FRONTIER_ROLE_OPTIONS, ...policy.frontierTeacherRoles])].map((r) => (
                    <option key={r} value={r}>
                      {r}
                    </option>
                  ))}
                </select>
              </label>

              <fieldset className="flex flex-col gap-1">
                <legend className="wb-muted text-[11px]">Permitted frontier destinations</legend>
                <div className="wb-panel-alt space-y-1 rounded border p-2">
                  {PROVIDER_DESTINATIONS.map((dest) => {
                    const live = topology?.frontierProviders.find((p) => p.providerId === dest.id);
                    return (
                      <label key={dest.id} className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={policy.permittedDestinations.includes(dest.id)}
                          onChange={() => editPolicy((p) => ({ ...p, permittedDestinations: toggleInList(p.permittedDestinations, dest.id) }))}
                        />
                        <span>{dest.label}</span>
                        <span className="wb-muted font-mono text-[10px]">{live ? live.status : 'no key'}</span>
                      </label>
                    );
                  })}
                </div>
                <label className="mt-1 flex items-center gap-2">
                  <span className="wb-muted text-[11px]">xAI Grok model{xaiSource ? ` (${xaiSource})` : ''}:</span>
                  <select
                    aria-label="xAI Grok model picker"
                    value={selectedXaiModel}
                    disabled={xaiModels.length === 0}
                    onChange={(e) => {
                      setSelectedXaiModel(e.target.value);
                      setPolicyDirty(true);
                    }}
                    className="wb-panel-alt rounded border px-2 py-1 font-mono text-[11px]"
                  >
                    {xaiModels.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                </label>
                {sectionErrors.xai && <p className="wb-muted text-[10px]">{sectionErrors.xai}</p>}
              </fieldset>
            </div>

            <fieldset className="wb-panel-alt flex flex-wrap gap-4 rounded border p-3">
              <legend className="sr-only">Independent permissions</legend>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={policy.allowFrontierReview}
                  onChange={(e) => editPolicy((p) => ({ ...p, allowFrontierReview: e.target.checked }))}
                />
                <span>Permit operational frontier review</span>
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={policy.allowFrontierTrainingReuse}
                  onChange={(e) => editPolicy((p) => ({ ...p, allowFrontierTrainingReuse: e.target.checked }))}
                />
                <span>Permit training reuse (independent)</span>
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={policy.allowFrontierExport}
                  onChange={(e) => editPolicy((p) => ({ ...p, allowFrontierExport: e.target.checked }))}
                />
                <span>Permit dataset export (independent)</span>
              </label>
              {policyMeta && (
                <span className="wb-muted font-mono text-[10px]">
                  effective: training={String(policyMeta.permissions.trainingReuse)} · export={String(policyMeta.permissions.export)} · spent today ${policyMeta.daySpendUsd.toFixed(2)}
                </span>
              )}
            </fieldset>

            {policyTouched && policyErrors.length > 0 && (
              <ul id="feast-policy-errors" role="alert" className="list-disc space-y-0.5 pl-5 text-[11px]" style={{ color: '#fda4af' }}>
                {policyErrors.map((m) => (
                  <li key={m}>{m}</li>
                ))}
              </ul>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <button type="submit" className="wb-btn wb-btn-primary text-xs" disabled={saving || loading}>
                {saving ? 'Saving…' : 'Save Routing Policy'}
              </button>
              {policyDirty && <span className="wb-muted text-[11px]">Unsaved changes</span>}
            </div>
          </form>
        )}
      </section>

      {/* Escalation & teacher-student distillation */}
      <section className="wb-panel rounded-xl border p-4" aria-labelledby="feast-escalate-heading">
        <h3 id="feast-escalate-heading" className="text-sm font-semibold">
          Escalate Task &amp; Distillation
        </h3>
        <div className="mt-3 grid gap-3 text-xs sm:grid-cols-2 lg:grid-cols-5">
          <label className="flex flex-col gap-1">
            <span className="wb-muted text-[11px]">Role</span>
            <select value={escalationRole} onChange={(e) => setEscalationRole(e.target.value)} className="wb-panel-alt rounded border px-2 py-1.5 text-xs">
              {allRoles.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="wb-muted text-[11px]">Preferred frontier teacher</span>
            <select value={escalationProvider} onChange={(e) => setEscalationProvider(e.target.value)} className="wb-panel-alt rounded border px-2 py-1.5 text-xs">
              <option value="">Any permitted teacher</option>
              {PROVIDER_DESTINATIONS.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.label}
                  {permitted.includes(d.id) ? '' : ' (not permitted)'}
                  {d.id === XAI && selectedXaiModel ? ` · ${selectedXaiModel}` : ''}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="wb-muted text-[11px]">Input class</span>
            <select value={escalationInputClass} onChange={(e) => setEscalationInputClass(e.target.value)} className="wb-panel-alt rounded border px-2 py-1.5 text-xs">
              {INPUT_CLASS_OPTIONS.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="wb-muted text-[11px]">Local retries so far</span>
            <input
              type="number"
              min={0}
              step={1}
              required
              value={escalationRetries}
              onChange={(e) => setEscalationRetries(e.target.value)}
              className="wb-panel-alt rounded border px-2 py-1.5 font-mono text-xs"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="wb-muted text-[11px]">Estimated cost ($)</span>
            <input
              type="number"
              min={0}
              step="0.01"
              required
              value={escalationCost}
              onChange={(e) => setEscalationCost(e.target.value)}
              className="wb-panel-alt rounded border px-2 py-1.5 font-mono text-xs"
            />
          </label>
        </div>
        <label className="mt-3 flex items-center gap-2 text-xs">
          <input type="checkbox" checked={escalationExecute} onChange={(e) => setEscalationExecute(e.target.checked)} />
          <span>Execute (send the redacted task to the teacher if every gate permits; otherwise plan only)</span>
        </label>
        {escalationExecute && (
          <div className="mt-2 grid gap-3 text-xs md:grid-cols-2">
            <label className="flex flex-col gap-1">
              <span className="wb-muted text-[11px]">Task (secrets are redacted before sending)</span>
              <textarea
                rows={4}
                maxLength={32768}
                required
                value={escalationTask}
                onChange={(e) => setEscalationTask(e.target.value)}
                className="wb-panel-alt rounded border px-2 py-1.5 text-xs"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="wb-muted text-[11px]">Rejected local attempt (optional, enables DPO pairs)</span>
              <textarea
                rows={4}
                maxLength={32768}
                value={escalationLocalAttempt}
                onChange={(e) => setEscalationLocalAttempt(e.target.value)}
                className="wb-panel-alt rounded border px-2 py-1.5 font-mono text-xs"
              />
            </label>
          </div>
        )}
        {escalationErrors.length > 0 && (
          <ul className="mt-2 list-disc pl-5 text-[11px]" style={{ color: '#fda4af' }}>
            {escalationErrors.map((m) => (
              <li key={m}>{m}</li>
            ))}
          </ul>
        )}
        <div className="mt-3">
          <button
            type="button"
            className="wb-btn text-xs"
            disabled={saving || loading || !policy || escalationErrors.length > 0}
            onClick={() => setConfirmEscalateOpen(true)}
          >
            Escalate Task
          </button>
        </div>

        {lastEscalation && (
          <div className="wb-panel-alt mt-3 space-y-2 rounded border p-2.5 text-[11px]" aria-live="polite">
            <div className="font-mono">
              action={lastEscalation.decision.action}
              {lastEscalation.decision.status ? ` (${lastEscalation.decision.status})` : ''}
              {lastEscalation.decision.providerId ? ` · ${lastEscalation.decision.providerId}` : ''}
              {lastEscalation.decision.model ? ` · model=${lastEscalation.decision.model}` : ''} · frontierCalled=
              {String(lastEscalation.decision.frontierCalled)} · trainingReuse={String(lastEscalation.decision.trainingReusePermitted)} · export=
              {String(lastEscalation.decision.exportPermitted)}
              {lastEscalation.decision.code ? ` · ${lastEscalation.decision.code}` : ''}
            </div>
            <div>{lastEscalation.decision.reason}</div>
            {lastEscalation.dispatch && (
              <>
                <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded border p-2 font-mono text-[11px]">{lastEscalation.dispatch.response}</pre>
                <fieldset className="flex flex-wrap items-end gap-2">
                  <legend className="wb-muted text-[11px]">Capture as a distillation pair (eligibility is checked by the server)</legend>
                  <label className="flex flex-col gap-1">
                    <span className="wb-muted text-[10px]">Format</span>
                    <select value={captureFormat} onChange={(e) => setCaptureFormat(e.target.value as 'sft' | 'dpo')} className="wb-panel-alt rounded border px-2 py-1 text-xs">
                      <option value="sft">SFT</option>
                      <option value="dpo" disabled={!lastEscalationHadAttempt}>
                        DPO{lastEscalationHadAttempt ? '' : ' (needs a local attempt)'}
                      </option>
                    </select>
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="wb-muted text-[10px]">Verified by</span>
                    <select value={captureMethod} onChange={(e) => setCaptureMethod(e.target.value as typeof captureMethod)} className="wb-panel-alt rounded border px-2 py-1 text-xs">
                      <option value="human-review">Human review</option>
                      <option value="tests-passed">Tests passed</option>
                      <option value="verifier">Verifier</option>
                    </select>
                  </label>
                  <label className="flex items-center gap-1.5">
                    <input type="checkbox" checked={captureVerified} onChange={(e) => setCaptureVerified(e.target.checked)} />
                    <span>I verified this outcome</span>
                  </label>
                  <button type="button" className="wb-btn text-xs" disabled={saving || loading || !captureVerified} onClick={() => void handleCapture()}>
                    Capture Pair
                  </button>
                </fieldset>
                {captureResult && <p role="status">{captureResult}</p>}
              </>
            )}
          </div>
        )}

        <div className="mt-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="text-xs font-semibold">Distillation pairs</h4>
            <label className="flex items-center gap-1.5 text-[11px]">
              <input
                type="checkbox"
                checked={includeQuarantined}
                onChange={(e) => {
                  setIncludeQuarantined(e.target.checked);
                  setPairsPage(1);
                }}
              />
              <span>Show quarantined</span>
            </label>
          </div>
          <SectionError message={sectionErrors.pairs} onRetry={() => void loadPairs()} />
          <div className="mt-2 overflow-x-auto rounded-lg border" style={{ borderColor: 'var(--wb-border)' }}>
            <table className="w-full text-left text-xs">
              <caption className="sr-only">Captured distillation pairs with live training and export eligibility</caption>
              <thead className="wb-panel-alt">
                <tr>
                  <th scope="col" className="px-3 py-2 font-semibold">Teacher</th>
                  <th scope="col" className="px-3 py-2 font-semibold">Format</th>
                  <th scope="col" className="px-3 py-2 font-semibold">Prompt</th>
                  <th scope="col" className="px-3 py-2 font-semibold">Training</th>
                  <th scope="col" className="px-3 py-2 font-semibold">Export</th>
                </tr>
              </thead>
              <tbody>
                {pairs.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="wb-muted px-3 py-4 text-center">
                      No distillation pairs captured.
                    </td>
                  </tr>
                ) : (
                  pairs.map((p) => (
                    <tr key={p.pairId} className="border-t" style={{ borderColor: 'var(--wb-border)' }}>
                      <td className="px-3 py-2 font-mono">
                        {p.providerId} / {p.modelId}
                        {p.status === 'quarantined' ? ' (quarantined)' : ''}
                      </td>
                      <td className="px-3 py-2 font-mono">{p.format}</td>
                      <td className="px-3 py-2">{p.promptPreview}</td>
                      <td className="px-3 py-2">
                        <Badge tone={p.training.eligible ? 'ok' : 'muted'}>{p.training.eligible ? 'eligible' : p.training.reasons.join(', ')}</Badge>
                      </td>
                      <td className="px-3 py-2">
                        <Badge tone={p.export.eligible ? 'ok' : 'muted'}>{p.export.eligible ? 'eligible' : p.export.reasons.join(', ')}</Badge>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
          <Pager label="Distillation pairs" page={pairsPage} total={pairsTotal} pageSize={LIST_PAGE_SIZE} onPage={setPairsPage} />
        </div>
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
      <section className="wb-panel rounded-xl border p-4" aria-labelledby="feast-redblue-heading">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 id="feast-redblue-heading" className="text-sm font-semibold">
            Defensive Red/Blue Security Posture
          </h3>
          <div className="flex flex-wrap items-start gap-2 text-xs">
            <label className="flex flex-col gap-1">
              <span className="wb-muted text-[11px]">Budget cap ($, required)</span>
              <input
                type="number"
                step="0.01"
                min={RED_BLUE_MIN_BUDGET}
                max={RED_BLUE_MAX_BUDGET}
                required
                aria-invalid={budgetTouched && !!budgetError}
                aria-describedby={budgetTouched && budgetError ? 'feast-budget-error' : undefined}
                value={budgetCapUsd}
                onChange={(e) => setBudgetCapUsd(e.target.value)}
                onBlur={() => setBudgetTouched(true)}
                className="wb-panel-alt w-24 rounded border px-2 py-1 font-mono text-xs"
              />
              {budgetTouched && budgetError && (
                <span id="feast-budget-error" className="text-[10px]" style={{ color: '#fda4af' }}>
                  {budgetError}
                </span>
              )}
            </label>
            <label className="flex flex-col gap-1">
              <span className="wb-muted text-[11px]">Reviewer</span>
              <input
                type="text"
                maxLength={200}
                value={reviewer}
                onChange={(e) => setReviewer(e.target.value)}
                className="wb-panel-alt w-32 rounded border px-2 py-1 text-xs"
              />
            </label>
            <button
              type="button"
              className="wb-btn wb-btn-primary mt-4 text-xs"
              disabled={saving || loading || !!budgetError || selectedTargets.length === 0}
              onClick={() => setConfirmSweepOpen(true)}
            >
              Trigger Red/Blue Sweep
            </button>
          </div>
        </div>

        <SectionError message={sectionErrors.targets} onRetry={() => void loadTargets()} />
        <fieldset className="mt-2 flex flex-wrap items-end gap-2 text-xs">
          <legend className="wb-muted text-[11px]">Authorized targets in the active workspace</legend>
          <label className="flex flex-col gap-1">
            <span className="wb-muted text-[10px]">Check</span>
            <select value={pickKind} onChange={(e) => setPickKind(e.target.value as RedBlueCheckKindView)} className="wb-panel-alt rounded border px-2 py-1 text-xs">
              {(targetKinds.length ? targetKinds : [{ kind: 'cbom-inventory' as const, label: 'cbom-inventory' }]).map((k) => (
                <option key={k.kind} value={k.kind}>
                  {k.label}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="wb-muted text-[10px]">Target</span>
            <select
              value={pickTarget}
              disabled={optionsForKind.length === 0}
              onChange={(e) => setPickTarget(e.target.value)}
              className="wb-panel-alt max-w-xs rounded border px-2 py-1 font-mono text-xs"
            >
              {optionsForKind.length === 0 && <option value="">No matching paths</option>}
              {optionsForKind.map((o) => (
                <option key={`${o.kind}:${o.target}`} value={o.target}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>
          <button type="button" className="wb-btn text-xs" disabled={!pickTarget} onClick={addTarget}>
            Add Target
          </button>
        </fieldset>
        {selectedTargets.length > 0 && (
          <ul className="mt-2 flex flex-wrap gap-2 text-[11px]" aria-label="Selected targets">
            {selectedTargets.map((t) => (
              <li key={t.id} className="wb-panel-alt flex items-center gap-1.5 rounded border px-2 py-0.5 font-mono">
                {t.kind}: {t.target}
                <button
                  type="button"
                  className="wb-btn px-1 py-0 text-[10px]"
                  aria-label={`Remove ${t.kind} target ${t.target}`}
                  onClick={() => setSelectedTargets((prev) => prev.filter((x) => x.id !== t.id))}
                >
                  ×
                </button>
              </li>
            ))}
          </ul>
        )}

        {lastSweep && (
          <div className="wb-panel-alt mt-3 rounded border p-2.5 text-[11px]">
            <div className="font-semibold">
              Sweep {lastSweep.sweepId} · {lastSweep.loopStatus} · ${lastSweep.spendUsd.toFixed(4)} metered
            </div>
            <ul className="mt-1 space-y-0.5">
              {lastSweep.checks.map((c) => (
                <li key={c.checkId} className="flex flex-wrap items-center gap-2">
                  <Badge tone={c.status === 'completed' ? 'ok' : c.status === 'unavailable' ? 'warn' : 'muted'}>{c.status}</Badge>
                  <span className="font-mono">
                    {c.kind}: {c.target}
                  </span>
                  <span className="wb-muted">{c.detail}</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        <SectionError message={sectionErrors.findings} onRetry={() => void loadFindings()} />
        <div className="mt-3 overflow-x-auto rounded-lg border" style={{ borderColor: 'var(--wb-border)' }}>
          <table className="w-full text-left text-xs">
            <caption className="sr-only">Red/Blue findings awaiting or after human review</caption>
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
                    {sectionLoading.findings ? 'Loading findings…' : 'No Red/Blue findings recorded yet.'}
                  </td>
                </tr>
              ) : (
                findings.map((f) => (
                  <tr key={f.findingId} className="border-t" style={{ borderColor: 'var(--wb-border)' }}>
                    <td className="px-3 py-2">
                      <span className="inline-block rounded border px-1.5 py-0.5 font-mono text-[10px] uppercase" style={severityStyle(f.severity)}>
                        {f.severity}
                      </span>
                    </td>
                    <td className="px-3 py-2 font-mono">{f.kind}</td>
                    <td className="px-3 py-2">
                      {f.summary}
                      {f.location ? <div className="wb-muted font-mono text-[10px]">{f.location}</div> : null}
                    </td>
                    <td className="px-3 py-2 text-[11px]">
                      {f.reviewState === 'pending_review' ? (
                        <div className="flex gap-1">
                          <button type="button" className="wb-btn px-2 py-0.5 text-[11px]" disabled={saving || loading} onClick={() => void handleReview(f, 'approve')}>
                            Approve
                          </button>
                          <button type="button" className="wb-btn px-2 py-0.5 text-[11px]" disabled={saving || loading} onClick={() => void handleReview(f, 'reject')}>
                            Reject
                          </button>
                        </div>
                      ) : (
                        <span className="font-mono">
                          {f.reviewState} by {f.reviewedBy} · training {f.eligibleForTrainingReuse ? 'eligible' : 'not eligible'}
                        </span>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        <Pager label="Findings" page={findingsPage} total={findingsTotal} pageSize={LIST_PAGE_SIZE} onPage={setFindingsPage} />
      </section>

      <ConfirmDialog
        open={confirmEscalateOpen}
        title={escalationExecute ? 'Confirm Feast Escalation' : 'Confirm Feast Routing Check'}
        description={`Role "${escalationRole}", teacher ${escalationProvider || 'any permitted'}${escalationProvider === XAI && selectedXaiModel ? ` (${selectedXaiModel})` : ''}, retries ${escalationRetries}, input class ${escalationInputClass}, est. $${escalationCost}. ${
          escalationExecute
            ? 'If every gate (workspace, destination, input class, data and cost policy, remaining budget) permits it, the redacted task is sent to the frontier teacher and the budget is debited.'
            : 'Plan only: no provider is called.'
        }`}
        confirmLabel={escalationExecute ? 'Escalate' : 'Evaluate'}
        busy={saving}
        onConfirm={() => void handleConfirmEscalate()}
        onCancel={() => setConfirmEscalateOpen(false)}
      />

      <ConfirmDialog
        open={confirmSweepOpen}
        title="Confirm Defensive Red/Blue Sweep"
        description={`Run ${selectedTargets.length} authorized defensive check(s) against the active workspace within a $${budgetCapUsd} cap. Checks that cannot run safely are reported as unavailable. Proposed patches are never auto-applied and always require human review.`}
        confirmLabel="Start Sweep"
        busy={saving}
        onConfirm={() => void handleConfirmSweep()}
        onCancel={() => setConfirmSweepOpen(false)}
      />
    </div>
  );
}
