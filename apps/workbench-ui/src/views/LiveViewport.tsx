// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Hand,
  Monitor,
  OctagonX,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';

interface ProxyStatus {
  active: boolean;
  listenUrl: string | null;
  activeSessions: number;
  totalIssuedSessions: number;
  revokedSessions: number;
  blockedCredentialLeaks: number;
  zeroSecretEnvVerified: boolean;
  trustedSignerConfigured: boolean;
}

interface TargetSessionSummary {
  sessionId: string;
  controllers: Array<'computer' | 'browser' | 'terminal'>;
  mode: 'native' | 'codex' | 'lite';
  targetBackend: 'local-os-sandbox' | 'docker' | 'noca-openshell';
  appAllowlist: string[];
  allowedOrigins: string[];
  status: 'active' | 'human_takeover' | 'paused_disconnected' | 'killed';
  connected: boolean;
  pausedOnDisconnect: boolean;
  grantSeq: number;
  grantActive: boolean;
  optInScreenshots: boolean;
  localSuspendedAt?: string;
  remoteAcknowledged?: boolean | 'pending' | 'unknown';
  takeoverLatencyMs?: number;
  inFlightCount: number;
  queuedCount: number;
  auditCount: number;
}

interface AuditStep {
  stepIndex: number;
  stepId: string;
  timestamp: string;
  controller: string;
  action: string;
  targetSummary: string;
  outcome: string;
  exitCode?: number | null;
  exitStatus?: string;
  receiptId?: string;
  detail?: string;
  redacted: true;
  screenshot?: { mimeType: string; imageBase64: string; maskedSensitiveFields: true };
}

interface Paginated<T> {
  data: T[];
  total: number;
  page: number;
  page_size: number;
}

const PRESET_APPS = ['VSCode', 'Terminal', 'Browser', 'Finder'] as const;
const inputClass =
  'w-full rounded-md border px-2.5 py-1.5 text-xs focus:outline-none focus:ring-2';

function extractErr(err: unknown): string {
  if (err && typeof err === 'object') {
    const e = err as { response?: { data?: { error?: string } }; message?: string };
    return e.response?.data?.error ?? e.message ?? String(err);
  }
  return String(err);
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const body = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
  if (!res.ok) {
    throw new Error(body.error ? `${body.code ? `[${body.code}] ` : ''}${body.error}` : `HTTP ${res.status}`);
  }
  return body as T;
}

