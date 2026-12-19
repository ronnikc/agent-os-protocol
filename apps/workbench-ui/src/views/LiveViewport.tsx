// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import {
  ChevronLeft,
  ChevronRight,
  ChevronsRight,
  Hand,
  Monitor,
  OctagonX,
  Plus,
  RefreshCw,
  Send,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import {
  confirmControllerAction,
  deleteControllerAudit,
  describeApiError,
  dispatchControllerAction,
  getControllerAudit,
  getIsolationProxyStatus,
  handBackControllerSession,
  startControllerSession,
  updateControllerAllowlist,
  type ApiError,
  type ControllerActionInput,
  type ControllerAuditStep,
  type ControllerKind,
  type ExecutionMode,
  type IsolationProxyStatus,
  type LiteConfirmation,
  type TargetBackend,
  type TargetSessionView,
  OPERATOR_REQUIRED_CODE,
} from '../api';
import { OperatorPairingNotice, useOperatorStatus } from '../isolation/OperatorPairing';
import {
  TAKEOVER_ALT_SHORTCUT,
  TAKEOVER_SHORTCUT,
  isLiveSession,
  useIsolationControl,
  useModalLayer,
} from '../isolation/IsolationControl';

const AUDIT_PAGE_SIZE = 25;
const PRESET_APPS = ['VSCode', 'Terminal', 'Browser', 'Finder'] as const;
const RECEIPT_CODES = new Set([
  'COMPUTER_MUTATION_RECEIPT_REQUIRED',
  'BROWSER_MUTATION_RECEIPT_REQUIRED',
  'TERMINAL_RECEIPT_REQUIRED',
]);
const MODE_LABELS: Record<ExecutionMode, string> = {
  lite: 'Lite (step-by-step confirmation)',
  codex: 'Codex (code / terminal focused)',
  native: 'Native (policy-autonomous)',
};
const BACKEND_LABELS: Record<TargetBackend, string> = {
  'local-os-sandbox': 'Local OS Sandbox',
  docker: 'Docker (rootless)',
  'noca-openshell': 'NVIDIA NOCA / OpenShell',
};
const ACTIONS_BY_CONTROLLER: Record<ControllerKind, readonly string[]> = {
  terminal: ['exec'],
  browser: ['navigate', 'click', 'type', 'select', 'assert', 'screenshot'],
  computer: ['inspect_tree', 'screenshot', 'focus', 'click', 'type', 'shortcut', 'submit', 'delete'],
};
const inputClass = 'wb-input w-full';
const OPERATOR_HINT_ID = 'operator-pairing-notice';
const OPERATOR_HINT = 'Needs a paired operator browser: open the pairing link printed in the Panel terminal.';

type ActionBase = Omit<ControllerActionInput, 'grantId' | 'decisionReceipt' | 'confirmationId'>;

type Approval =
  | { kind: 'lite'; sessionId: string; base: ActionBase; extras: Partial<ControllerActionInput>; confirmation: LiteConfirmation }
  | {
      kind: 'receipt';
      sessionId: string;
      base: ActionBase;
      extras: Partial<ControllerActionInput>;
      code: string;
      message: string;
      actionSummary: string | null;
      termsDigest: string | null;
    };

interface AuditView {
  sessionId: string;
  page: number;
  pageSize: number;
  total: number;
  steps: ControllerAuditStep[];
  idx: number;
}

function isHttpsOrigin(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && u.origin === value.replace(/\/$/, '');
  } catch {
    return false;
  }
}

function errorData(err: unknown): Record<string, unknown> {
  return ((err as ApiError)?.response?.data ?? {}) as Record<string, unknown>;
}

function remoteAckLabel(v: TargetSessionView['remoteAcknowledged']): string {
  switch (v) {
    case 'acknowledged':
      return 'acknowledged';
    case 'not_applicable':
      return 'not applicable (local backend)';
    case 'pending':
      return 'pending — not yet confirmed';
    case 'failed':
      return 'failed — not confirmed';
    default:
      return 'unknown — not confirmed';
  }
}

function statusClass(status: TargetSessionView['status']): string {
  if (status === 'killed') return 'wb-text-danger';
  if (status === 'active') return 'wb-text-success';
  return 'wb-text-warn';
}

function stepDescription(step: ControllerAuditStep, n: number, total: number): string {
  const when = Number.isFinite(Date.parse(step.at)) ? new Date(step.at).toLocaleString() : step.at;
  return `Step ${n} of ${total}: ${step.controller} ${step.action} — outcome ${step.outcome}`
    + `${step.inputSource ? ` (input: ${step.inputSource})` : ''} at ${when}. ${step.summary || 'No summary recorded.'}`;
}