export function LiveViewport() {
  const [proxyStatus, setProxyStatus] = useState<ProxyStatus | null>(null);
  const [sessions, setSessions] = useState<TargetSessionSummary[]>([]);
  const [selectedSessionId, setSelectedSessionId] = useState<string>('');
  const [auditSteps, setAuditSteps] = useState<AuditStep[]>([]);
  const [auditIdx, setAuditIdx] = useState<number>(0);
  const [loading, setLoading] = useState<boolean>(false);
  const [saving, setSaving] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState<string>('Live Viewport ready.');
  const [activeGrantId, setActiveGrantId] = useState<string>('');
  const [freshGrantInput, setFreshGrantInput] = useState<string>('');

  // Launcher form
  const [mode, setMode] = useState<'native' | 'codex' | 'lite'>('lite');
  const [targetBackend, setTargetBackend] = useState<'local-os-sandbox' | 'docker' | 'noca-openshell'>('local-os-sandbox');
  const [useComputer, setUseComputer] = useState<boolean>(true);
  const [useBrowser, setUseBrowser] = useState<boolean>(true);
  const [useTerminal, setUseTerminal] = useState<boolean>(true);
  const [appAllowlist, setAppAllowlist] = useState<string[]>(['VSCode']);
  const [newAppChip, setNewAppChip] = useState<string>('');
  const [allowedOriginsText, setAllowedOriginsText] = useState<string>('https://example.org');
  const [optInScreenshots, setOptInScreenshots] = useState<boolean>(false);

  // Focus-trapped destructive action modal
  const [receiptModalOpen, setReceiptModalOpen] = useState<boolean>(false);
  const [receiptJsonText, setReceiptJsonText] = useState<string>('');
  const [pendingActionApp, setPendingActionApp] = useState<string>('VSCode');
  const modalRef = useRef<HTMLDivElement | null>(null);

  const selectedSession = sessions.find((s) => s.sessionId === selectedSessionId) ?? sessions[0] ?? null;

  const refresh = useCallback(async (sessionIdOverride?: string) => {
    setLoading(true);
    try {
      const [statusRes, sessRes] = await Promise.all([
        fetchJson<ProxyStatus>('/api/isolation/proxy/status'),
        fetchJson<Paginated<TargetSessionSummary>>('/api/controllers/sessions?page=1&page_size=50'),
      ]);
      setProxyStatus(statusRes);
      const list = (sessRes as { data?: TargetSessionSummary[] }).data ?? [];
      setSessions(list);
      const activeId = sessionIdOverride ?? selectedSessionId ?? list[0]?.sessionId ?? '';
      if (activeId && !selectedSessionId) setSelectedSessionId(activeId);
      if (activeId) {
        const aud = await fetchJson<Paginated<AuditStep>>(
          `/api/controllers/session/${encodeURIComponent(activeId)}/audit?page=1&page_size=100`,
        );
        const steps = (aud as { data?: AuditStep[] }).data ?? [];
        setAuditSteps(steps);
        setAuditIdx((prev) => Math.min(prev, Math.max(0, steps.length - 1)));
      }
      setErrorMsg(null);
    } catch (err) {
      setErrorMsg(extractErr(err));
    } finally {
      setLoading(false);
    }
  }, [selectedSessionId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Emergency Take Over & Kill — ALWAYS enabled regardless of loading/saving/pending state.
  const triggerTakeOver = useCallback(
    async (inputSource: 'keyboard' | 'pointer') => {
      const id = selectedSession?.sessionId;
      if (!id) return;
      try {
        const res = await fetchJson<{ takeoverLatencyMs: number; cancelledQueuedCount: number; remoteAcknowledged: unknown }>(
          `/api/controllers/session/${encodeURIComponent(id)}/takeover`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ operatorId: 'operator', inputSource }),
          },
        );
        setAnnouncement(
          `Human Take Over active via ${inputSource} in ${res.takeoverLatencyMs} ms. Queued cancelled: ${res.cancelledQueuedCount}. Remote ack: ${String(res.remoteAcknowledged)}.`,
        );
        setErrorMsg(null);
        void refresh(id);
      } catch (err) {
        setErrorMsg(extractErr(err));
      }
    },
    [refresh, selectedSession?.sessionId],
  );

  const triggerKill = useCallback(
    async (inputSource: 'keyboard' | 'pointer') => {
      const id = selectedSession?.sessionId;
      if (!id) return;
      try {
        const res = await fetchJson<{ localSuspendedAt: string; remoteAcknowledged: unknown; alreadyKilled: boolean }>(
          `/api/controllers/session/${encodeURIComponent(id)}/kill`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ operatorId: 'operator', inputSource }),
          },
        );
        setAnnouncement(
          `Emergency Kill executed (${res.alreadyKilled ? 'already killed' : 'terminated'}). Local suspended: ${res.localSuspendedAt}. Remote ack: ${String(res.remoteAcknowledged)}.`,
        );
        setErrorMsg(null);
        void refresh(id);
      } catch (err) {
        setErrorMsg(extractErr(err));
      }
    },
    [refresh, selectedSession?.sessionId],
  );

  // Mandatory global Ctrl+Shift+T (or Cmd+Shift+T) keyboard shortcut for instant Human Take Over
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 't') {
        e.preventDefault();
        void triggerTakeOver('keyboard');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [triggerTakeOver]);

  // Basic focus trap for destructive-action receipt modal
  useEffect(() => {
    if (!receiptModalOpen || !modalRef.current) return;
    const node = modalRef.current;
    const focusables = node.querySelectorAll<HTMLElement>('button, textarea, input, select');
    focusables[0]?.focus();
    const onTrap = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setReceiptModalOpen(false);
        return;
      }
      if (e.key !== 'Tab' || focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    node.addEventListener('keydown', onTrap);
    return () => node.removeEventListener('keydown', onTrap);
  }, [receiptModalOpen]);

  const startSession = async () => {
    const controllers: Array<'computer' | 'browser' | 'terminal'> = [];
    if (useComputer) controllers.push('computer');
    if (useBrowser) controllers.push('browser');
    if (useTerminal) controllers.push('terminal');
    setSaving(true);
    try {
      const res = await fetchJson<{ session: TargetSessionSummary; initialGrantId: string }>(
        '/api/controllers/session/start',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            controllers,
            mode,
            targetBackend,
            appAllowlist,
            allowedOrigins: allowedOriginsText
              .split(',')
              .map((o) => o.trim())
              .filter(Boolean),
            optInScreenshots,
          }),
        },
      );
      setSelectedSessionId(res.session.sessionId);
      setActiveGrantId(res.initialGrantId);
      setAnnouncement(`Session ${res.session.sessionId} started in ${mode} mode.`);
      setErrorMsg(null);
      await refresh(res.session.sessionId);
    } catch (err) {
      setErrorMsg(extractErr(err));
    } finally {
      setSaving(false);
    }
  };

  const handBack = async () => {
    if (!selectedSession) return;
    setSaving(true);
    try {
      const fresh = freshGrantInput.trim() || `grant-${Date.now()}`;
      await fetchJson(`/api/controllers/session/${encodeURIComponent(selectedSession.sessionId)}/handback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ operatorId: 'operator', freshGrantId: fresh }),
      });
      setActiveGrantId(fresh);
      setFreshGrantInput('');
      setAnnouncement(`Handed back session ${selectedSession.sessionId} with a fresh grant.`);
      setErrorMsg(null);
      await refresh(selectedSession.sessionId);
    } catch (err) {
      setErrorMsg(extractErr(err));
    } finally {
      setSaving(false);
    }
  };

  const saveAllowlist = async () => {
    if (!selectedSession) return;
    setSaving(true);
    try {
      await fetchJson(`/api/controllers/session/${encodeURIComponent(selectedSession.sessionId)}/allowlist`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          appAllowlist,
          allowedOrigins: allowedOriginsText
            .split(',')
            .map((o) => o.trim())
            .filter(Boolean),
        }),
      });
      setAnnouncement(`Allowlist updated for ${selectedSession.sessionId}.`);
      setErrorMsg(null);
      await refresh(selectedSession.sessionId);
    } catch (err) {
      setErrorMsg(extractErr(err));
    } finally {
      setSaving(false);
    }
  };

  const deleteAudit = async () => {
    if (!selectedSession) return;
    setSaving(true);
    try {
      await fetchJson(`/api/controllers/session/${encodeURIComponent(selectedSession.sessionId)}/audit`, {
        method: 'DELETE',
      });
      setAuditSteps([]);
      setAuditIdx(0);
      setAnnouncement(`Deleted audit replay for ${selectedSession.sessionId}.`);
      setErrorMsg(null);
    } catch (err) {
      setErrorMsg(extractErr(err));
    } finally {
      setSaving(false);
    }
  };

  const dispatchDestructiveWithReceipt = async () => {
    if (!selectedSession) return;
    setSaving(true);
    try {
      const parsedReceipt = receiptJsonText.trim() ? JSON.parse(receiptJsonText) : undefined;
      await fetchJson(`/api/controllers/session/${encodeURIComponent(selectedSession.sessionId)}/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          controller: 'computer',
          action: 'delete',
          targetApp: pendingActionApp,
          grantId: activeGrantId,
          ...(parsedReceipt ? { decisionReceipt: parsedReceipt } : {}),
        }),
      });
      setReceiptModalOpen(false);
      setReceiptJsonText('');
      setAnnouncement(`Receipt-verified destructive action executed on ${pendingActionApp}.`);
      setErrorMsg(null);
      await refresh(selectedSession.sessionId);
    } catch (err) {
      setErrorMsg(extractErr(err));
    } finally {
      setSaving(false);
    }
  };

  const addAppChip = (raw: string) => {
    const val = raw.trim();
    if (!val || appAllowlist.includes(val)) return;
    setAppAllowlist((prev) => [...prev, val]);
    setNewAppChip('');
  };

  const currentStep = auditSteps[auditIdx] ?? null;

  return (
    <div className="space-y-4">
      <div className="sr-only" aria-live="polite" role="status">
        {announcement}
      </div>

      {/* Zero-Credential Proxy Status Strip */}
      <section className="wb-panel rounded-xl border p-4" aria-labelledby="noca-proxy-heading">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 id="noca-proxy-heading" className="flex items-center gap-2 text-base font-semibold">
              <Monitor size={16} aria-hidden="true" />
              Zero-Credential Isolation &amp; Live Viewport
            </h2>
            <p className="wb-muted mt-0.5 text-xs">
              Press <kbd className="rounded border px-1 py-0.5 font-mono text-[10px]">Ctrl+Shift+T</kbd> anytime for instant Human Take Over. Take Over &amp; Emergency Kill remain enabled during pending operations.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className="wb-btn" onClick={() => void triggerTakeOver('pointer')}>
              <Hand size={14} aria-hidden="true" />
              Take Over (Ctrl+Shift+T)
            </button>
            <button
              type="button"
              className="wb-btn"
              style={{ borderColor: '#ef4444', color: '#ef4444' }}
              onClick={() => void triggerKill('pointer')}
            >
              <OctagonX size={14} aria-hidden="true" />
              Emergency Kill
            </button>
            <button type="button" className="wb-btn" disabled={loading} onClick={() => void refresh()}>
              <RefreshCw size={13} className={loading ? 'animate-spin' : ''} aria-hidden="true" />
              Refresh
            </button>
          </div>
        </div>

        <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4 text-xs">
          <div className="wb-panel-alt rounded-lg border p-2.5">
            <div className="wb-muted text-[11px]">Zero-Credential Proxy</div>
            <div className="mt-0.5 font-mono font-medium">{proxyStatus?.active ? 'active' : 'standby'}</div>
          </div>
          <div className="wb-panel-alt rounded-lg border p-2.5">
            <div className="wb-muted text-[11px]">Active Sessions</div>
            <div className="mt-0.5 font-mono font-medium">{proxyStatus?.activeSessions ?? 0}</div>
          </div>
          <div className="wb-panel-alt rounded-lg border p-2.5">
            <div className="wb-muted text-[11px]">Blocked Credential Leaks</div>
            <div className="mt-0.5 font-mono font-medium">{proxyStatus?.blockedCredentialLeaks ?? 0}</div>
          </div>
          <div className="wb-panel-alt rounded-lg border p-2.5">
            <div className="wb-muted text-[11px]">Trusted Signer</div>
            <div className="mt-0.5 font-mono font-medium">
              {proxyStatus?.trustedSignerConfigured ? 'configured' : 'missing'}
            </div>
          </div>
        </div>

        {errorMsg && (
          <div role="alert" className="mt-3 rounded-lg border px-3 py-2 text-xs" style={{ borderColor: '#ef4444', color: '#ef4444' }}>
            {errorMsg}
          </div>
        )}
      </section>

      {/* Session Launcher & Allowlist Controls */}
      <section className="wb-panel rounded-xl border p-4" aria-labelledby="noca-launch-heading">
        <h3 id="noca-launch-heading" className="text-sm font-semibold">Start Isolated Controller Session</h3>
        <div className="mt-3 grid gap-3 sm:grid-cols-3">
          <label className="flex flex-col gap-1 text-xs">
            <span className="wb-muted text-[11px]">Execution Mode</span>
            <select className={inputClass} value={mode} onChange={(e) => setMode(e.target.value as 'native' | 'codex' | 'lite')}>
              <option value="lite">Lite (step confirmation)</option>
              <option value="codex">Codex (code/terminal focused)</option>
              <option value="native">Native (policy-autonomous)</option>
            </select>
          </label>
          <label className="flex flex-col gap-1 text-xs">
            <span className="wb-muted text-[11px]">Target Backend</span>
            <select
              className={inputClass}
              value={targetBackend}
              onChange={(e) => setTargetBackend(e.target.value as 'local-os-sandbox' | 'docker' | 'noca-openshell')}
            >
              <option value="local-os-sandbox">Local OS Sandbox</option>
              <option value="docker">Docker (rootless)</option>
              <option value="noca-openshell">NVIDIA NOCA / OpenShell</option>
            </select>
          </label>
          <div className="flex flex-col gap-1 text-xs">
            <span className="wb-muted text-[11px]">Enabled Controllers</span>
            <div className="flex flex-wrap items-center gap-3 pt-1">
              <label className="flex items-center gap-1"><input type="checkbox" checked={useComputer} onChange={(e) => setUseComputer(e.target.checked)} /> Computer</label>
              <label className="flex items-center gap-1"><input type="checkbox" checked={useBrowser} onChange={(e) => setUseBrowser(e.target.checked)} /> Browser</label>
              <label className="flex items-center gap-1"><input type="checkbox" checked={useTerminal} onChange={(e) => setUseTerminal(e.target.checked)} /> Terminal</label>
            </div>
          </div>
        </div>

        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <div className="text-xs">
            <span className="wb-muted text-[11px]">App / Window Allowlist</span>
            <div className="mt-1 flex flex-wrap gap-1.5">
              {appAllowlist.map((app) => (
                <span key={app} className="inline-flex items-center gap-1 rounded border px-2 py-0.5 font-mono text-[11px]">
                  {app}
                  <button
                    type="button"
                    aria-label={`Remove ${app}`}
                    onClick={() => setAppAllowlist((prev) => prev.filter((a) => a !== app))}
                  >
                    <X size={11} aria-hidden="true" />
                  </button>
                </span>
              ))}
            </div>
            <div className="mt-2 flex gap-1.5">
              <input
                className={inputClass}
                placeholder="Add app name…"
                value={newAppChip}
                onChange={(e) => setNewAppChip(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addAppChip(newAppChip);
                  }
                }}
              />
              <button type="button" className="wb-btn" onClick={() => addAppChip(newAppChip)}>
                <Plus size={12} aria-hidden="true" /> Add
              </button>
            </div>
            <div className="mt-1.5 flex flex-wrap gap-1">
              {PRESET_APPS.filter((p) => !appAllowlist.includes(p)).map((preset) => (
                <button key={preset} type="button" className="wb-muted rounded border px-1.5 py-0.5 text-[10px]" onClick={() => addAppChip(preset)}>
                  + {preset}
                </button>
              ))}
            </div>
          </div>
          <label className="flex flex-col gap-1 text-xs">
            <span className="wb-muted text-[11px]">Allowed Browser Origins (comma-separated)</span>
            <input className={inputClass} value={allowedOriginsText} onChange={(e) => setAllowedOriginsText(e.target.value)} />
            <label className="mt-2 flex items-center gap-1.5 text-xs">
              <input type="checkbox" checked={optInScreenshots} onChange={(e) => setOptInScreenshots(e.target.checked)} />
              Opt-in screenshots in audit replay (Off by default — minimal redacted metadata only)
            </label>
          </label>
        </div>

        <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
          {selectedSession && (
            <>
              <input
                className="w-44 rounded-md border px-2 py-1 text-xs font-mono"
                placeholder="Fresh grant ID for handback"
                value={freshGrantInput}
                onChange={(e) => setFreshGrantInput(e.target.value)}
              />
              <button type="button" className="wb-btn" disabled={saving || loading} onClick={() => void saveAllowlist()}>
                Save Allowlist
              </button>
              <button type="button" className="wb-btn" disabled={saving || loading} onClick={() => void handBack()}>
                Hand Back
              </button>
              <button type="button" className="wb-btn" onClick={() => setReceiptModalOpen(true)}>
                <ShieldCheck size={13} aria-hidden="true" />
                Receipt Action
              </button>
            </>
          )}
          <button type="button" className="wb-btn wb-btn-accent" disabled={saving || loading} onClick={() => void startSession()}>
            Start Session
          </button>
        </div>
      </section>

      {/* Active Sessions & Read-Only Audit Replay Stepper */}
      <section className="wb-panel rounded-xl border p-4" aria-labelledby="noca-audit-heading">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 id="noca-audit-heading" className="text-sm font-semibold">
            Sessions &amp; Read-Only Audit Replay ({auditSteps.length} steps)
          </h3>
          {selectedSession && (
            <button type="button" className="wb-btn" disabled={saving || loading} onClick={() => void deleteAudit()}>
              <Trash2 size={12} aria-hidden="true" />
              Delete Audit Replay
            </button>
          )}
        </div>

        {sessions.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {sessions.map((s) => (
              <button
                key={s.sessionId}
                type="button"
                className="wb-btn text-[11px]"
                aria-pressed={s.sessionId === selectedSession?.sessionId}
                onClick={() => {
                  setSelectedSessionId(s.sessionId);
                  void refresh(s.sessionId);
                }}
              >
                <span className="font-mono">{s.sessionId}</span> · {s.status} · {s.mode}
              </button>
            ))}
          </div>
        )}

        {currentStep ? (
          <div
            className="wb-panel-alt mt-3 rounded-lg border p-3 text-xs outline-none focus:ring-2"
            tabIndex={0}
            aria-label="Audit replay timeline stepper"
            onKeyDown={(e) => {
              if (e.key === 'ArrowLeft') setAuditIdx((i) => Math.max(0, i - 1));
              if (e.key === 'ArrowRight') setAuditIdx((i) => Math.min(auditSteps.length - 1, i + 1));
            }}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono">
                Step {auditIdx + 1} / {auditSteps.length} · #{currentStep.stepIndex} · {currentStep.controller}.{currentStep.action}
              </span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  className="wb-btn"
                  disabled={auditIdx <= 0}
                  onClick={() => setAuditIdx((i) => Math.max(0, i - 1))}
                  aria-label="Previous audit step"
                >
                  <ChevronLeft size={13} aria-hidden="true" /> Prev
                </button>
                <button
                  type="button"
                  className="wb-btn"
                  disabled={auditIdx >= auditSteps.length - 1}
                  onClick={() => setAuditIdx((i) => Math.min(auditSteps.length - 1, i + 1))}
                  aria-label="Next audit step"
                >
                  Next <ChevronRight size={13} aria-hidden="true" />
                </button>
              </div>
            </div>
            <div className="mt-2 space-y-1 font-mono text-[11px]">
              <div>Outcome: <strong>{currentStep.outcome}</strong> · Target: {currentStep.targetSummary}</div>
              {currentStep.exitStatus && <div>Exit: {currentStep.exitStatus} (code {String(currentStep.exitCode)})</div>}
              {currentStep.receiptId && <div>Receipt: {currentStep.receiptId}</div>}
              {currentStep.detail && <div className="wb-muted">{currentStep.detail}</div>}
              <div className="wb-muted">Redacted read-only replay (zero actions re-dispatched) · Screenshot: {currentStep.screenshot ? 'masked (opt-in)' : 'omitted (default)'}</div>
            </div>
          </div>
        ) : (
          <p className="wb-muted mt-3 text-xs">No audit events recorded yet for the selected session.</p>
        )}
      </section>

      {/* Focus-trapped destructive action approval modal */}
      {receiptModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="receipt-modal-title"
        >
          <div ref={modalRef} className="wb-panel w-full max-w-md rounded-xl border p-5 space-y-3">
            <h4 id="receipt-modal-title" className="text-sm font-semibold">
              Approve Destructive Computer Action (DecisionReceipt Required)
            </h4>
            <label className="flex flex-col gap-1 text-xs">
              <span className="wb-muted text-[11px]">Target App</span>
              <input className={inputClass} value={pendingActionApp} onChange={(e) => setPendingActionApp(e.target.value)} />
            </label>
            <label className="flex flex-col gap-1 text-xs">
              <span className="wb-muted text-[11px]">Signed DecisionReceipt JSON</span>
              <textarea
                className={`${inputClass} min-h-[100px] font-mono`}
                placeholder='{"payload":{...},"signer":{...},"signature":"..."}'
                value={receiptJsonText}
                onChange={(e) => setReceiptJsonText(e.target.value)}
              />
            </label>
            <div className="flex justify-end gap-2">
              <button type="button" className="wb-btn" onClick={() => setReceiptModalOpen(false)}>Cancel</button>
              <button type="button" className="wb-btn wb-btn-accent" disabled={saving || loading} onClick={() => void dispatchDestructiveWithReceipt()}>
                Submit Verified Action
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