/** Chip editor used for app allowlists and https origins. */
function ChipEditor({
  id,
  label,
  values,
  onChange,
  placeholder,
  presets,
  validate,
  disabled,
}: {
  id: string;
  label: string;
  values: string[];
  onChange: (next: string[]) => void;
  placeholder: string;
  presets?: readonly string[];
  validate?: (value: string) => string | null;
  disabled?: boolean;
}) {
  const [draft, setDraft] = useState('');
  const [hint, setHint] = useState<string | null>(null);
  const add = (raw: string) => {
    const val = raw.trim();
    if (!val) return;
    const problem = validate?.(val) ?? null;
    if (problem) {
      setHint(problem);
      return;
    }
    setHint(null);
    if (!values.includes(val)) onChange([...values, val]);
    setDraft('');
  };
  return (
    <div className="text-xs">
      <label htmlFor={id} className="wb-muted text-[11px]">{label}</label>
      <ul className="mt-1 flex min-h-[1.5rem] flex-wrap gap-1.5" aria-label={`${label} entries`}>
        {values.length === 0 && <li className="wb-muted text-[11px]">None</li>}
        {values.map((v) => (
          <li key={v} className="wb-chip">
            {v}
            <button type="button" aria-label={`Remove ${v}`} disabled={disabled} onClick={() => onChange(values.filter((x) => x !== v))}>
              <X size={11} aria-hidden="true" />
            </button>
          </li>
        ))}
      </ul>
      <div className="mt-1.5 flex gap-1.5">
        <input
          id={id}
          className={inputClass}
          placeholder={placeholder}
          value={draft}
          disabled={disabled}
          aria-describedby={hint ? `${id}-hint` : undefined}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              add(draft);
            }
          }}
        />
        <button type="button" className="wb-btn" disabled={disabled} onClick={() => add(draft)}>
          <Plus size={12} aria-hidden="true" /> Add
        </button>
      </div>
      {hint && (
        <p id={`${id}-hint`} className="wb-text-danger mt-1 text-[11px]">{hint}</p>
      )}
      {presets && (
        <div className="mt-1.5 flex flex-wrap gap-1">
          {presets.filter((p) => !values.includes(p)).map((p) => (
            <button key={p} type="button" className="wb-btn px-1.5 py-0.5 text-[10px]" disabled={disabled} onClick={() => add(p)}>
              + {p}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

const FOCUSABLE =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Focus-trapped approval dialog rendered in a portal (outside the inert app
 * region). Focusables are recomputed on every Tab so disabled buttons never let
 * focus escape, and focus returns to the opener on close.
 */
function ApprovalDialog({
  titleId,
  descId,
  title,
  onCancel,
  fallbackFocusId,
  openerRef,
  children,
}: {
  titleId: string;
  descId: string;
  title: string;
  onCancel: () => void;
  /** Focused on close when the opener is gone or disabled (e.g. after a kill). */
  fallbackFocusId: string;
  /** Element that started the flow, captured before any button was disabled. */
  openerRef: React.MutableRefObject<HTMLElement | null>;
  children: React.ReactNode;
}) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalLayer(true);

  useEffect(() => {
    const opener = openerRef.current ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    const node = dialogRef.current;
    const first = node?.querySelector<HTMLElement>('[data-autofocus]') ?? node?.querySelector<HTMLElement>(FOCUSABLE);
    (first ?? node)?.focus();
    return () => {
      // Wait for the background to leave `inert` before restoring focus.
      let tries = 0;
      const restore = () => {
        const current = document.activeElement;
        // The user deliberately moved focus outside (e.g. the emergency bar): leave it there.
        if (current instanceof HTMLElement && current !== document.body && current.isConnected) return;
        const usable = opener && opener.isConnected && !(opener as HTMLButtonElement).disabled ? opener : null;
        const target = usable ?? document.getElementById(fallbackFocusId);
        if (!target) return;
        target.focus();
        if (document.activeElement !== target && tries++ < 10) window.requestAnimationFrame(restore);
      };
      window.requestAnimationFrame(restore);
    };
  }, [fallbackFocusId, openerRef]);

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onCancel();
      return;
    }
    if (e.key !== 'Tab' || !dialogRef.current) return;
    const focusables = Array.from(dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
      (el) => el.getClientRects().length > 0,
    );
    if (focusables.length === 0) {
      e.preventDefault();
      dialogRef.current.focus();
      return;
    }
    const firstEl = focusables[0];
    const lastEl = focusables[focusables.length - 1];
    const active = document.activeElement;
    const inside = active instanceof Node && dialogRef.current.contains(active);
    if (e.shiftKey) {
      if (!inside || active === firstEl || active === dialogRef.current) {
        e.preventDefault();
        lastEl.focus();
      }
    } else if (!inside || active === lastEl) {
      e.preventDefault();
      firstEl.focus();
    }
  };

  return createPortal(
    <div className="wb-modal-backdrop">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        tabIndex={-1}
        className="wb-panel w-full max-w-lg space-y-3 rounded-xl border p-5 outline-none"
        onKeyDown={onKeyDown}
      >
        <h4 id={titleId} className="text-sm font-semibold">{title}</h4>
        {children}
      </div>
    </div>,
    document.body,
  );
}

export function LiveViewport({ trustedSignerConfigured }: { trustedSignerConfigured?: boolean }) {
  const {
    sessions,
    connection,
    lastSyncedAt,
    lastSyncError,
    initialLoading,
    pendingEmergency,
    refresh,
    takeOverAll,
    takeOver,
    kill,
    applySession,
    hasGrant,
    getGrant,
    setGrant,
    dropGrant,
    announce,
  } = useIsolationControl();

  const [proxyStatus, setProxyStatus] = useState<IsolationProxyStatus | null>(null);
  const [proxyError, setProxyError] = useState<string | null>(null);
  const [selectedSessionId, setSelectedSessionId] = useState<string>('');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [showAllKilled, setShowAllKilled] = useState(false);
  // Human-presence factor: Start / Confirm / Hand Back / allowlist widening / audit delete need it;
  // Take Over and Emergency Kill never do.
  const { paired: operatorPaired, refresh: refreshOperator } = useOperatorStatus();
  const operatorReady = operatorPaired === true;
  /** Prefix a failure with pairing guidance when the server refused for lack of the operator factor. */
  const failureText = (label: string, err: unknown): string => {
    if ((err as ApiError)?.code === OPERATOR_REQUIRED_CODE) {
      void refreshOperator();
      return `${label} needs the human operator: pair this browser with the link printed in the Panel terminal. (${describeApiError(err)})`;
    }
    return `${label} failed: ${describeApiError(err)}`;
  };

  // Launcher form (separate from the selected session's allowlist editor)
  const [mode, setMode] = useState<ExecutionMode>('lite');
  const [targetBackend, setTargetBackend] = useState<TargetBackend>('local-os-sandbox');
  const [controllers, setControllers] = useState<Record<ControllerKind, boolean>>({
    computer: false,
    browser: true,
    terminal: true,
  });
  const [launchApps, setLaunchApps] = useState<string[]>([]);
  const [launchOrigins, setLaunchOrigins] = useState<string[]>(['https://example.org']);
  const [terminalRoot, setTerminalRoot] = useState('');
  const [launchAttempted, setLaunchAttempted] = useState(false);

  // Selected session allowlist editor
  const [allowEdit, setAllowEdit] = useState<{ sessionId: string; apps: string[]; origins: string[]; dirty: boolean } | null>(null);

  // Action dispatcher
  const [actController, setActController] = useState<ControllerKind>('terminal');
  const [actAction, setActAction] = useState('exec');
  const [actFields, setActFields] = useState({ target: '', selector: '', text: '', shortcut: '', url: '', command: '', args: '' });
  const [lastResult, setLastResult] = useState<string | null>(null);

  // Approval modal + receipt input
  const [approval, setApproval] = useState<Approval | null>(null);
  const [receiptJsonText, setReceiptJsonText] = useState('');
  const [approvalError, setApprovalError] = useState<string | null>(null);
  const approvalOpenerRef = useRef<HTMLElement | null>(null);

  // Audit replay
  const [audit, setAudit] = useState<AuditView | null>(null);
  const [auditLoading, setAuditLoading] = useState(false);
  const [auditError, setAuditError] = useState<string | null>(null);
  const auditSeqRef = useRef(0);
  const auditAbortRef = useRef<AbortController | null>(null);

  // Initial selection: first live session, else first session ('' never blocks the fallback).
  const selectedSession = useMemo(
    () =>
      sessions.find((s) => s.sessionId === selectedSessionId)
      ?? sessions.find(isLiveSession)
      ?? sessions[0]
      ?? null,
    [sessions, selectedSessionId],
  );
  const selectedId = selectedSession?.sessionId ?? '';
  useEffect(() => {
    if (selectedId && selectedId !== selectedSessionId) setSelectedSessionId(selectedId);
  }, [selectedId, selectedSessionId]);

  const loadProxyStatus = useCallback(async () => {
    try {
      setProxyStatus(await getIsolationProxyStatus());
      setProxyError(null);
    } catch (err) {
      setProxyError(describeApiError(err));
    }
  }, []);

  useEffect(() => {
    void loadProxyStatus();
    const timer = window.setInterval(() => void loadProxyStatus(), 10_000);
    return () => window.clearInterval(timer);
  }, [loadProxyStatus]);

  // ---- Audit replay (newest page by default) --------------------------------
  const loadAudit = useCallback(
    async (sessionId: string, page: number | 'newest', focus: 'first' | 'last' = 'last') => {
      auditAbortRef.current?.abort();
      const ctrl = new AbortController();
      auditAbortRef.current = ctrl;
      const seq = ++auditSeqRef.current;
      setAuditLoading(true);
      try {
        let res = await getControllerAudit(sessionId, page === 'newest' ? 1 : page, AUDIT_PAGE_SIZE, ctrl.signal);
        if (page === 'newest') {
          const last = Math.max(1, Math.ceil(res.total / res.page_size));
          if (last !== res.page) res = await getControllerAudit(sessionId, last, AUDIT_PAGE_SIZE, ctrl.signal);
        }
        if (seq !== auditSeqRef.current) return;
        setAudit({
          sessionId,
          page: res.page,
          pageSize: res.page_size,
          total: res.total,
          steps: res.data,
          idx: focus === 'first' ? 0 : Math.max(0, res.data.length - 1),
        });
        setAuditError(null);
      } catch (err) {
        if (seq !== auditSeqRef.current || ctrl.signal.aborted) return;
        setAuditError(describeApiError(err));
      } finally {
        if (seq === auditSeqRef.current) setAuditLoading(false);
      }
    },
    [],
  );

  useEffect(() => () => auditAbortRef.current?.abort(), []);

  // Load the newest audit page when the selection changes, and follow new steps
  // while the user is viewing the newest step.
  const auditFollowRef = useRef(true);
  const selectedUpdatedAt = selectedSession?.updatedAt;
  useEffect(() => {
    if (!selectedId) {
      setAudit(null);
      return;
    }
    if (audit?.sessionId !== selectedId) {
      auditFollowRef.current = true;
      void loadAudit(selectedId, 'newest');
    } else if (auditFollowRef.current) {
      void loadAudit(selectedId, 'newest');
    }
    // Re-run on selection change and on every server-side update of the session.
  }, [selectedId, selectedUpdatedAt, loadAudit]);

  const auditLastPage = audit ? Math.max(1, Math.ceil(audit.total / audit.pageSize)) : 1;
  useEffect(() => {
    if (!audit) return;
    auditFollowRef.current = audit.page === auditLastPage && audit.idx === Math.max(0, audit.steps.length - 1);
  }, [audit, auditLastPage]);

  const stepTo = (delta: number) => {
    if (!audit || !selectedId) return;
    const next = audit.idx + delta;
    if (next < 0) {
      if (audit.page > 1) void loadAudit(selectedId, audit.page - 1, 'last');
      return;
    }
    if (next >= audit.steps.length) {
      if (audit.page < auditLastPage) void loadAudit(selectedId, audit.page + 1, 'first');
      return;
    }
    setAudit({ ...audit, idx: next });
  };

  // ---- Allowlist editor bound to the SELECTED session ------------------------
  useEffect(() => {
    if (!selectedSession) {
      setAllowEdit(null);
      return;
    }
    setAllowEdit((prev) => {
      if (prev && prev.sessionId === selectedSession.sessionId && prev.dirty) return prev;
      return {
        sessionId: selectedSession.sessionId,
        apps: [...selectedSession.appAllowlist],
        origins: [...selectedSession.allowedOrigins],
        dirty: false,
      };
    });
  }, [selectedSession]);

  // ---- Keep the action form within the selected session's controllers ------
  useEffect(() => {
    if (!selectedSession || selectedSession.controllers.length === 0) return;
    if (!selectedSession.controllers.includes(actController)) {
      const c = selectedSession.controllers[0];
      setActController(c);
      setActAction(ACTIONS_BY_CONTROLLER[c][0]);
    }
  }, [selectedSession, actController]);

  // ---- Cancel a pending approval if its session is taken over / killed ------
  const approvalSession = approval ? sessions.find((s) => s.sessionId === approval.sessionId) : undefined;
  useEffect(() => {
    if (!approval) return;
    const pending = pendingEmergency.get(approval.sessionId);
    if (pending || (approvalSession && approvalSession.status !== 'active')) {
      setApproval(null);
      setReceiptJsonText('');
      announce(
        `Pending approval for ${approval.sessionId} cancelled: session is ${pending ? `${pending} pending` : approvalSession?.status}. Queued step discarded.`,
      );
    }
  }, [approval, approvalSession, pendingEmergency, announce]);

  // ---- Launcher --------------------------------------------------------------
  const selectedControllers = (Object.keys(controllers) as ControllerKind[]).filter((c) => controllers[c]);
  const launchErrors: string[] = [];
  if (selectedControllers.length === 0) launchErrors.push('Select at least one controller.');
  if (controllers.computer && launchApps.length === 0) launchErrors.push('The Computer controller needs at least one allowlisted app/window.');
  if (controllers.browser && launchOrigins.length === 0) launchErrors.push('The Browser controller needs at least one allowed https origin.');
  if (launchOrigins.some((o) => !isHttpsOrigin(o))) launchErrors.push('Allowed origins must be https origins (e.g. https://example.org).');

  const startSession = async () => {
    setLaunchAttempted(true);
    if (launchErrors.length > 0) return;
    setSaving(true);
    try {
      const res = await startControllerSession({
        controllers: selectedControllers,
        mode,
        targetBackend,
        appAllowlist: launchApps,
        ...(controllers.browser || launchOrigins.length ? { allowedOrigins: launchOrigins } : {}),
        ...(terminalRoot.trim() ? { terminalRoot: terminalRoot.trim() } : {}),
      });
      if (res.grantId) setGrant(res.session.sessionId, res.grantId);
      applySession(res.session);
      setSelectedSessionId(res.session.sessionId);
      setLaunchAttempted(false);
      announce(`Session ${res.session.sessionId} started in ${MODE_LABELS[res.session.mode]} mode on ${BACKEND_LABELS[res.session.targetBackend]}.`);
      setErrorMsg(null);
    } catch (err) {
      const code = (err as ApiError).code;
      if (code === 'CONTROLLER_BACKEND_UNAVAILABLE') {
        setErrorMsg(`${BACKEND_LABELS[targetBackend]} is not available on this Panel: ${describeApiError(err)}`);
      } else if (code === 'COMPUTER_DRIVER_UNAVAILABLE') {
        setErrorMsg(`Computer controller unavailable (no OS driver configured): ${describeApiError(err)}`);
      } else {
        setErrorMsg(failureText('Start Session', err));
      }
    } finally {
      setSaving(false);
    }
  };

  // ---- Hand Back (server mints the fresh grant) ------------------------------
  const handBack = async () => {
    if (!selectedSession) return;
    const id = selectedSession.sessionId;
    setSaving(true);
    try {
      const res = await handBackControllerSession(id);
      if (res.grantId) setGrant(id, res.grantId);
      applySession(res.session);
      announce(`Handed back session ${id}; the Panel issued a fresh grant. Automation resumes under the new grant only.`);
      setErrorMsg(null);
    } catch (err) {
      setErrorMsg(failureText('Hand Back', err));
    } finally {
      setSaving(false);
    }
  };

  // ---- Allowlist save ----------------------------------------------------------
  const allowErrors: string[] = [];
  if (allowEdit && selectedSession) {
    if (selectedSession.controllers.includes('computer') && allowEdit.apps.length === 0) allowErrors.push('Computer sessions need at least one allowlisted app/window.');
    if (selectedSession.controllers.includes('browser') && allowEdit.origins.length === 0) allowErrors.push('Browser sessions need at least one allowed https origin.');
    if (allowEdit.origins.some((o) => !isHttpsOrigin(o))) allowErrors.push('Allowed origins must be https origins.');
  }
  // Narrowing (only removing entries) reduces privilege and needs no operator; adding anything does.
  const allowWidens = !!(allowEdit && selectedSession) && (
    allowEdit.apps.some((a) => !selectedSession.appAllowlist.some((c) => c.toLowerCase() === a.trim().toLowerCase()))
    || allowEdit.origins.some((o) => !selectedSession.allowedOrigins.includes(o.trim()))
  );
  const saveAllowlist = async () => {
    if (!selectedSession || !allowEdit || allowEdit.sessionId !== selectedSession.sessionId || allowErrors.length) return;
    setSaving(true);
    try {
      const res = await updateControllerAllowlist(selectedSession.sessionId, {
        appAllowlist: allowEdit.apps,
        allowedOrigins: allowEdit.origins,
      });
      if (res?.session) applySession(res.session);
      setAllowEdit({
        sessionId: selectedSession.sessionId,
        apps: [...(res?.session?.appAllowlist ?? allowEdit.apps)],
        origins: [...(res?.session?.allowedOrigins ?? allowEdit.origins)],
        dirty: false,
      });
      announce(`Allowlist saved for session ${selectedSession.sessionId}.`);
      setErrorMsg(null);
    } catch (err) {
      setErrorMsg(failureText('Save Allowlist', err));
    } finally {
      setSaving(false);
    }
  };

  const deleteAudit = async () => {
    if (!selectedSession) return;
    setSaving(true);
    try {
      const res = await deleteControllerAudit(selectedSession.sessionId);
      announce(`Deleted ${res?.deleted ?? 0} audit replay step(s) for ${selectedSession.sessionId}.`);
      setErrorMsg(null);
      void loadAudit(selectedSession.sessionId, 'newest');
    } catch (err) {
      setErrorMsg(failureText('Delete audit', err));
    } finally {
      setSaving(false);
    }
  };

  // ---- Action dispatch with Lite confirmation & receipt flows ---------------
  const buildAction = (): ActionBase => {
    const base: ActionBase = { controller: actController, action: actAction };
    const f = actFields;
    if (actController === 'terminal') {
      return { ...base, command: f.command.trim(), args: f.args.trim() ? f.args.trim().split(/\s+/) : [] };
    }
    if (actController === 'browser') {
      return {
        ...base,
        ...(f.url.trim() ? { url: f.url.trim() } : {}),
        ...(f.selector.trim() ? { selector: f.selector.trim() } : {}),
        ...(f.text ? { text: f.text } : {}),
      };
    }
    return {
      ...base,
      ...(f.target.trim() ? { target: f.target.trim() } : {}),
      ...(f.text ? { text: f.text } : {}),
      ...(f.shortcut.trim() ? { shortcut: f.shortcut.trim() } : {}),
    };
  };

  const actionErrors: string[] = [];
  if (actController === 'terminal' && !actFields.command.trim()) actionErrors.push('Enter a command.');
  if (actController === 'browser' && actAction === 'navigate' && !actFields.url.trim()) actionErrors.push('Enter a URL to navigate to.');
  if (actController === 'computer' && !actFields.target.trim()) actionErrors.push('Enter the allowlisted target app/window.');

  const dispatch = async (sessionId: string, base: ActionBase, extras: Partial<ControllerActionInput> = {}) => {
    const grantId = getGrant(sessionId);
    if (!grantId) {
      setErrorMsg(`No grant held for ${sessionId} in this window. Take Over, then Hand Back to issue a fresh grant.`);
      return;
    }
    if (!approval) approvalOpenerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setSaving(true);
    setApprovalError(null);
    try {
      const res = await dispatchControllerAction(sessionId, { ...base, ...extras, grantId });
      setApproval(null);
      setReceiptJsonText('');
      const r = res.result;
      const msg = r.ok
        ? `${base.controller}.${base.action} completed (${r.outcome}). ${r.summary}`
        : `${base.controller}.${base.action} did not succeed: ${r.outcome}${r.exitCode != null ? `, exit ${r.exitCode}` : ''}${r.exitSignal ? `, signal ${r.exitSignal}` : ''}. ${r.summary}`;
      setLastResult(msg);
      announce(msg);
      setErrorMsg(null);
    } catch (err) {
      const apiErr = err as ApiError;
      const data = errorData(err);
      const code = apiErr.code ?? '';
      if (code === 'CONTROLLER_LITE_APPROVAL_REQUIRED' && data.confirmation && typeof data.confirmation === 'object') {
        setApproval({ kind: 'lite', sessionId, base, extras, confirmation: data.confirmation as LiteConfirmation });
        announce(`Lite mode: confirmation required for ${base.controller}.${base.action}.`);
      } else if (RECEIPT_CODES.has(code)) {
        const { decisionReceipt: _ignored, ...rest } = extras;
        void _ignored;
        setApproval({
          kind: 'receipt',
          sessionId,
          base,
          extras: rest,
          code,
          message: describeApiError(err),
          actionSummary: typeof data.actionSummary === 'string' ? data.actionSummary : null,
          termsDigest: typeof data.termsDigest === 'string' ? data.termsDigest : null,
        });
        if (extras.decisionReceipt) setApprovalError(`Receipt rejected: ${describeApiError(err)}`);
        announce(`Signed DecisionReceipt required for ${base.controller}.${base.action}.`);
      } else {
        if (code === 'CONTROLLER_GRANT_REVOKED') dropGrant(sessionId);
        const message = `Action failed: ${describeApiError(err)}`;
        if (approval) setApprovalError(message);
        setErrorMsg(message);
        if (code === 'CONTROLLER_GRANT_REVOKED' || code === 'HUMAN_TAKEOVER_ACTIVE' || code === 'CONTROLLER_SESSION_KILLED' || code === 'CONTROLLER_PAUSED_DISCONNECTED') {
          setApproval(null);
        }
      }
    } finally {
      setSaving(false);
    }
  };

  const confirmLite = async () => {
    if (!approval || approval.kind !== 'lite') return;
    const { sessionId, base, extras, confirmation } = approval;
    setSaving(true);
    setApprovalError(null);
    try {
      await confirmControllerAction(sessionId, confirmation.confirmationId);
    } catch (err) {
      setApprovalError(failureText('Confirmation', err));
      setSaving(false);
      return;
    }
    setSaving(false);
    announce(`Step confirmed for ${base.controller}.${base.action}; dispatching.`);
    await dispatch(sessionId, base, { ...extras, confirmationId: confirmation.confirmationId });
  };

  const submitReceipt = async () => {
    if (!approval || approval.kind !== 'receipt') return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(receiptJsonText);
    } catch (err) {
      setApprovalError(`Receipt is not valid JSON: ${describeApiError(err)}`);
      return;
    }
    await dispatch(approval.sessionId, approval.base, { ...approval.extras, decisionReceipt: parsed });
  };

  const cancelApproval = () => {
    if (approval) announce(`Approval for ${approval.base.controller}.${approval.base.action} cancelled; nothing was dispatched.`);
    setApproval(null);
    setReceiptJsonText('');
    setApprovalError(null);
  };

  const manualRefresh = async () => {
    setLoading(true);
    try {
      await Promise.all([refresh(), loadProxyStatus(), selectedId ? loadAudit(selectedId, 'newest') : Promise.resolve()]);
    } finally {
      setLoading(false);
    }
  };

  // ---- Derived view state ----------------------------------------------------
  const liveSessions = sessions.filter(isLiveSession);
  const killedSessions = sessions.filter((s) => !isLiveSession(s));
  const visibleKilled = showAllKilled ? killedSessions : killedSessions.slice(-5);
  const busy = saving || loading || initialLoading;
  const sel = selectedSession;
  const selPending = sel ? pendingEmergency.get(sel.sessionId) : undefined;
  const selHasGrant = sel ? hasGrant(sel.sessionId) : false;
  const canDispatch = Boolean(sel && sel.status === 'active' && !selPending && selHasGrant && connection !== 'disconnected');
  const canHandBack = Boolean(sel && (sel.status === 'human_takeover' || sel.status === 'paused_disconnected') && !selPending);
  const currentStep = audit && audit.sessionId === selectedId ? audit.steps[audit.idx] ?? null : null;
  const stepNumber = audit ? (audit.page - 1) * audit.pageSize + audit.idx + 1 : 0;

  if (connection === 'hosted-denied') {
    return (
      <section className="wb-panel rounded-xl border p-4" aria-labelledby="noca-proxy-heading">
        <h2 id="noca-proxy-heading" className="flex items-center gap-2 text-base font-semibold">
          <Monitor size={16} aria-hidden="true" />
          Zero-Credential Isolation &amp; Live Viewport
        </h2>
        <p className="wb-alert wb-alert-warn mt-3" role="alert">
          Isolation controllers run only on the local Panel. This hosted surface refused access ({lastSyncError}).
        </p>
      </section>
    );
  }

  const renderSessionCard = (s: TargetSessionView) => {
    const pending = pendingEmergency.get(s.sessionId);
    const selected = s.sessionId === selectedId;
    return (
      <li
        key={s.sessionId}
        className="wb-panel-alt rounded-lg border p-2.5"
        style={selected ? { borderColor: 'var(--wb-accent)' } : undefined}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            className="wb-btn text-[11px]"
            aria-pressed={selected}
            onClick={() => {
              setSelectedSessionId(s.sessionId);
              announce(`Selected session ${s.sessionId} (${s.status}, ${s.mode} mode).`);
            }}
          >
            <span className="font-mono">{s.sessionId}</span>
          </button>
          <span className={`font-mono text-[11px] font-semibold ${statusClass(s.status)}`}>
            {s.status}
            {pending ? ` · ${pending} pending` : ''}
          </span>
          <div className="flex flex-wrap gap-1.5">
            <button type="button" className="wb-btn text-[11px]" aria-label={`Take Over session ${s.sessionId}`} onClick={() => void takeOver(s.sessionId, 'pointer')}>
              <Hand size={12} aria-hidden="true" /> Take Over
            </button>
            <button type="button" className="wb-btn wb-btn-danger text-[11px]" aria-label={`Emergency Kill session ${s.sessionId}`} onClick={() => void kill(s.sessionId)}>
              <OctagonX size={12} aria-hidden="true" /> Kill
            </button>
          </div>
        </div>
        <dl className="wb-dl mt-2">
          <dt>Mode</dt>
          <dd>{s.mode}</dd>
          <dt>Controllers</dt>
          <dd>{s.controllers.join(', ') || 'none'}</dd>
          <dt>Target backend</dt>
          <dd>{s.targetBackend}</dd>
          <dt>Grant</dt>
          <dd>
            {s.grantActive ? 'active on server' : 'revoked / none'}
            {' · '}
            {hasGrant(s.sessionId) ? 'held by this window' : 'not held by this window'}
          </dd>
          <dt>Connected</dt>
          <dd>{s.connected ? 'yes' : 'no'}</dd>
          <dt>Paused on disconnect</dt>
          <dd>{s.pausedOnDisconnect ? 'yes' : 'no'}</dd>
          <dt>Local suspension</dt>
          <dd>{s.localSuspendedAt ? new Date(s.localSuspendedAt).toLocaleString() : 'not suspended'}</dd>
          <dt>Remote acknowledgement</dt>
          <dd className={s.remoteAcknowledged === 'acknowledged' || s.remoteAcknowledged === 'not_applicable' ? '' : 'wb-text-warn'}>
            {remoteAckLabel(s.remoteAcknowledged)}
          </dd>
          <dt>In-flight actions</dt>
          <dd>{s.inFlightCount}</dd>
        </dl>
        {s.status !== 'killed' && !hasGrant(s.sessionId) && (
          <p className="wb-muted mt-1.5 text-[11px]">
            No grant is held by this window (grants are never stored). Take Over, then Hand Back to issue a fresh grant.
          </p>
        )}
      </li>
    );
  };

  return (
    <div className="space-y-4">
      {/* Zero-Credential Proxy Status Strip + emergency controls */}
      <section className="wb-panel rounded-xl border p-4" aria-labelledby="noca-proxy-heading">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 id="noca-proxy-heading" tabIndex={-1} className="flex items-center gap-2 text-base font-semibold outline-none">
              <Monitor size={16} aria-hidden="true" />
              Zero-Credential Isolation &amp; Live Viewport
            </h2>
            <p className="wb-muted mt-0.5 text-xs">
              Press <kbd className="wb-kbd">{TAKEOVER_SHORTCUT}</kbd> or <kbd className="wb-kbd">{TAKEOVER_ALT_SHORTCUT}</kbd>{' '}
              (Cmd on macOS) from any Workbench view to take over every active session. Browsers may reserve{' '}
              {TAKEOVER_SHORTCUT}; {TAKEOVER_ALT_SHORTCUT} always reaches the page. Take Over &amp; Emergency Kill are never disabled.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className="wb-btn" onClick={() => void takeOverAll('pointer')}>
              <Hand size={14} aria-hidden="true" />
              Take Over all active ({TAKEOVER_SHORTCUT} / {TAKEOVER_ALT_SHORTCUT})
            </button>
            <button
              type="button"
              className="wb-btn wb-btn-danger"
              onClick={() => {
                if (sel) void kill(sel.sessionId);
                else announce('Emergency Kill: no session selected.');
              }}
            >
              <OctagonX size={14} aria-hidden="true" />
              Emergency Kill {sel ? sel.sessionId : 'selected'}
            </button>
            <button type="button" className="wb-btn" disabled={loading} onClick={() => void manualRefresh()}>
              <RefreshCw size={13} className={loading ? 'animate-spin' : ''} aria-hidden="true" />
              Refresh
            </button>
          </div>
        </div>

        {connection === 'disconnected' && (
          <div role="alert" className="wb-alert wb-alert-danger mt-3">
            Disconnected from the local Panel{lastSyncError ? ` (${lastSyncError})` : ''}. Session state below is from{' '}
            {lastSyncedAt ? `${lastSyncedAt}` : 'before the connection was lost'} and may be stale; automation stays paused and
            nothing resumes from a stale response. Take Over and Emergency Kill remain available and are retried on reconnect.
          </div>
        )}

        <div className="mt-3 grid grid-cols-2 gap-2 text-xs sm:grid-cols-5">
          <div className="wb-panel-alt rounded-lg border p-2.5">
            <div className="wb-muted text-[11px]">Zero-Credential Proxy</div>
            <div className="mt-0.5 font-mono font-medium">{proxyStatus ? (proxyStatus.active ? 'active' : 'standby') : 'unknown'}</div>
          </div>
          <div className="wb-panel-alt rounded-lg border p-2.5">
            <div className="wb-muted text-[11px]">Proxy Sessions</div>
            <div className="mt-0.5 font-mono font-medium">{proxyStatus?.activeSessions ?? '—'}</div>
          </div>
          <div className="wb-panel-alt rounded-lg border p-2.5">
            <div className="wb-muted text-[11px]">Blocked Credential Leaks</div>
            <div className="mt-0.5 font-mono font-medium">{proxyStatus?.blockedCredentialLeaks ?? '—'}</div>
          </div>
          <div className="wb-panel-alt rounded-lg border p-2.5">
            <div className="wb-muted text-[11px]">Zero-Secret Sandbox Env</div>
            <div className={`mt-0.5 font-mono font-medium ${proxyStatus?.zeroSecretEnvVerified ? 'wb-text-success' : 'wb-text-warn'}`}>
              {proxyStatus?.zeroSecretEnvVerified
                ? 'verified'
                : proxyStatus?.lastVerification
                  ? `not verified (${proxyStatus.lastVerification.leakCount} leak(s))`
                  : 'not verified yet'}
            </div>
            {proxyStatus?.lastVerification && (
              <div className="wb-muted mt-0.5 text-[10px]">
                {proxyStatus.lastVerification.source} · {new Date(proxyStatus.lastVerification.verifiedAt).toLocaleString()}
              </div>
            )}
          </div>
          <div className="wb-panel-alt rounded-lg border p-2.5">
            <div className="wb-muted text-[11px]">Trusted Signer</div>
            <div className="mt-0.5 font-mono font-medium">
              {trustedSignerConfigured === undefined ? 'unknown' : trustedSignerConfigured ? 'configured' : 'missing'}
            </div>
          </div>
        </div>
        {proxyError && <p className="wb-text-warn mt-2 text-[11px]">Proxy status unavailable: {proxyError}</p>}

        {/* No toast library ships in the Workbench; errors use this inline alert region (AC6 message shape). */}
        {errorMsg && (
          <div role="alert" className="wb-alert wb-alert-danger mt-3 flex items-start justify-between gap-2">
            <span>{errorMsg}</span>
            <button type="button" className="wb-link-btn" onClick={() => setErrorMsg(null)}>Dismiss</button>
          </div>
        )}
        <OperatorPairingNotice paired={operatorPaired} onRecheck={() => void refreshOperator()} />
      </section>

      {/* Session Launcher */}
      <section className="wb-panel rounded-xl border p-4" aria-labelledby="noca-launch-heading">
        <h3 id="noca-launch-heading" className="text-sm font-semibold">Start Isolated Controller Session</h3>
        <div className="mt-3 grid gap-3 sm:grid-cols-3">
          <label className="flex flex-col gap-1 text-xs">
            <span className="wb-muted text-[11px]">Execution Mode (required)</span>
            <select
              className={inputClass}
              value={mode}
              disabled={busy}
              onChange={(e) => {
                const next = e.target.value as ExecutionMode;
                setMode(next);
                announce(`Execution mode for new sessions set to ${MODE_LABELS[next]}.`);
              }}
            >
              <option value="lite">{MODE_LABELS.lite}</option>
              <option value="codex">{MODE_LABELS.codex}</option>
              <option value="native">{MODE_LABELS.native}</option>
            </select>
          </label>
          <label className="flex flex-col gap-1 text-xs">
            <span className="wb-muted text-[11px]">Target Backend (required)</span>
            <select
              className={inputClass}
              value={targetBackend}
              disabled={busy}
              onChange={(e) => {
                const next = e.target.value as TargetBackend;
                setTargetBackend(next);
                announce(`Target backend set to ${BACKEND_LABELS[next]}.`);
              }}
            >
              <option value="local-os-sandbox">{BACKEND_LABELS['local-os-sandbox']}</option>
              <option value="docker">{BACKEND_LABELS.docker}</option>
              <option value="noca-openshell">{BACKEND_LABELS['noca-openshell']}</option>
            </select>
            {targetBackend !== 'local-os-sandbox' && (
              <span className="wb-muted text-[10px]">Requires a configured backend; the Panel refuses (501) rather than running on the host.</span>
            )}
          </label>
          <fieldset className="flex flex-col gap-1 text-xs" disabled={busy}>
            <legend className="wb-muted text-[11px]">Enabled Controllers (at least one)</legend>
            <div className="flex flex-wrap items-center gap-3 pt-1">
              {(['browser', 'terminal', 'computer'] as ControllerKind[]).map((c) => (
                <label key={c} className="flex items-center gap-1 capitalize">
                  <input
                    type="checkbox"
                    checked={controllers[c]}
                    onChange={(e) => setControllers((prev) => ({ ...prev, [c]: e.target.checked }))}
                  />
                  {c}
                </label>
              ))}
            </div>
            {controllers.computer && (
              <span className="wb-muted text-[10px]">Computer needs a real OS driver on the Panel; otherwise Start returns 501.</span>
            )}
          </fieldset>
        </div>

        <div className="mt-3 grid gap-3 sm:grid-cols-3">
          <ChipEditor
            id="launch-apps"
            label={`App / Window Allowlist${controllers.computer ? ' (required for Computer)' : ''}`}
            values={launchApps}
            onChange={setLaunchApps}
            placeholder="Add app name…"
            presets={PRESET_APPS}
            disabled={busy}
          />
          <ChipEditor
            id="launch-origins"
            label={`Allowed Browser Origins${controllers.browser ? ' (required for Browser)' : ''}`}
            values={launchOrigins}
            onChange={setLaunchOrigins}
            placeholder="https://example.org"
            validate={(v) => (isHttpsOrigin(v) ? null : 'Enter an https origin without a path, e.g. https://example.org')}
            disabled={busy}
          />
          <label className="flex flex-col gap-1 text-xs">
            <span className="wb-muted text-[11px]">Terminal root (optional, inside the active workspace)</span>
            <input className={inputClass} value={terminalRoot} disabled={busy} placeholder="Defaults to the active workspace" onChange={(e) => setTerminalRoot(e.target.value)} />
          </label>
        </div>

        {launchAttempted && launchErrors.length > 0 && (
          <ul id="launch-errors" role="alert" className="wb-alert wb-alert-danger mt-3 list-disc pl-6">
            {launchErrors.map((e) => <li key={e}>{e}</li>)}
          </ul>
        )}
        <div className="mt-3 flex justify-end">
          <button
            type="button"
            className="wb-btn wb-btn-accent"
            disabled={saving || loading || !operatorReady}
            title={operatorReady ? undefined : OPERATOR_HINT}
            aria-describedby={launchAttempted && launchErrors.length ? 'launch-errors' : !operatorReady ? OPERATOR_HINT_ID : undefined}
            onClick={() => void startSession()}
          >
            {saving ? 'Working…' : 'Start Session'}
          </button>
        </div>
      </section>

      {/* Sessions */}
      <section className="wb-panel rounded-xl border p-4" aria-labelledby="noca-sessions-heading">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 id="noca-sessions-heading" className="text-sm font-semibold">
            Controller Sessions ({liveSessions.length} live · {killedSessions.length} killed)
          </h3>
          <span className="wb-muted text-[11px]">
            {initialLoading ? 'Loading sessions…' : connection === 'connected' ? `Synced ${lastSyncedAt ?? ''}` : connection}
          </span>
        </div>
        {sessions.length === 0 ? (
          <p className="wb-muted mt-3 text-xs">{initialLoading ? 'Loading…' : 'No controller sessions yet.'}</p>
        ) : (
          <ul className="mt-3 grid gap-2 md:grid-cols-2">
            {liveSessions.map(renderSessionCard)}
            {visibleKilled.map(renderSessionCard)}
          </ul>
        )}
        {killedSessions.length > 5 && (
          <button type="button" className="wb-link-btn wb-muted mt-2 text-[11px]" onClick={() => setShowAllKilled((v) => !v)}>
            {showAllKilled ? 'Show only the 5 most recent killed sessions' : `Show all ${killedSessions.length} killed sessions`}
          </button>
        )}
      </section>

      {sel && (
        <section className="wb-panel rounded-xl border p-4" aria-labelledby="noca-selected-heading">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 id="noca-selected-heading" className="text-sm font-semibold">
              Selected session <span className="font-mono">{sel.sessionId}</span> ·{' '}
              <span className={statusClass(sel.status)}>{sel.status}</span>
            </h3>
            <div className="flex flex-wrap gap-2">
              <button type="button" className="wb-btn" onClick={() => void takeOver(sel.sessionId, 'pointer')}>
                <Hand size={13} aria-hidden="true" /> Take Over
              </button>
              <button
                type="button"
                className="wb-btn"
                disabled={saving || loading || !canHandBack || !operatorReady}
                title={operatorReady ? undefined : OPERATOR_HINT}
                aria-describedby={operatorReady ? undefined : OPERATOR_HINT_ID}
                onClick={() => void handBack()}
              >
                <Undo2 size={13} aria-hidden="true" /> Hand Back (fresh grant)
              </button>
              <button type="button" className="wb-btn wb-btn-danger" onClick={() => void kill(sel.sessionId)}>
                <OctagonX size={13} aria-hidden="true" /> Emergency Kill
              </button>
            </div>
          </div>
          {!canHandBack && sel.status === 'active' && (
            <p className="wb-muted mt-1 text-[11px]">Hand Back is available after Take Over or a disconnect pause.</p>
          )}

          <div className="mt-3 grid gap-4 md:grid-cols-2">
            {/* Allowlist editor for the selected session */}
            <div className="space-y-2" aria-labelledby="noca-allow-heading">
              <h4 id="noca-allow-heading" className="text-xs font-semibold">Session allowlist policy</h4>
              {allowEdit && allowEdit.sessionId === sel.sessionId && (
                <>
                  <ChipEditor
                    id="session-apps"
                    label="App / Window Allowlist"
                    values={allowEdit.apps}
                    onChange={(apps) => setAllowEdit({ ...allowEdit, apps, dirty: true })}
                    placeholder="Add app name…"
                    presets={PRESET_APPS}
                    disabled={busy || sel.status === 'killed'}
                  />
                  <ChipEditor
                    id="session-origins"
                    label="Allowed Browser Origins"
                    values={allowEdit.origins}
                    onChange={(origins) => setAllowEdit({ ...allowEdit, origins, dirty: true })}
                    placeholder="https://example.org"
                    validate={(v) => (isHttpsOrigin(v) ? null : 'Enter an https origin without a path')}
                    disabled={busy || sel.status === 'killed'}
                  />
                  {allowErrors.length > 0 && (
                    <ul className="wb-text-danger list-disc pl-5 text-[11px]">
                      {allowErrors.map((e) => <li key={e}>{e}</li>)}
                    </ul>
                  )}
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      className="wb-btn"
                      disabled={saving || loading || sel.status === 'killed' || !allowEdit.dirty || allowErrors.length > 0 || (allowWidens && !operatorReady)}
                      title={allowWidens && !operatorReady ? OPERATOR_HINT : undefined}
                      aria-describedby={allowWidens && !operatorReady ? OPERATOR_HINT_ID : undefined}
                      onClick={() => void saveAllowlist()}
                    >
                      Save Allowlist
                    </button>
                    {allowWidens && !operatorReady && (
                      <span className="wb-text-warn text-[11px]">Adding apps or origins needs a paired operator browser; removing them does not.</span>
                    )}
                    {allowEdit.dirty && (
                      <button
                        type="button"
                        className="wb-link-btn wb-muted text-[11px]"
                        onClick={() => setAllowEdit({ sessionId: sel.sessionId, apps: [...sel.appAllowlist], origins: [...sel.allowedOrigins], dirty: false })}
                      >
                        Discard changes
                      </button>
                    )}
                  </div>
                </>
              )}
            </div>

            {/* Action dispatcher */}
            <form
              className="space-y-2"
              aria-labelledby="noca-action-heading"
              onSubmit={(e) => {
                e.preventDefault();
                // Re-entry guard instead of disabling while saving, so keyboard focus stays on the button.
                if (sel && canDispatch && !saving && actionErrors.length === 0) void dispatch(sel.sessionId, buildAction());
              }}
            >
              <h4 id="noca-action-heading" className="text-xs font-semibold">Dispatch a controller action</h4>
              {!selHasGrant && sel.status !== 'killed' && (
                <p className="wb-muted text-[11px]">No grant held by this window. Take Over, then Hand Back to issue a fresh grant.</p>
              )}
              <div className="grid grid-cols-2 gap-2">
                <label className="flex flex-col gap-1 text-xs">
                  <span className="wb-muted text-[11px]">Controller</span>
                  <select
                    className={inputClass}
                    value={actController}
                    onChange={(e) => {
                      const c = e.target.value as ControllerKind;
                      setActController(c);
                      setActAction(ACTIONS_BY_CONTROLLER[c][0]);
                    }}
                  >
                    {sel.controllers.map((c) => <option key={c} value={c}>{c}</option>)}
                  </select>
                </label>
                <label className="flex flex-col gap-1 text-xs">
                  <span className="wb-muted text-[11px]">Action</span>
                  <select className={inputClass} value={actAction} onChange={(e) => setActAction(e.target.value)}>
                    {ACTIONS_BY_CONTROLLER[actController].map((a) => <option key={a} value={a}>{a}</option>)}
                  </select>
                </label>
              </div>
              {actController === 'terminal' && (
                <div className="grid grid-cols-2 gap-2">
                  <label className="flex flex-col gap-1 text-xs">
                    <span className="wb-muted text-[11px]">Command</span>
                    <input className={inputClass} value={actFields.command} onChange={(e) => setActFields({ ...actFields, command: e.target.value })} placeholder="git" />
                  </label>
                  <label className="flex flex-col gap-1 text-xs">
                    <span className="wb-muted text-[11px]">Arguments (space-separated)</span>
                    <input className={inputClass} value={actFields.args} onChange={(e) => setActFields({ ...actFields, args: e.target.value })} placeholder="status --short" />
                  </label>
                </div>
              )}
              {actController === 'browser' && (
                <div className="grid grid-cols-2 gap-2">
                  <label className="flex flex-col gap-1 text-xs">
                    <span className="wb-muted text-[11px]">URL</span>
                    <input className={inputClass} value={actFields.url} onChange={(e) => setActFields({ ...actFields, url: e.target.value })} placeholder="https://example.org/" />
                  </label>
                  <label className="flex flex-col gap-1 text-xs">
                    <span className="wb-muted text-[11px]">Selector</span>
                    <input className={inputClass} value={actFields.selector} onChange={(e) => setActFields({ ...actFields, selector: e.target.value })} />
                  </label>
                  <label className="col-span-2 flex flex-col gap-1 text-xs">
                    <span className="wb-muted text-[11px]">Text</span>
                    <input className={inputClass} value={actFields.text} onChange={(e) => setActFields({ ...actFields, text: e.target.value })} />
                  </label>
                </div>
              )}
              {actController === 'computer' && (
                <div className="grid grid-cols-2 gap-2">
                  <label className="flex flex-col gap-1 text-xs">
                    <span className="wb-muted text-[11px]">Target app / window</span>
                    <input className={inputClass} value={actFields.target} onChange={(e) => setActFields({ ...actFields, target: e.target.value })} />
                  </label>
                  <label className="flex flex-col gap-1 text-xs">
                    <span className="wb-muted text-[11px]">Shortcut</span>
                    <input className={inputClass} value={actFields.shortcut} onChange={(e) => setActFields({ ...actFields, shortcut: e.target.value })} />
                  </label>
                  <label className="col-span-2 flex flex-col gap-1 text-xs">
                    <span className="wb-muted text-[11px]">Text</span>
                    <input className={inputClass} value={actFields.text} onChange={(e) => setActFields({ ...actFields, text: e.target.value })} />
                  </label>
                </div>
              )}
              {actionErrors.length > 0 && <p className="wb-muted text-[11px]">{actionErrors.join(' ')}</p>}
              <div className="flex items-center justify-end gap-2">
                <button
                  type="submit"
                  className="wb-btn wb-btn-accent"
                  disabled={loading || !canDispatch || actionErrors.length > 0}
                  aria-busy={saving}
                >
                  <Send size={12} aria-hidden="true" /> {saving ? 'Dispatching…' : 'Dispatch'}
                </button>
              </div>
              {lastResult && <p className="wb-muted font-mono text-[11px]" aria-label="Last action result">{lastResult}</p>}
            </form>
          </div>
        </section>
      )}

      {/* Read-only Audit Replay (newest page by default) */}
      <section className="wb-panel rounded-xl border p-4" aria-labelledby="noca-audit-heading">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 id="noca-audit-heading" className="text-sm font-semibold">
            Read-Only Audit Replay
            {audit && audit.sessionId === selectedId
              ? ` — ${audit.total} step${audit.total === 1 ? '' : 's'} · page ${audit.page} of ${auditLastPage}`
              : ''}
          </h3>
          {sel && (
            <button
              type="button"
              className="wb-btn"
              disabled={saving || loading || !operatorReady}
              title={operatorReady ? undefined : OPERATOR_HINT}
              aria-describedby={operatorReady ? undefined : OPERATOR_HINT_ID}
              onClick={() => void deleteAudit()}
            >
              <Trash2 size={12} aria-hidden="true" />
              Delete Audit Replay
            </button>
          )}
        </div>
        {auditError && <p role="alert" className="wb-text-danger mt-2 text-[11px]">Audit unavailable: {auditError}</p>}

        {audit && audit.sessionId === selectedId && audit.total > 0 && (
          <nav className="mt-2 flex flex-wrap items-center gap-1.5" aria-label="Audit pages">
            <button type="button" className="wb-btn text-[11px]" disabled={audit.page <= 1 || auditLoading} onClick={() => void loadAudit(selectedId, audit.page - 1, 'last')}>
              <ChevronLeft size={12} aria-hidden="true" /> Older page
            </button>
            <span className="wb-muted text-[11px]">Page {audit.page} of {auditLastPage}</span>
            <button type="button" className="wb-btn text-[11px]" disabled={audit.page >= auditLastPage || auditLoading} onClick={() => void loadAudit(selectedId, audit.page + 1, 'first')}>
              Newer page <ChevronRight size={12} aria-hidden="true" />
            </button>
            <button type="button" className="wb-btn text-[11px]" disabled={auditLoading} onClick={() => void loadAudit(selectedId, 'newest')}>
              <ChevronsRight size={12} aria-hidden="true" /> Newest
            </button>
          </nav>
        )}

        {currentStep && audit ? (
          <div
            className="wb-panel-alt mt-3 rounded-lg border p-3 text-xs"
            tabIndex={0}
            role="group"
            aria-roledescription="audit timeline stepper"
            aria-label={`Audit replay stepper. Left and Right arrows move between steps, Home and End jump within the page, Page Up and Page Down change pages.`}
            onKeyDown={(e) => {
              if (e.key === 'ArrowLeft') { e.preventDefault(); stepTo(-1); }
              else if (e.key === 'ArrowRight') { e.preventDefault(); stepTo(1); }
              else if (e.key === 'Home') { e.preventDefault(); setAudit({ ...audit, idx: 0 }); }
              else if (e.key === 'End') { e.preventDefault(); setAudit({ ...audit, idx: Math.max(0, audit.steps.length - 1) }); }
              else if (e.key === 'PageUp' && audit.page > 1) { e.preventDefault(); void loadAudit(selectedId, audit.page - 1, 'last'); }
              else if (e.key === 'PageDown' && audit.page < auditLastPage) { e.preventDefault(); void loadAudit(selectedId, audit.page + 1, 'first'); }
            }}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono">
                Step {stepNumber} of {audit.total} · {currentStep.controller}.{currentStep.action}
              </span>
              <div className="flex items-center gap-1">
                <button type="button" className="wb-btn" disabled={stepNumber <= 1 || auditLoading} onClick={() => stepTo(-1)} aria-label="Previous audit step">
                  <ChevronLeft size={13} aria-hidden="true" /> Prev
                </button>
                <button type="button" className="wb-btn" disabled={stepNumber >= audit.total || auditLoading} onClick={() => stepTo(1)} aria-label="Next audit step">
                  Next <ChevronRight size={13} aria-hidden="true" />
                </button>
              </div>
            </div>
            <p className="mt-2 text-[11px] leading-relaxed" aria-live="polite">
              {stepDescription(currentStep, stepNumber, audit.total)}
            </p>
            <dl className="wb-dl mt-2">
              <dt>Outcome</dt>
              <dd>{currentStep.outcome}</dd>
              {currentStep.inputSource && (<><dt>Input</dt><dd>{currentStep.inputSource}</dd></>)}
              {currentStep.receiptDigest && (<><dt>Receipt digest</dt><dd>{currentStep.receiptDigest}</dd></>)}
              <dt>Screenshot</dt>
              <dd>{currentStep.screenshotRef ? `masked reference ${currentStep.screenshotRef} (opt-in)` : 'omitted (default)'}</dd>
            </dl>
            <p className="wb-muted mt-2 text-[11px]">Redacted, read-only replay: stepping never re-dispatches an action.</p>
          </div>
        ) : (
          <p className="wb-muted mt-3 text-xs">
            {auditLoading ? 'Loading audit replay…' : sel ? 'No audit events recorded yet for the selected session.' : 'Select a session to view its audit replay.'}
          </p>
        )}
      </section>

      {/* Focus-trapped approval modals (Lite confirmation / DecisionReceipt) */}
      {approval && (
        <ApprovalDialog
          titleId="approval-modal-title"
          descId="approval-modal-desc"
          title={approval.kind === 'lite' ? 'Confirm Lite-mode step' : 'Signed DecisionReceipt required'}
          onCancel={cancelApproval}
          fallbackFocusId="noca-proxy-heading"
          openerRef={approvalOpenerRef}
        >
          <div id="approval-modal-desc" className="space-y-2 text-xs">
            <p>
              Session <span className="font-mono">{approval.sessionId}</span> wants to run{' '}
              <span className="font-mono">{approval.base.controller}.{approval.base.action}</span>.
            </p>
            {approval.kind === 'lite' ? (
              <>
                <p className="wb-panel-alt rounded border p-2 font-mono text-[11px]">{approval.confirmation.actionSummary}</p>
                <p className="wb-muted text-[11px]">
                  Confirmation expires {new Date(approval.confirmation.expiresAt).toLocaleTimeString()}. It is single-use and bound to exactly this action.
                </p>
                {!operatorReady && (
                  <p role="alert" className="wb-text-warn text-[11px]">
                    Confirming needs a paired operator browser. Open the single-use pairing link printed in the Panel terminal, then
                    confirm here.
                  </p>
                )}
              </>
            ) : (
              <>
                <p className="wb-text-warn text-[11px]">{approval.message}</p>
                <div>
                  <div className="wb-muted text-[11px]">Action summary</div>
                  <p className="wb-panel-alt rounded border p-2 font-mono text-[11px]">{approval.actionSummary ?? 'Not provided by the Panel.'}</p>
                </div>
                <div>
                  <div className="wb-muted text-[11px]">Terms digest the receipt must sign</div>
                  <p className="wb-panel-alt rounded border p-2 font-mono text-[11px] break-all">{approval.termsDigest ?? 'Not provided by the Panel.'}</p>
                </div>
                <label className="flex flex-col gap-1">
                  <span className="wb-muted text-[11px]">Signed DecisionReceipt JSON</span>
                  <textarea
                    data-autofocus
                    className={`${inputClass} min-h-[100px] font-mono`}
                    placeholder='{"payload":{...},"signer":{...},"signature":"..."}'
                    value={receiptJsonText}
                    onChange={(e) => setReceiptJsonText(e.target.value)}
                  />
                </label>
              </>
            )}
          </div>
          {approvalError && <p role="alert" className="wb-alert wb-alert-danger">{approvalError}</p>}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex gap-2">
              <button type="button" className="wb-btn text-[11px]" onClick={() => void takeOver(approval.sessionId, 'pointer')}>
                <Hand size={12} aria-hidden="true" /> Take Over
              </button>
              <button type="button" className="wb-btn wb-btn-danger text-[11px]" onClick={() => void kill(approval.sessionId)}>
                <OctagonX size={12} aria-hidden="true" /> Emergency Kill
              </button>
            </div>
            <div className="flex gap-2">
              <button type="button" className="wb-btn" onClick={cancelApproval} data-autofocus={approval.kind === 'lite' ? true : undefined}>
                Cancel
              </button>
              {approval.kind === 'lite' ? (
                <button
                  type="button"
                  className="wb-btn wb-btn-accent"
                  disabled={saving || !operatorReady}
                  title={operatorReady ? undefined : OPERATOR_HINT}
                  onClick={() => void confirmLite()}
                >
                  Confirm step
                </button>
              ) : (
                <button type="button" className="wb-btn wb-btn-accent" disabled={saving || !receiptJsonText.trim()} onClick={() => void submitReceipt()}>
                  Submit signed action
                </button>
              )}
            </div>
          </div>
        </ApprovalDialog>
      )}
    </div>
  );
}
