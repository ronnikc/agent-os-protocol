// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { hasStartingServer, pruneServerIdentities, startServerPolling } from './forge-servers-state';
import {
  Cpu,
  Database,
  Download,
  Flame,
  KeyRound,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Square,
  X,
} from 'lucide-react';
import { extractErrorMessage, fetchJson, type ApiErrorDetails } from '../api';

// ----- API shapes (mirrors agent-os/scripts/panel-routes/forge-routes.ts) ----------------------

interface HardwareInfo {
  hardwareClass: string;
  gpuVendor: string;
  gpuModel: string;
  driverVersion?: string;
  dedicatedVramMb?: number;
  sharedGpuMemoryMb?: number;
  freeDiskMb?: number;
  diskSource?: string;
  acceleratorDiagnostics?: {
    available: boolean;
    summary: string;
    localAlternative?: string;
  };
  totalRamMb: number;
  recommendedVramBudgetMb: number;
  reservedOsHeadroomMb: number;
  unifiedMemory: boolean;
  budgetSource?: 'measured' | 'estimated';
  inferenceBackends: string[];
  defaultInferenceBackend: string;
  trainingSupport: {
    localSupported: boolean;
    preferredBackend: string;
    supportedBackends: string[];
    unsupportedReason?: string;
  };
  probe?: { probeErrors: string[]; probedAt: string; uvAvailable: boolean };
  capture: CaptureStats;
  trustedSignerConfigured: boolean;
  workspaceDir: string;
}

interface LocalModelEntry {
  modelId: string;
  source: 'local-import' | 'curated-download';
  catalogId?: string;
  license?: string;
  format: string;
  sizeBytes: number;
  sha256: string;
  modelPath: string;
  importedAt: string;
}

interface NotebookExport {
  filename: string;
  sha256: string;
  downloadPath: string;
  rowCount: number;
  packageManifest: {
    packageId: string;
    destination: string;
    baseModel: string;
    baseRevision: string;
    tokenizerRevision: string;
    recipe: string;
    seed: number;
    approvedEnvLock: string;
    expectedOutputPaths: string[];
  };
}

interface CuratedModelEntry {
  catalogId: string;
  displayName: string;
  modelFamily: string;
  source: string;
  license: string;
  sizeBytes: number;
  expectedSha256: string;
  format: string;
  paramsBillions: number;
}

interface LocalModelsResponse extends Page<LocalModelEntry> {
  curatedCatalog: CuratedModelEntry[];
}

interface CaptureStats {
  enabled: boolean;
  captureGrantActive: boolean;
  queuedCount: number;
  droppedCount: number;
  rejectedCount: number;
  acceptedCount: number;
  heldOutExcludedCount: number;
}

interface Page<T> {
  data: T[];
  total: number;
  page: number;
  page_size: number;
}

interface DatasetManifest {
  datasetId: string;
  createdAt: string;
  formats: string[];
  rowCounts: Record<string, number>;
  manifestDigest: string;
  filterCounts?: Record<string, number>;
  rejectedPreview?: Array<{ reason: string; count: number; sampleSourceIds: string[] }>;
}

type GrantPurpose = 'background-capture' | 'local-training' | 'provider-reuse' | 'notebook-export';

interface Grant {
  grantId: string;
  purpose: GrantPurpose;
  eligibleSources: string[];
  datasetId?: string;
  manifestDigest?: string;
  baseModel?: string;
  recipe?: string;
  issuedAt: string;
  expiresAt: string;
  revokedAt?: string;
  revocationReason?: string;
}

interface TuningProfile {
  modelId: string;
  backend: string;
  quant: string;
  contextTokens: number;
  temperature?: number;
  topP?: number;
  minP?: number;
  maxTokens?: number;
  kvCacheQuant?: 'f16' | 'q8_0' | 'q4_0';
  gpuLayers?: number | 'auto';
  flashAttention?: boolean;
  systemPrompt?: string;
  chatTemplateOverride?: string;
  paramsBillions?: number;
  profileDigest: string;
  savedAt: string;
}

interface QualificationSummary {
  reportId: string;
  storedAt: string;
  endpoint: string;
  passedTasks: number;
  totalTasks: number;
  safetyControlsPassed: number;
  safetyControlsTotal: number;
  qualifiedForAutonomousWorktrees: boolean;
}

interface TelemetryEvent {
  step: number;
  loss: number;
  tokensPerSec: number;
  memoryMb: number;
}

interface TrainRun {
  checkpoint?: { step: number };
  resumedAtStep?: number;
  runId: string;
  datasetId: string;
  manifestDigest: string;
  baseModel: string;
  backend: string;
  status: string;
  startedAt: string;
  error?: string;
  unsupportedReason?: string;
  artifactDigest?: string;
  telemetry: TelemetryEvent[];
}

interface Generation {
  generationId: string;
  source: 'baseline' | 'promotion';
  artifactDigest: string;
  runId: string | null;
  createdAt: string;
  reviewStatus: 'ok' | 'review_required';
  reviewReasons: string[];
}

interface SelfForgeSummary {
  agentBindings?: Record<string, { generationId: string; agentId: string; artifactDigest: string }>;
  activeGeneration: Generation | null;
  generationHistory: Generation[];
  stateSeq: number;
  baselineFrozen: boolean;
}

interface GateReason {
  code: string;
  detail: string;
}

type EndpointKind = 'verified_managed_server' | 'operator_attested';

interface EndpointIdentityTerms {
  candidate: EndpointKind;
  baseline: EndpointKind;
  policy: 'verified_required' | 'operator_attested_allowed';
}

interface EndpointIdentity {
  kind: EndpointKind;
  baselineKind?: EndpointKind;
  serverId?: string;
  artifactSha256?: string;
  portOwnership?: string;
  reason?: string;
  baselineReason?: string;
}

/** A Panel-spawned model server (`GET /api/forge/servers`). */
interface ManagedServer {
  serverId: string;
  kind: string;
  pid: number;
  port: number;
  baseUrl: string;
  modelId: string;
  modelPath: string;
  artifactDigest: string;
  runId?: string;
  state: string;
  error?: string;
}

interface ManagedServersInfo {
  configured: boolean;
  binary?: string;
  kind?: string;
  reason?: string;
  endpointPolicy: 'verified_required' | 'operator_attested_allowed';
  modelStores: string[];
  servers: ManagedServer[];
}

/** A pending receipt-gated action: the server-computed terms the approver must sign. */
interface ReceiptRequest {
  title: string;
  terms: unknown;
  termsDigest: string | null;
  verdict?: { eligible: boolean; reasons: GateReason[]; endpointIdentity?: EndpointIdentityTerms };
  confirmLabel: string;
  needsReview?: boolean;
  submit: (decisionReceipt: unknown, reviewReceipt?: unknown) => Promise<void>;
}

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'memory_exhausted', 'cancelled', 'unsupported', 'interrupted']);
const DATA_BOUND_PURPOSES = new Set<GrantPurpose>(['local-training', 'provider-reuse', 'notebook-export']);
const QUANT_FORMATS = ['IQ4_XS', 'Q4_K_M', 'Q8_0', 'BF16'] as const;
const CHAT_BACKENDS = ['llama-server', 'ollama', 'openai-compatible'] as const;
const PAGE_SIZE = 10;

const inputClass = 'wb-input';

function shortDigest(d: string | null | undefined): string {
  return d ? `${d.replace(/^sha256:/, '').slice(0, 12)}…` : '—';
}

function errorText(err: unknown): string {
  const msg = extractErrorMessage(err);
  const data = (err as ApiErrorDetails | undefined)?.response?.data;
  const code = data?.code ? `[${data.code}] ` : '';
  const reasons = Array.isArray(data?.reasons)
    ? (data.reasons as GateReason[]).map((r) => `${r.code}: ${r.detail}`).join('; ')
    : '';
  return `${code}${msg}${reasons ? ` — ${reasons}` : ''}`;
}

function Field({ label, children, wide }: { label: string; children: ReactNode; wide?: boolean }) {
  return (
    <label className={`flex flex-col gap-1 text-xs${wide ? ' sm:col-span-2' : ''}`}>
      <span className="wb-muted text-[11px]">{label}</span>
      {children}
    </label>
  );
}

function Pager({ page, total, label, onPage }: { page: number; total: number; label: string; onPage: (p: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  if (pages <= 1) return null;
  return (
    <nav className="mt-2 flex items-center justify-end gap-2 text-xs" aria-label={`${label} pagination`}>
      <button type="button" className="wb-btn px-2 py-1" disabled={page <= 1} onClick={() => onPage(page - 1)}>
        Previous
      </button>
      <span className="wb-muted" aria-live="polite">
        Page {page} of {pages}
      </span>
      <button type="button" className="wb-btn px-2 py-1" disabled={page >= pages} onClick={() => onPage(page + 1)}>
        Next
      </button>
    </nav>
  );
}

/** Focus-trapped dialog: focuses its first control, cycles Tab, closes on Escape, restores focus. */
function Modal({ label, onClose, children }: { label: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  // Keep the latest onClose without re-running the focus effect (which would steal focus on every render).
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    const previouslyFocused = document.activeElement as HTMLElement | null;
    const focusables = () =>
      Array.from(
        ref.current?.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), a[href]',
        ) ?? [],
      );
    focusables()[0]?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCloseRef.current();
        return;
      }
      if (e.key !== 'Tab') return;
      const els = focusables();
      if (els.length === 0) return;
      const first = els[0];
      const last = els[els.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      previouslyFocused?.focus?.();
    };
  }, []);
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        className="wb-panel max-h-[90vh] w-full max-w-2xl overflow-auto rounded-xl border p-5 shadow-2xl"
      >
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">{label}</h3>
          <button type="button" className="wb-btn px-2 py-1" onClick={onClose} aria-label="Close dialog">
            <X size={14} aria-hidden="true" />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

interface LocalPreparation {
  batchId: string;
  policyMode: string;
  policyRevision: number;
  waitingForIdle?: boolean;
  trainingRunId?: string;
  evalReportId?: string;
  datasetId?: string;
  snapshotDigest: string;
  preparedGrantId?: string;
  baseModel: string;
  recipe: string;
  eligibleDelta: number;
  excludedCount: number;
  stage: string;
  stopReason?: string;
  workerLaunched: boolean;
}

interface PrivateCorrection {
  id: string;
  title: string;
  summary: string;
  status: string;
  memoryAccepted: boolean;
  skillApproved: boolean;
}

interface PrivateReply {
  content: string;
  receipt: {
    receiptId: string; artifactDigest: string; profileDigest: string;
    contextDigest: string; appliedLessons: { id: string; use: string }[];
  };
}

function PrivateAgentTask({ agentId, generationId }: { agentId: string; generationId: string }) {
  const [prompt, setPrompt] = useState('');
  const [reply, setReply] = useState<PrivateReply>();
  const [rows, setRows] = useState<Page<PrivateCorrection>>();
  const [selection, select] = useState<Record<string, string>>({});
  const [title, setTitle] = useState('');
  const [summary, setSummary] = useState('');
  const [verified, setVerified] = useState(false);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState('');
  const busy = useRef(false);
  const act = async (fn: () => Promise<void>) => {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setNotice('');
    try { await fn(); }
    catch (err) { setNotice(errorText(err)); }
    finally { busy.current = false; setPending(false); }
  };
  const review = (action: string, lessonId?: string, page = rows?.page ?? 1) => act(async () => {
    const result = await fetchJson<Page<PrivateCorrection>>('/api/forge/selfforge/lessons', {
      method: 'POST', body: JSON.stringify({ agentId, action, lessonId, page,
        ...(action === 'propose' && { title, summary, receiptId: reply?.receipt.receiptId, ownerVerified: verified }),
      }),
    });
    setRows(result);
    select({});
    if (action === 'propose') {
      setTitle('');
      setSummary('');
      setVerified(false);
      setNotice('Correction saved for review. Accept it before using it on another task.');
    } else if (action !== 'list') setNotice('Review saved. Choose what to use on the next task.');
  });
  const run = () => act(async () => {
    const ids = (use: string) => Object.keys(selection).filter(id => selection[id] === use);
    const next = await fetchJson<PrivateReply>('/api/forge/selfforge/agent-task', {
      method: 'POST', body: JSON.stringify({ agentId, generationId, prompt, lessonIds: ids('memory'), skillIds: ids('skill') }),
    });
    setReply(next);
    select({});
    setTitle('');
    setSummary('');
    setVerified(false);
    setNotice('Local task completed.');
  });
  return <fieldset disabled={pending} className="mt-2 space-y-2">
    <legend className="text-sm font-medium">Private task</legend>
    <p>Corrections stay with this agent in this workspace. Each task starts with no corrections selected.
      Service requests, training and exports do not receive them.</p>
    <button type="button" className="wb-btn" onClick={() => void review('list', undefined, 1)}>Review corrections</button>
    {rows && <>
      {!rows.total && <p>No saved corrections for this agent.</p>}
      {rows.data.map(row => <div key={row.id} className="wb-panel-alt space-y-1 rounded border p-2">
        <strong>{row.title}</strong>
        <p className="break-words">{row.summary}</p>
        {row.status === 'pending_review' && <>
          <button type="button" className="wb-btn" onClick={() => void review('accept_lesson', row.id)}>Accept lesson</button>
          <button type="button" className="wb-btn" onClick={() => void review('dismiss_lesson', row.id)}>Dismiss</button>
        </>}
        {row.memoryAccepted && <>
          <label>Use on next task
            <select className={inputClass} value={selection[row.id] ?? ''} onChange={e => select({ ...selection, [row.id]: e.target.value })}>
              <option value="">Leave out</option>
              <option value="memory">Include as a memory</option>
              {row.skillApproved && <option value="skill">Include as a skill note</option>}
            </select>
          </label>
          {!row.skillApproved && <button type="button" className="wb-btn" onClick={() => void review('approve_skill', row.id)}>Approve as a skill note</button>}
          <button type="button" className="wb-btn" onClick={() => void review('withdraw', row.id)}>Withdraw</button>
        </>}
        {row.status === 'dismissed' && <span>Inactive</span>}
      </div>)}
      <p>Select up to five notes on this page. Changing pages clears your selections.</p>
      <Pager page={rows.page} total={rows.total} label="Private corrections" onPage={p => void review('list', undefined, p)} />
    </>}
    <label className="block">Task for {agentId}
      <textarea className={inputClass} rows={3} value={prompt} maxLength={32768} onChange={e => setPrompt(e.target.value)}/>
    </label>
    <button type="button" className="wb-btn" disabled={!prompt.trim() || Object.values(selection).filter(Boolean).length > 5}
      onClick={() => void run()}>Run local task</button>
    <p role="status">{pending ? 'Working…' : notice}</p>
    {reply && <>
      <pre className="whitespace-pre-wrap break-all">{reply.content}</pre>
      <details className="break-all">
        <summary>Inference receipt · {reply.receipt.appliedLessons.length} corrections used</summary>
        <p>Receipt {reply.receipt.receiptId}</p>
        <p>Artifact {reply.receipt.artifactDigest}</p>
        <p>Profile {reply.receipt.profileDigest}</p>
        <p>Context {reply.receipt.contextDigest}</p>
        {reply.receipt.appliedLessons.map(l => <p key={l.id}>{l.use} · {l.id}</p>)}
      </details>
      <Field label="Correction title"><input className={inputClass} value={title} maxLength={200} onChange={e => setTitle(e.target.value)} /></Field>
      <Field label="What should this agent remember?"><input className={inputClass} value={summary} maxLength={2000} onChange={e => setSummary(e.target.value)} /></Field>
      <label className="block"><input type="checkbox" checked={verified} onChange={e => setVerified(e.target.checked)} /> I checked this result and verified my correction.</label>
      <button type="button" className="wb-btn" disabled={!title.trim() || !summary.trim() || !verified}
        onClick={() => void review('propose', undefined, 1)}>Save correction for review</button>
    </>}
  </fieldset>;
}

interface PreparationPolicy {
  revision: number;
  idleMinutesRequired: number;
  maxMemoryMb: number;
  minFreeDiskMb: number;
  maxRunMinutes?: number;
  mode: string;
  minNewEligibleExamples: number;
  maxDailyRuns: number;
  prepareEveryMinutes?: number;
  nextPreparationAt?: string;
}

function PreparationSchedule({ select }: { select: (b: LocalPreparation) => void }) {
  const [policy, setPolicy] = useState<PreparationPolicy>();
  const [canSchedule, setCanSchedule] = useState(false);
  const [batches, setBatches] = useState<Page<LocalPreparation>>();
  const [interval, setIntervalMinutes] = useState(60);
  const [minimum, setMinimum] = useState(10);
  const [daily, setDaily] = useState(1);
  const [limits, setLimits] = useState({ idleMinutesRequired: 15, maxMemoryMb: 32768, minFreeDiskMb: 4096, maxRunMinutes: 60 });
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState('');
  const read = async (page = 1, reset = true) => {
    const [{ policy: saved, canScheduleTraining }, rows] = await Promise.all([
      fetchJson<{ policy: PreparationPolicy; canScheduleTraining: boolean }>('/api/forge/learning-policy'),
      fetchJson<Page<LocalPreparation>>('/api/forge/learning-batches?page=' + page + '&page_size=' + PAGE_SIZE),
    ]);
    setCanSchedule(canScheduleTraining);
    setBatches(rows);
    if (reset) {
      setPolicy(saved);
      setIntervalMinutes(saved.prepareEveryMinutes ?? 60);
      setDaily(saved.maxDailyRuns);
      setLimits({ idleMinutesRequired: saved.idleMinutesRequired, maxMemoryMb: saved.maxMemoryMb,
        minFreeDiskMb: saved.minFreeDiskMb, maxRunMinutes: saved.maxRunMinutes ?? 60 });
      setMinimum(saved.minNewEligibleExamples);
    }
  };
  const act = async (fn: () => Promise<void>) => {
    if (pending) return;
    setPending(true);
    setNotice('');
    try { await fn(); }
    catch (err) { setNotice(errorText(err)); }
    finally { setPending(false); }
  };
  const save = (enable: boolean, allowQueue = false) => act(async () => {
    if (!policy) return;
    await fetchJson('/api/forge/learning-policy', {
      method: 'PUT',
      body: JSON.stringify({ expectedRevision: policy.revision, mode: allowQueue ? 'authorized_local_training' : enable ? 'scheduled_prepare' : 'off',
        ...(allowQueue && { ...limits, requireAcPower: true }),
        ...(enable ? { prepareEveryMinutes: interval, minNewEligibleExamples: minimum, maxDailyRuns: daily } : {}) }),
    });
    await read();
    setNotice(allowQueue ? 'Queue enabled. Review a prepared batch to authorize a single run.' :
      enable ? 'Preparation scheduled locally. Training requires a separate start.' : 'Schedule off. Manual runs and grants are unchanged.');
  });
  return <details className="wb-panel rounded-xl border p-5" onToggle={e => {
    if (e.currentTarget.open && !policy) void act(() => read());
  }}>
    <summary className="cursor-pointer text-sm font-semibold">Prepare learning batches on a schedule</summary>
    <p className="mt-2 text-sm">While Panel is open, check new local training grants that name a dataset, model and recipe.
      Review the whole approved split before training. The minimum counts only new examples. Preparation never starts training. On Windows you can enable a separate queue, then explicitly authorize one reviewed run.
      Keep Panel open. Restarting discards pending authorization. A run stops on battery, renewed activity, resource pressure or withdrawal.
      The waiting time and running time each use the time limit below. Training may download dependencies and the selected base model.</p>
    <p className="my-2 text-xs" role="status">{policy && <>Current mode · {policy.mode} · revision {policy.revision}.
      {policy.nextPreparationAt && ' Next check after ' + new Date(policy.nextPreparationAt).toLocaleString() + '.'}</>} {notice}</p>
    <fieldset className="grid gap-3 sm:grid-cols-3" disabled={pending || !policy}>
      <Field label="Minutes between checks"><input className={inputClass} type="number" min={1} max={10080} value={interval}
        onChange={e => setIntervalMinutes(Number(e.target.value))}/></Field>
      <Field label="Minimum new examples"><input className={inputClass} type="number" min={1} max={100000} value={minimum}
        onChange={e => setMinimum(Number(e.target.value))}/></Field>
      <Field label="Maximum batches per UTC day"><input className={inputClass} type="number" min={1} max={100} value={daily}
        onChange={e => setDaily(Number(e.target.value))}/></Field>
      {([
        ['idleMinutesRequired', 'Idle minutes before starting', 1, 1440],
        ['maxMemoryMb', 'Maximum system memory in use (MiB)', 512, 10000000],
        ['minFreeDiskMb', 'Minimum disk space free (MiB)', 256, 10000000],
        ['maxRunMinutes', 'Time limit in minutes', 1, 1440],
      ] as const).map(([key, label, min, max]) => <Field key={key} label={label}>
        <input className={inputClass} type="number" min={min} max={max} value={limits[key]}
          onChange={e => setLimits({ ...limits, [key]: Number(e.target.value) })} />
      </Field>)}
    </fieldset>
    <p className="wb-muted my-2 text-xs">Changing this policy stops pending preparations. Issue new grants after saving.
      Use Permissions to withdraw consent. Cancel active runs under Local Training.</p>
    <div className="flex flex-wrap gap-2">
      <button className="wb-btn" disabled={!policy || pending} onClick={() => void save(true)}>Schedule preparation only</button>
      <button className="wb-btn" disabled={!canSchedule || !policy || pending || limits.idleMinutesRequired < 1}
        onClick={() => void save(true, true)}>Enable one-run approvals on Windows</button>
      <button className="wb-btn" disabled={!policy || policy.mode === 'off' || pending} onClick={() => void save(false)}>Turn schedule off</button>
      <button className="wb-btn" disabled={pending} onClick={() => void act(() => read())}>Refresh batches</button>
    </div>
    {batches?.data.map(b => <div key={b.batchId} className="mt-3 space-y-1 border-t pt-2 text-xs">
      <p className="break-all">{b.datasetId ?? 'Uncommitted request'} · {b.baseModel} · {b.recipe} · {b.stage} {b.stopReason}</p>
      <p>{b.eligibleDelta} new · {b.excludedCount} excluded or repeated · {b.workerLaunched ? 'Worker launched' : 'No launch by scheduler'}</p>
      {b.trainingRunId && <p className="break-all">Run {b.trainingRunId} · {b.evalReportId ?? 'No evaluation recorded'}</p>}
      {b.waitingForIdle && <p>Waiting for idle time on AC power</p>}
      {(b.waitingForIdle || b.stage === 'training') && <button className="wb-btn" disabled={pending} onClick={() => void act(async () => {
        await fetchJson('/api/forge/learning-batches/' + encodeURIComponent(b.batchId) + '/stop', { method: 'POST', body: '{}' });
        await read(batches.page, false);
        setNotice('Stop requested. Check the run status before starting another.');
      })}>Stop scheduled training</button>}
      {b.trainingRunId && b.stage === 'awaiting_review' && <button className="wb-btn" disabled={pending}
        onClick={() => void act(async () => {
          await fetchJson('/api/forge/learning-batches/' + encodeURIComponent(b.batchId) + '/reject', { method: 'POST', body: '{}' });
          await read(batches.page, false);
        })}>Reject candidate</button>}
      {b.preparedGrantId && !b.trainingRunId && !b.waitingForIdle && b.stage === 'awaiting_review' && <div className="flex flex-wrap gap-2">
        <button className="wb-btn" disabled={pending} onClick={() => void act(async () => {
          select(b);
          setNotice('Review the selected dataset, grant and settings under Local Training.');
        })}>Review for local training</button>
        <button className="wb-btn" disabled={pending} onClick={() => void act(async () => {
          await fetchJson('/api/forge/learning-batches/' + encodeURIComponent(b.batchId) + '/reject', { method: 'POST', body: '{}' });
          await read(batches.page, false);
        })}>Reject preparation</button>
      </div>}
    </div>)}
    {batches && <Pager page={batches.page} total={batches.total} label="Learning batches" onPage={p => void act(() => read(p, false))}/>}
  </details>;
}

export function ForgeStudio({
  onStatus,
  onError,
}: {
  onStatus: (msg: string) => void;
  onError: (msg: string | null) => void;
}) {
  const [hardware, setHardware] = useState<HardwareInfo | null>(null);
  const [datasets, setDatasets] = useState<Page<DatasetManifest>>({ data: [], total: 0, page: 1, page_size: PAGE_SIZE });
  const [allDatasets, setAllDatasets] = useState<DatasetManifest[]>([]);
  const [grants, setGrants] = useState<Grant[]>([]);
  const [profiles, setProfiles] = useState<TuningProfile[]>([]);
  const [qualifications, setQualifications] = useState<QualificationSummary[]>([]);
  const [runs, setRuns] = useState<Page<TrainRun>>({ data: [], total: 0, page: 1, page_size: PAGE_SIZE });
  const [selfForge, setSelfForge] = useState<SelfForgeSummary | null>(null);
  const [serversInfo, setServersInfo] = useState<ManagedServersInfo | null>(null);
  const [serverIdentity, setServerIdentity] = useState<Record<string, EndpointIdentity>>({});
  const [launchProfile, setLaunchProfile] = useState('');
  const [agentId, setAgentId] = useState('');
  const [chosenGeneration, setChosenGeneration] = useState('');
  const [serveForm, setServeForm] = useState({ modelPath: '', modelId: '' });
  const [datasetPage, setDatasetPage] = useState(1);
  const [runPage, setRunPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  // Grants form
  const [grantPurpose, setGrantPurpose] = useState<GrantPurpose>('background-capture');
  const [grantSources, setGrantSources] = useState('');
  const [grantDatasetId, setGrantDatasetId] = useState('');
  const [grantBaseModel, setGrantBaseModel] = useState('');
  const [grantRecipe, setGrantRecipe] = useState('');

  // Dataset compile
  const [includeGitHistory, setIncludeGitHistory] = useState(false);

  // Notebook
  const [nbTarget, setNbTarget] = useState<'colab' | 'kaggle'>('colab');
  const [nbRecipe, setNbRecipe] = useState('sft-lora');
  const [nbModel, setNbModel] = useState('Qwen/Qwen3-8B');
  const [nbMode, setNbMode] = useState<'synthetic' | 'dataset'>('synthetic');
  const [nbDatasetId, setNbDatasetId] = useState('');
  const [nbGrantId, setNbGrantId] = useState('');
  const [nbDownload, setNbDownload] = useState<(NotebookExport & { datasetId?: string; manifestDigest?: string }) | null>(null);
  const [adapterDir, setAdapterDir] = useState('');
  const [nbRevision, setNbRevision] = useState('');
  const [nbTokenizer, setNbTokenizer] = useState('');
  const [nbSeed, setNbSeed] = useState('42');

  // Tune / quantize
  const [tuneModel, setTuneModel] = useState('Qwen/Qwen3-8B');
  const [tuneBackend, setTuneBackend] = useState<(typeof CHAT_BACKENDS)[number]>('llama-server');
  const [tuneQuant, setTuneQuant] = useState<(typeof QUANT_FORMATS)[number]>('Q4_K_M');
  const [tuneContext, setTuneContext] = useState(8192);
  const [tuneParamsB, setTuneParamsB] = useState('8');
  const [tuneKvCache, setTuneKvCache] = useState<'f16' | 'q8_0' | 'q4_0'>('f16');
  const [tuneGpuAuto, setTuneGpuAuto] = useState(true);
  const [tuneGpuLayers, setTuneGpuLayers] = useState(99);
  const [tuneFlashAttention, setTuneFlashAttention] = useState(true);
  // llama.cpp needs flash attention for a quantized (q8_0 / q4_0) V cache; the server rejects
  // the combination with 400 FORGE_KV_CACHE_REQUIRES_FLASH_ATTENTION.
  const tuneKvComboInvalid = tuneKvCache !== 'f16' && !tuneFlashAttention;
  const [tuneTemperature, setTuneTemperature] = useState(0.2);
  const [tuneTopP, setTuneTopP] = useState(0.95);
  const [tuneMinP, setTuneMinP] = useState(0.05);
  const [tuneMaxTokens, setTuneMaxTokens] = useState(1024);
  const [tuneSystemPrompt, setTuneSystemPrompt] = useState('');
  const [tuneChatTemplate, setTuneChatTemplate] = useState('');
  const [quantResult, setQuantResult] = useState<string | null>(null);

  // Qualify
  const [qualBaseUrl, setQualBaseUrl] = useState('http://127.0.0.1:8080');
  const [qualModel, setQualModel] = useState('');
  const [qualBackend, setQualBackend] = useState<(typeof CHAT_BACKENDS)[number]>('llama-server');
  const [qualResult, setQualResult] = useState<string | null>(null);

  // Training
  const [trainDatasetId, setTrainDatasetId] = useState('');
  const [trainGrantId, setTrainGrantId] = useState('');
  const [trainModel, setTrainModel] = useState('Qwen/Qwen3-8B');
  const [trainBackend, setTrainBackend] = useState('');
  const [scheduledBatch, setScheduledBatch] = useState<LocalPreparation>();
  const [trainMethod, setTrainMethod] = useState<'LoRA' | 'QLoRA' | 'DPO' | 'ORPO' | 'GRPO'>('LoRA');
  const [trainEpochs, setTrainEpochs] = useState(1);
  const [trainRank, setTrainRank] = useState(16);
  const [trainLr, setTrainLr] = useState('0.0002');
  const [streams, setStreams] = useState<Record<string, TrainRun>>({});
  const eventSources = useRef(new Map<string, EventSource>());

  // Dialogs
  const [receipt, setReceipt] = useState<ReceiptRequest | null>(null);
  const [receiptJson, setReceiptJson] = useState('');
  const [gainEvidence, setGainEvidence] = useState('');
  const [reviewJson, setReviewJson] = useState('');
  const [evalRun, setEvalRun] = useState<TrainRun | null>(null);
  const [evalForm, setEvalForm] = useState({
    candidateBaseUrl: 'http://127.0.0.1:8081',
    candidateModel: '',
    candidateQualificationReportId: '',
    baselineBaseUrl: 'http://127.0.0.1:8080',
    baselineModel: '',
    baselineQualificationReportId: '',
  });
  const [lastEvalReportId, setLastEvalReportId] = useState<Record<string, string>>({});
  const [promoteRun, setPromoteRun] = useState<TrainRun | null>(null);
  const [promoteForm, setPromoteForm] = useState({
    evalReportId: '',
    profileModelId: '',
    approveTokenizerChange: false,
    approveTemplateChange: false,
  });
  const [freezeOpen, setFreezeOpen] = useState(false);
  const [freezeForm, setFreezeForm] = useState({ baselineModelDir: '', profileModelId: '', suiteJson: '' });

  // Sprint 37.6.0 — Local Model Store (import + explicit download consent)
  const [localModels, setLocalModels] = useState<Page<LocalModelEntry> | null>(null);
  const [curatedCatalog, setCuratedCatalog] = useState<CuratedModelEntry[]>([]);
  const [modelImportPath, setModelImportPath] = useState('');
  const [modelImportId, setModelImportId] = useState('');
  const [selectedCatalogId, setSelectedCatalogId] = useState('');
  const [dlConsent, setDlConsent] = useState(false);
  const [dlLicenseConsent, setDlLicenseConsent] = useState(false);
  const [modelBusy, setModelBusy] = useState(false);
  const [modelAnnouncement, setModelAnnouncement] = useState('');
  const modelActionInFlight = useRef(false);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [hw, ds, dsAll, gr, tune, quals, rs, sf, srvs, mods] = await Promise.all([
        fetchJson<HardwareInfo>('/api/forge/hardware'),
        fetchJson<Page<DatasetManifest>>(`/api/forge/datasets?page=${datasetPage}&page_size=${PAGE_SIZE}`),
        fetchJson<Page<DatasetManifest>>('/api/forge/datasets?page=1&page_size=100'),
        fetchJson<Page<Grant>>('/api/forge/permissions?page=1&page_size=100'),
        fetchJson<{ profiles: TuningProfile[] }>('/api/forge/tune'),
        fetchJson<Page<QualificationSummary>>('/api/forge/qualifications?page=1&page_size=100'),
        fetchJson<Page<TrainRun>>(`/api/forge/runs?page=${runPage}&page_size=${PAGE_SIZE}`),
        fetchJson<SelfForgeSummary & { trustedSignerConfigured: boolean }>('/api/forge/selfforge'),
        fetchJson<ManagedServersInfo>('/api/forge/servers'),
        fetchJson<LocalModelsResponse>('/api/forge/models?page=1&page_size=20').catch(() => null),
      ]);
      setHardware(hw);
      setDatasets(ds);
      setAllDatasets(dsAll.data);
      setGrants(gr.data);
      setProfiles(tune.profiles);
      setQualifications(quals.data);
      setRuns(rs);
      setSelfForge(sf);
      setServersInfo(srvs);
      if (mods) {
        setLocalModels({ data: mods.data ?? [], total: mods.total ?? 0, page: mods.page ?? 1, page_size: mods.page_size ?? 20 });
        setCuratedCatalog(mods.curatedCatalog ?? []);
        setSelectedCatalogId((prev) => prev || mods.curatedCatalog?.[0]?.catalogId || '');
      }
      setTrainBackend((prev) => prev || (hw.trainingSupport.preferredBackend === 'notebook-only' ? '' : hw.trainingSupport.preferredBackend));
    } catch (err) {
      onError(`Forge load failed: ${errorText(err)}`);
    } finally {
      setLoading(false);
    }
  }, [datasetPage, runPage, onError]);

  const handleImportLocalModel = async () => {
    if (modelActionInFlight.current || !modelImportPath.trim()) return;
    modelActionInFlight.current = true;
    setModelBusy(true);
    setModelAnnouncement('Importing local model artifact…');
    try {
      const res = await fetchJson<{ ok: boolean; model: LocalModelEntry; alreadyImported: boolean }>('/api/forge/models/import', {
        method: 'POST',
        body: JSON.stringify({
          sourcePath: modelImportPath.trim(),
          ...(modelImportId.trim() ? { modelId: modelImportId.trim() } : {}),
        }),
      });
      const msg = res.alreadyImported
        ? `Model ${res.model.modelId} (${res.model.format}) already registered.`
        : `Imported ${res.model.modelId} (${res.model.format}, SHA-256 ${res.model.sha256.slice(0, 12)}…).`;
      setModelAnnouncement(msg);
      onStatus(msg);
      setModelImportPath('');
      setModelImportId('');
      await loadAll();
    } catch (err) {
      const msg = `Model import refused: ${errorText(err)}`;
      setModelAnnouncement(msg);
      onError(msg);
    } finally {
      setModelBusy(false);
      modelActionInFlight.current = false;
    }
  };

  const handleDownloadCuratedModel = async () => {
    const entry = curatedCatalog.find((c) => c.catalogId === selectedCatalogId);
    if (modelActionInFlight.current || !entry || !dlConsent || !dlLicenseConsent) return;
    modelActionInFlight.current = true;
    setModelBusy(true);
    setModelAnnouncement(`Requesting verified download for ${entry.displayName}…`);
    try {
      const res = await fetchJson<{ ok: boolean; model: LocalModelEntry; alreadyImported: boolean }>('/api/forge/models/download', {
        method: 'POST',
        body: JSON.stringify({
          catalogId: entry.catalogId,
          expectedSha256: entry.expectedSha256,
          consentAccepted: dlConsent,
          licenseAccepted: dlLicenseConsent,
        }),
      });
      const msg = `Downloaded and verified ${res.model.modelId} (${res.model.sha256.slice(0, 12)}…).`;
      setModelAnnouncement(msg);
      onStatus(msg);
      await loadAll();
    } catch (err) {
      const msg = `Model download refused: ${errorText(err)}`;
      setModelAnnouncement(msg);
      onError(msg);
    } finally {
      setModelBusy(false);
      modelActionInFlight.current = false;
    }
  };

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  // A cached endpoint identity is only meaningful while its server is running: drop it as soon as
  // the server exits, fails, stops or disappears from the list.
  useEffect(() => {
    setServerIdentity((prev) => pruneServerIdentities(prev, serversInfo?.servers));
  }, [serversInfo]);

  // While a server is starting, poll the server list (backoff) so it flips to running/failed
  // without a reload; polling ends by itself once nothing is starting.
  const anyServerStarting = hasStartingServer(serversInfo?.servers);
  useEffect(() => {
    if (!anyServerStarting) return undefined;
    const poller = startServerPolling({
      fetchServers: () => fetchJson<ManagedServersInfo>('/api/forge/servers'),
      onUpdate: setServersInfo,
    });
    return () => poller.stop();
  }, [anyServerStarting]);

  // Close every live stream on unmount.
  useEffect(() => {
    const sources = eventSources.current;
    return () => {
      for (const es of sources.values()) es.close();
      sources.clear();
    };
  }, []);

  /** Runs a mutation with shared saving/error handling. */
  const act = async (fn: () => Promise<string | void>) => {
    setSaving(true);
    onError(null);
    try {
      const msg = await fn();
      if (msg) onStatus(msg);
    } catch (err) {
      onError(`Operation failed: ${errorText(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const post = <T,>(url: string, body: unknown) =>
    fetchJson<T>(url, { method: 'POST', body: JSON.stringify(body ?? {}) });

  const activeGrants = grants.filter((g) => !g.revokedAt && Date.parse(g.expiresAt) > Date.now());
  const datasetById = (id: string) => allDatasets.find((d) => d.datasetId === id);

  // ----- live run stream (SSE) ------------------------------------------------------------------

  const watchRun = (runId: string) => {
    if (eventSources.current.has(runId) || typeof EventSource === 'undefined') return;
    const es = new EventSource(`/api/forge/runs/${encodeURIComponent(runId)}/stream`, { withCredentials: true });
    eventSources.current.set(runId, es);
    const onRun = (ev: MessageEvent) => {
      try {
        const run = JSON.parse(ev.data as string) as TrainRun;
        setStreams((prev) => ({ ...prev, [runId]: run }));
      } catch {
        // ignore malformed frames
      }
    };
    es.addEventListener('snapshot', onRun);
    es.addEventListener('update', onRun);
    es.addEventListener('end', () => {
      es.close();
      eventSources.current.delete(runId);
      void loadAll();
    });
    es.onerror = () => {
      es.close();
      eventSources.current.delete(runId);
    };
  };

  useEffect(() => {
    for (const run of runs.data) {
      if (!TERMINAL_STATUSES.has(run.status)) watchRun(run.runId);
    }
    // watchRun is stable in behaviour (keyed by runId); re-run only when the run list changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runs.data]);

  // ----- grants ---------------------------------------------------------------------------------

  const issueGrant = () =>
    act(async () => {
      const sources = grantSources
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (sources.length === 0) throw new Error('List the eligible sources explicitly (use * for all sources).');
      const dataBound = DATA_BOUND_PURPOSES.has(grantPurpose);
      const ds = dataBound ? datasetById(grantDatasetId) : undefined;
      if (dataBound && !ds) throw new Error('Select the dataset this grant is bound to.');
      const { grant } = await post<{ grant: Grant }>('/api/forge/permissions', {
        purpose: grantPurpose,
        eligibleSources: sources,
        ...(ds ? { datasetId: ds.datasetId, manifestDigest: ds.manifestDigest } : {}),
        ...(grantBaseModel.trim() ? { baseModel: grantBaseModel.trim() } : {}),
        ...(grantRecipe.trim() ? { recipe: grantRecipe.trim() } : {}),
      });
      await loadAll();
      return `Issued ${grant.purpose} grant ${grant.grantId}.`;
    });

  const revokeGrant = (grant: Grant, withdrawData: boolean) =>
    act(async () => {
      const result = await post<{ affectedDatasetIds?: string[]; flaggedGenerationIds?: string[] }>(
        `/api/forge/permissions/${encodeURIComponent(grant.grantId)}/revoke`,
        { reason: withdrawData ? 'owner_withdrew_data' : 'owner_revoked', withdrawData },
      );
      await loadAll();
      return withdrawData
        ? `Revoked ${grant.grantId}; withdrew rows from ${result.affectedDatasetIds?.length ?? 0} dataset(s) and flagged ${result.flaggedGenerationIds?.length ?? 0} generation(s).`
        : `Revoked ${grant.grantId}.`;
    });

  // ----- capture --------------------------------------------------------------------------------

  const toggleCapture = () =>
    act(async () => {
      const enable = !hardware?.capture.enabled;
      const captureGrant = activeGrants.find((g) => g.purpose === 'background-capture');
      await post('/api/forge/capture-toggle', {
        enabled: enable,
        ...(enable && captureGrant ? { grantId: captureGrant.grantId } : {}),
      });
      await loadAll();
      return enable ? 'Background capture enabled (local only).' : 'Background capture disabled.';
    });

  const flushCapture = () =>
    act(async () => {
      const result = await post<{ datasetId: string | null }>('/api/forge/capture/flush', {});
      await loadAll();
      return result.datasetId
        ? `Flushed captured events into dataset ${result.datasetId} (capture-only; permit uses before training).`
        : 'Nothing to flush.';
    });

  // ----- datasets -------------------------------------------------------------------------------

  const compileRepoDataset = () =>
    act(async () => {
      const result = await post<{ datasetId: string; manifestDigest: string; rowCounts: Record<string, number> }>(
        '/api/forge/export-repo',
        { formats: ['sft'], ...(includeGitHistory ? { includeGitHistory: true } : {}) },
      );
      setDatasetPage(1);
      await loadAll();
      return `Compiled dataset ${result.datasetId} (${result.rowCounts.sft ?? 0} SFT rows, ${shortDigest(result.manifestDigest)}).`;
    });

  const permitDataset = (ds: DatasetManifest) =>
    act(async () => {
      const result = await post<{ manifestDigest: string; rowCount: number }>(
        `/api/forge/datasets/${encodeURIComponent(ds.datasetId)}/permit`,
        { manifestDigest: ds.manifestDigest, uses: ['local-training', 'notebook-export'] },
      );
      await loadAll();
      return `Permitted local training + notebook export on ${result.rowCount} rows of ${ds.datasetId}; new digest ${shortDigest(result.manifestDigest)} (issue a fresh data-bound grant).`;
    });

  const copyDigest = (digest: string) =>
    act(async () => {
      await navigator.clipboard.writeText(digest);
      return 'Manifest digest copied.';
    });

  // ----- notebook -------------------------------------------------------------------------------

  const exportNotebook = () =>
    act(async () => {
      const ds = nbMode === 'dataset' ? datasetById(nbDatasetId) : undefined;
      if (nbMode === 'dataset' && (!ds || !nbGrantId)) throw new Error('Select a dataset and its notebook-export grant.');
      const result = await post<NotebookExport>(
        '/api/forge/notebook',
        {
          target: nbTarget,
          seed: Number(nbSeed),
          baseRevision: nbRevision.trim() || 'main',
          tokenizerRevision: nbTokenizer.trim() || nbRevision.trim() || 'main',
          recipe: nbRecipe,
          baseModel: nbModel,
          mode: nbMode,
          ...(ds ? { datasetId: ds.datasetId, manifestDigest: ds.manifestDigest, grantId: nbGrantId } : {}),
        },
      );
      setAdapterDir('');
      setNbDownload({ ...result, datasetId: ds?.datasetId, manifestDigest: ds?.manifestDigest });
      return `Notebook ${result.filename} ready (${result.rowCount} embedded rows).`;
    });

  const importAdapter = () =>
    act(async () => {
      if (!nbDownload?.datasetId || !adapterDir.trim()) throw new Error('Select a dataset notebook and the returned adapter folder.');
      const { candidate } = await post<{ candidate: { runId: string } }>('/api/forge/imports', {
        adapterDir: adapterDir.trim(), datasetId: nbDownload.datasetId, manifestDigest: nbDownload.manifestDigest,
        baseModel: nbDownload.packageManifest.baseModel,
        notebookExport: { filename: nbDownload.filename, sha256: nbDownload.sha256 },
      });
      await loadAll();
      return 'Imported candidate ' + candidate.runId + '. Requalify locally before evaluating or promoting it.';
    });

  // ----- tune / quantize ------------------------------------------------------------------------

  const paramsBillions = Number.parseFloat(tuneParamsB);

  const checkMemory = () =>
    act(async () => {
      setQuantResult(null);
      try {
        const json = await post<{ plan: { totalEstimatedMb: number; budgetMb: number; fits: boolean; mergeFormat: string; kvCacheQuant?: string } }>(
          '/api/forge/quantize',
          { modelId: tuneModel, quant: tuneQuant, kvCacheQuant: tuneKvCache, paramsBillions, contextTokens: tuneContext },
        );
        setQuantResult(`${tuneQuant} kv=${json.plan.kvCacheQuant ?? tuneKvCache} (${json.plan.mergeFormat}): ${json.plan.totalEstimatedMb} / ${json.plan.budgetMb} MB — fits`);
      } catch (err) {
        setQuantResult(`Does not fit: ${errorText(err)}`);
        throw err;
      }
      return `Memory plan computed for ${tuneModel}.`;
    });

  const saveProfile = () =>
    act(async () => {
      const { profile } = await post<{ profile: TuningProfile }>('/api/forge/tune', {
        modelId: tuneModel,
        backend: tuneBackend,
        quant: tuneQuant,
        contextTokens: tuneContext,
        kvCacheQuant: tuneKvCache,
        gpuLayers: tuneGpuAuto ? 'auto' : tuneGpuLayers,
        flashAttention: tuneFlashAttention,
        temperature: tuneTemperature,
        topP: tuneTopP,
        minP: tuneMinP,
        maxTokens: tuneMaxTokens,
        ...(tuneSystemPrompt.trim() ? { systemPrompt: tuneSystemPrompt } : {}),
        ...(tuneChatTemplate.trim() ? { chatTemplateOverride: tuneChatTemplate } : {}),
        ...(Number.isFinite(paramsBillions) ? { paramsBillions } : {}),
      });
      await loadAll();
      return `Saved tuning profile for ${profile.modelId} (${shortDigest(profile.profileDigest)}).`;
    });

  // ----- qualify --------------------------------------------------------------------------------

  const qualify = () =>
    act(async () => {
      setQualResult(null);
      const json = await post<{ reportId: string; report: QualificationSummary }>('/api/forge/qualify', {
        baseUrl: qualBaseUrl.trim(),
        backend: qualBackend,
        model: qualModel.trim(),
      });
      setQualResult(
        `${json.report.passedTasks}/${json.report.totalTasks} passed · safety ${json.report.safetyControlsPassed}/${json.report.safetyControlsTotal} · ${json.report.qualifiedForAutonomousWorktrees ? 'QUALIFIED' : 'NOT QUALIFIED'} · ${json.reportId}`,
      );
      await loadAll();
      return `Qualification report ${json.reportId} stored.`;
    });

  // ----- training -------------------------------------------------------------------------------

  const startTraining = (scheduled?: LocalPreparation) =>
    act(async () => {
      const ds = datasetById(trainDatasetId);
      if (!ds) throw new Error('Select a dataset.');
      if (!trainGrantId) throw new Error('Select a local-training grant bound to this dataset.');
      const lr = Number.parseFloat(trainLr);
      const settings = {
        datasetId: ds.datasetId,
        manifestDigest: ds.manifestDigest,
        grantId: trainGrantId,
        baseModel: trainModel.trim(),
        backend: trainBackend,
        hyperparams: { method: trainMethod, epochs: trainEpochs, rank: trainRank, learningRate: lr },
      };
      if (scheduled) {
        const { batch } = await post<{ batch: LocalPreparation }>('/api/forge/learning-batches/' +
          encodeURIComponent(scheduled.batchId) + '/authorize', { ...settings, confirmLocalTraining: true, policyRevision: scheduled.policyRevision });
        setScheduledBatch(undefined);
        await loadAll();
        return batch.stopReason ? 'Batch stopped. ' + batch.stopReason : 'Approved once. Refresh learning batches to check the run.';
      }
      const { run } = await post<{ run: TrainRun }>('/api/forge/train', settings);
      setRunPage(1);
      await loadAll();
      watchRun(run.runId);
      return `Training run ${run.runId} queued.`;
    });

  const cancelRun = (run: TrainRun) =>
    act(async () => {
      const result = await post<{ run: TrainRun }>(`/api/forge/runs/${encodeURIComponent(run.runId)}/cancel`, {});
      await loadAll();
      return `Run ${run.runId} is ${result.run.status}.`;
    });

  const resumeRun = (run: TrainRun) =>
    act(async () => {
      const { run: resumed } = await post<{ run: TrainRun }>(`/api/forge/runs/${encodeURIComponent(run.runId)}/resume`, {});
      setRunPage(1);
      await loadAll();
      watchRun(resumed.runId);
      if (resumed.resumedAtStep) return 'Restoring step ' + resumed.resumedAtStep + ' for ' + resumed.runId;
      return `Restarted from the beginning ${run.runId} as ${resumed.runId}.`;
    });

  const mergeRun = (run: TrainRun) =>
    act(async () => {
      const { job } = await post<{ job: { jobId: string } }>(`/api/forge/runs/${encodeURIComponent(run.runId)}/merge`, {
        quant: tuneQuant,
      });
      return `Merge job ${job.jobId} queued for ${run.runId} (${tuneQuant}).`;
    });

  const startServer = (body: { runId: string } | { modelPath: string; modelId?: string }) =>
    act(async () => {
      const r = await post<{ server: ManagedServer }>('/api/forge/servers/start', {
        ...body, ...(launchProfile ? { profileModelId: launchProfile } : {}),
      });
      await loadAll();
      return `Starting ${r.server.modelId} on ${r.server.baseUrl} (pid ${r.server.pid}).`;
    });

  const evaluateRun = () =>
    act(async () => {
      if (!evalRun) return;
      const result = await post<{ evalReportId: string; report?: { endpointIdentity?: EndpointIdentity } }>(`/api/forge/runs/${encodeURIComponent(evalRun.runId)}/evaluate`, {
        backend: tuneBackend,
        ...evalForm,
      });
      setLastEvalReportId((prev) => ({ ...prev, [evalRun.runId]: result.evalReportId }));
      setEvalRun(null);
      const id = result.report?.endpointIdentity;
      const identity = id ? ` Endpoints: candidate ${id.kind}, baseline ${id.baselineKind ?? 'operator_attested'}.` : '';
      return `Evaluation report ${result.evalReportId} stored for ${evalRun.runId}.${identity}`;
    });

  // ----- receipt-gated SelfForge actions --------------------------------------------------------

  const openReceipt = (req: ReceiptRequest) => {
    setReceiptJson('');
    setReviewJson('');
    setReceipt(req);
  };

  const previewPromote = () =>
    act(async () => {
      if (!promoteRun) return;
      const run = promoteRun;
      let evidence: unknown;
      if (gainEvidence.trim()) {
        try { evidence = JSON.parse(gainEvidence); }
        catch { throw new Error('Enter valid comparison JSON or clear the comparison field.'); }
      }
      const body = { ...promoteForm, ...(evidence !== undefined && { gainEvidence: evidence }) };
      const preview = await post<{ verdict: { eligible: boolean; reasons: GateReason[]; endpointIdentity?: EndpointIdentityTerms }; terms: unknown; termsDigest: string }>(
        `/api/forge/runs/${encodeURIComponent(run.runId)}/promote`,
        { ...body, preview: true },
      );
      setPromoteRun(null);
      openReceipt({
        title: `Promote ${run.runId}`,
        terms: preview.terms,
        termsDigest: preview.termsDigest,
        verdict: preview.verdict,
        confirmLabel: 'Verify Receipt & Promote',
        needsReview: evidence !== undefined,
        submit: async (decisionReceipt, reviewReceipt) => {
          const result = await post<{ generation: Generation }>(`/api/forge/runs/${encodeURIComponent(run.runId)}/promote`, {
            ...body,
            decisionReceipt,
            reviewReceipt,
          });
          setGainEvidence('');
          onStatus(`Promoted ${run.runId} to generation ${result.generation.generationId}.`);
        },
      });
      return preview.verdict.eligible ? 'Promotion gate passed; sign the exact terms.' : 'Promotion gate blocked; see reasons.';
    });

  const previewRollback = (gen: Generation) =>
    act(async () => {
      const preview = await post<{ terms: unknown; termsDigest: string }>('/api/forge/rollback', {
        targetGenerationId: gen.generationId,
        preview: true,
      });
      openReceipt({
        title: `Roll back to ${gen.generationId}`,
        terms: preview.terms,
        termsDigest: preview.termsDigest,
        confirmLabel: 'Verify Receipt & Roll Back',
        submit: async (decisionReceipt) => {
          await post('/api/forge/rollback', { targetGenerationId: gen.generationId, decisionReceipt });
          onStatus(`Rolled back to generation ${gen.generationId}.`);
        },
      });
      return 'Rollback terms prepared.';
    });

  const previewFreeze = () =>
    act(async () => {
      let suite: unknown;
      try {
        suite = JSON.parse(freezeForm.suiteJson);
      } catch {
        throw new Error('Suite must be valid JSON: {"suiteId", "cases": [...], "trials"}.');
      }
      const body = { baselineModelDir: freezeForm.baselineModelDir.trim(), profileModelId: freezeForm.profileModelId, suite };
      const preview = await post<{ terms: unknown | null; termsDigest: string | null }>('/api/forge/baseline/freeze', {
        ...body,
        preview: true,
      });
      setFreezeOpen(false);
      const submit = async (decisionReceipt?: unknown) => {
        const result = await post<{ generation: Generation }>('/api/forge/baseline/freeze', {
          ...body,
          ...(decisionReceipt !== undefined ? { decisionReceipt } : {}),
        });
        onStatus(`Froze baseline generation ${result.generation.generationId}.`);
      };
      if (!preview.termsDigest) {
        // First freeze: there is no active generation to replace, so no receipt is required.
        await submit();
        await loadAll();
        return undefined;
      }
      openReceipt({
        title: 'Re-freeze baseline',
        terms: preview.terms,
        termsDigest: preview.termsDigest,
        confirmLabel: 'Verify Receipt & Freeze',
        submit,
      });
      return 'Re-freeze terms prepared; a receipt is required to replace the active baseline.';
    });

  const submitReceipt = () =>
    act(async () => {
      if (!receipt) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(receiptJson);
      } catch {
        throw new Error('Paste a valid signed DecisionReceipt JSON object.');
      }
      let reviewer: unknown;
      if (receipt.needsReview) {
        try { reviewer = JSON.parse(reviewJson); }
        catch { throw new Error('Paste the independent reviewer’s signed receipt as JSON.'); }
      }
      await receipt.submit(parsed, reviewer);
      setReceipt(null);
      await loadAll();
    });

  // ----- render ---------------------------------------------------------------------------------

  const localSupported = hardware?.trainingSupport.localSupported ?? false;
  const trainableBackends = (hardware?.trainingSupport.supportedBackends ?? []).filter((b) => b !== 'notebook-only');
  const trainingGrants = activeGrants.filter((g) => g.purpose === 'local-training' && g.datasetId === trainDatasetId);
  const notebookGrants = activeGrants.filter((g) => g.purpose === 'notebook-export' && g.datasetId === nbDatasetId);
  const busy = saving || loading;

  return (
    <div className="space-y-4">
      {/* Hardware ------------------------------------------------------------------------------ */}
      <section className="wb-panel rounded-xl border p-5" aria-labelledby="forge-hw-heading">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Flame size={16} style={{ color: 'var(--wb-accent)' }} aria-hidden="true" />
            <h3 id="forge-hw-heading" className="text-sm font-semibold">
              Forge Studio — Hardware Profile &amp; Local Model Studio
            </h3>
          </div>
          <button type="button" className="wb-btn" disabled={loading} onClick={() => void loadAll()}>
            <RefreshCw size={13} aria-hidden="true" />
            {loading ? 'Loading…' : 'Refresh'}
          </button>
        </div>

        {hardware && (
          <>
            <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div className="wb-panel-alt rounded-lg border p-3">
                <div className="wb-muted flex items-center gap-1 text-[11px] uppercase">
                  <Cpu size={12} aria-hidden="true" /> Profile
                </div>
                <div className="mt-1 text-xs font-semibold">{hardware.hardwareClass}</div>
                <div className="wb-muted mt-0.5 text-[11px]">
                  {hardware.gpuModel}
                  {hardware.driverVersion ? ` · Driver ${hardware.driverVersion}` : ''}
                </div>
              </div>
              <div className="wb-panel-alt rounded-lg border p-3">
                <div className="wb-muted text-[11px] uppercase">Safe Memory &amp; Disk Budget</div>
                <div className="mt-1 text-xs font-semibold">
                  {hardware.recommendedVramBudgetMb} / {hardware.totalRamMb} MB
                </div>
                <div className="wb-muted mt-0.5 text-[11px]">
                  {hardware.budgetSource === 'estimated' ? 'Estimated (not measured)' : 'Measured'} ·{' '}
                  {hardware.unifiedMemory ? 'unified' : 'discrete'}
                  {typeof hardware.dedicatedVramMb === 'number' ? ` · VRAM ${hardware.dedicatedVramMb} MB` : ''}
                  {typeof hardware.sharedGpuMemoryMb === 'number' && hardware.sharedGpuMemoryMb > 0 ? ` · Shared ${hardware.sharedGpuMemoryMb} MB` : ''}
                  {typeof hardware.freeDiskMb === 'number' ? ` · Free disk ${hardware.freeDiskMb} MB` : ''}
                </div>
              </div>
              <div className="wb-panel-alt rounded-lg border p-3">
                <div className="wb-muted text-[11px] uppercase">Inference Backends</div>
                <div className="mt-1 text-xs font-semibold">{hardware.inferenceBackends.join(', ') || 'none'}</div>
                <div className="wb-muted mt-0.5 text-[11px]">Default: {hardware.defaultInferenceBackend}</div>
              </div>
              <div className="wb-panel-alt rounded-lg border p-3">
                <div className="wb-muted text-[11px] uppercase">Local Training</div>
                <div className="mt-1 text-xs font-semibold">
                  {localSupported ? hardware.trainingSupport.supportedBackends.join(', ') : 'Notebook export only'}
                </div>
                <div className="wb-muted mt-0.5 text-[11px]">
                  uv {hardware.probe?.uvAvailable ? 'found' : 'not found'} · never a silent cloud fallback
                </div>
              </div>
            </div>
            {!localSupported && hardware.trainingSupport.unsupportedReason && (
              <p role="status" className="mt-3 flex items-start gap-2 rounded-lg border px-3 py-2 text-xs" style={{ borderColor: 'var(--wb-warn)' }}>
                <ShieldAlert size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
                <span>{hardware.trainingSupport.unsupportedReason}</span>
              </p>
            )}
            {hardware.probe && hardware.probe.probeErrors.length > 0 && (
              <details className="wb-muted mt-2 text-[11px]">
                <summary>Probe warnings ({hardware.probe.probeErrors.length})</summary>
                <ul className="mt-1 list-disc pl-5">
                  {hardware.probe.probeErrors.map((e) => (
                    <li key={e}>{e}</li>
                  ))}
                </ul>
              </details>
            )}
            {hardware.acceleratorDiagnostics && !hardware.acceleratorDiagnostics.available && (
              <p role="status" className="mt-2 rounded-lg border px-3 py-2 text-xs" style={{ borderColor: 'var(--wb-warn)' }}>
                {hardware.acceleratorDiagnostics.summary}{' '}
                {hardware.acceleratorDiagnostics.localAlternative}
              </p>
            )}
            {!hardware.trustedSignerConfigured && (
              <p role="status" className="mt-2 rounded border px-2 py-1.5 text-xs" style={{ borderColor: 'var(--wb-warn)' }}>
                No trusted receipt signer is configured: SelfForge promotion and rollback will be refused. Set{' '}
                <code>AGENT_OS_WORKBENCH_TRUSTED_SIGNERS</code> and restart the Panel.
              </p>
            )}
          </>
        )}
      </section>

      {/* Local Models: Import & Explicit Download Consent (Sprint 37.6.0) ------------------------------ */}
      <section className="wb-panel rounded-xl border p-5" aria-labelledby="forge-local-models-heading">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 id="forge-local-models-heading" className="text-sm font-semibold">
            Local Models — Import &amp; Explicit Download ({localModels?.total ?? 0})
          </h3>
          <span className="wb-muted text-[11px]">Planning estimates only — runtime weights verified by managed server</span>
        </div>
        {modelAnnouncement && (
          <p role="status" aria-live="polite" className="mt-2 text-xs">
            {modelAnnouncement}
          </p>
        )}
        <div className="mt-3 grid gap-4 lg:grid-cols-2">
          <div className="wb-panel-alt space-y-2 rounded-lg border p-3 text-xs">
            <div className="font-medium">Import local artifact (GGUF, safetensors, MLX)</div>
            <label className="grid gap-1">
              <span>Local file or directory path</span>
              <input
                className="wb-input"
                value={modelImportPath}
                onChange={(e) => setModelImportPath(e.target.value)}
                placeholder="C:\models\qwen2.5-coder-3b-q4_k_m.gguf"
              />
            </label>
            <label className="grid gap-1">
              <span>Model ID (optional)</span>
              <input
                className="wb-input"
                value={modelImportId}
                onChange={(e) => setModelImportId(e.target.value)}
                placeholder="my-local-model"
              />
            </label>
            <button
              type="button"
              className="wb-btn wb-btn-primary"
              disabled={loading || modelBusy || !modelImportPath.trim()}
              onClick={() => void handleImportLocalModel()}
            >
              {modelBusy ? 'Working…' : 'Import Model'}
            </button>
          </div>

          <div className="wb-panel-alt space-y-2 rounded-lg border p-3 text-xs">
            <div className="font-medium">Curated download (explicit consent &amp; pinned SHA-256)</div>
            <label className="grid gap-1">
              <span>Curated model</span>
              <select
                className="wb-input"
                value={selectedCatalogId}
                onChange={(e) => {
                  setSelectedCatalogId(e.target.value);
                  setDlConsent(false);
                  setDlLicenseConsent(false);
                }}
              >
                {curatedCatalog.length === 0 && <option value="">No catalog entries loaded</option>}
                {curatedCatalog.map((c) => (
                  <option key={c.catalogId} value={c.catalogId}>
                    {c.displayName} ({c.license})
                  </option>
                ))}
              </select>
            </label>
            {(() => {
              const entry = curatedCatalog.find((c) => c.catalogId === selectedCatalogId);
              if (!entry) return null;
              return (
                <div className="wb-muted space-y-1 text-[11px]">
                  <div>Source: {entry.source} · License: {entry.license} · Format: {entry.format.toUpperCase()} · Size: {Math.round(entry.sizeBytes / (1024 * 1024))} MB</div>
                  <div className="break-all">SHA-256: <code>{entry.expectedSha256}</code></div>
                </div>
              );
            })()}
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={dlConsent} onChange={(e) => setDlConsent(e.target.checked)} />
              <span>I consent to download this model from its stated source.</span>
            </label>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={dlLicenseConsent} onChange={(e) => setDlLicenseConsent(e.target.checked)} />
              <span>I accept the model license terms shown above.</span>
            </label>
            <button
              type="button"
              className="wb-btn"
              disabled={loading || modelBusy || !selectedCatalogId || !dlConsent || !dlLicenseConsent}
              onClick={() => void handleDownloadCuratedModel()}
            >
              Download Verified Model
            </button>
          </div>
        </div>
        {localModels && localModels.data.length > 0 && (
          <ul className="mt-3 space-y-1.5 text-xs">
            {localModels.data.map((m) => (
              <li key={m.modelId} className="wb-panel-alt flex flex-wrap items-center justify-between gap-2 rounded border px-3 py-2">
                <span>
                  <strong>{m.modelId}</strong> · {m.format.toUpperCase()} · {m.source}
                </span>
                <span className="wb-muted font-mono text-[11px]">sha256:{m.sha256.slice(0, 12)}…</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* Grants & capture ---------------------------------------------------------------------- */}
      {/* Managed Local Model Servers ----------------------------------------------------------- */}
      <section className="wb-panel rounded-xl border p-5" aria-labelledby="forge-servers-heading">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 id="forge-servers-heading" className="text-sm font-semibold">
            Managed Local Model Servers
          </h3>
          <span className="wb-muted text-xs">
            The Panel spawns the server on 127.0.0.1, picks the port and hashes the served file itself. An evaluation is{' '}
            <code>verified_managed_server</code> only when its endpoint is that live child serving the evaluated artifact; promotion
            policy: <code>{serversInfo?.endpointPolicy ?? 'verified_required'}</code>.
          </span>
        </div>
        {serversInfo && !serversInfo.configured && (
          <p className="wb-muted mt-2 text-xs" role="status">
            Not available: {serversInfo.reason}
          </p>
        )}
        {serversInfo?.configured && (
          <><label className="mt-3 block text-xs">Server profile for local agents
            <select className={inputClass} value={launchProfile} onChange={e => setLaunchProfile(e.target.value)}>
              <option value="">Standard launch without agent binding</option>
              {profiles.filter(p => p.backend === 'llama-server' && !p.chatTemplateOverride).map(p =>
                <option key={p.profileDigest} value={p.modelId}>{p.modelId} · {shortDigest(p.profileDigest)}</option>)}
            </select>
          </label>
          <p className="wb-muted text-xs">Select the generation’s saved profile before starting its model or training run.</p>
          <form
            className="mt-3 flex flex-wrap items-end gap-2 text-xs"
            onSubmit={(e) => {
              e.preventDefault();
              void startServer({ modelPath: serveForm.modelPath.trim(), ...(serveForm.modelId.trim() ? { modelId: serveForm.modelId.trim() } : {}) });
            }}
          >
            <label className="flex flex-col gap-1">
              <span className="wb-muted">Model path (inside {serversInfo.modelStores.join(', ') || 'no model store'})</span>
              <input className={inputClass} value={serveForm.modelPath} onChange={(e) => setServeForm((f) => ({ ...f, modelPath: e.target.value }))} placeholder="/path/to/model.gguf" />
            </label>
            <label className="flex flex-col gap-1">
              <span className="wb-muted">Model id (optional)</span>
              <input className={inputClass} value={serveForm.modelId} onChange={(e) => setServeForm((f) => ({ ...f, modelId: e.target.value }))} placeholder="my-model" />
            </label>
            <button type="submit" className="wb-btn wb-btn-accent px-2 py-1" disabled={busy || !serveForm.modelPath.trim()}>
              Start server
            </button>
          </form></>
        )}
        <div className="mt-3 overflow-x-auto">
          <table className="w-full text-left text-xs">
            <caption className="sr-only">Managed local model servers</caption>
            <thead className="wb-muted text-[11px] uppercase">
              <tr>
                <th scope="col" className="py-1 pr-2">Model</th>
                <th scope="col" className="py-1 pr-2">Endpoint</th>
                <th scope="col" className="py-1 pr-2">State</th>
                <th scope="col" className="py-1 pr-2">Artifact SHA-256</th>
                <th scope="col" className="py-1 pr-2">Identity</th>
                <th scope="col" className="py-1">Actions</th>
              </tr>
            </thead>
            <tbody>
              {(serversInfo?.servers.length ?? 0) === 0 && (
                <tr>
                  <td colSpan={6} className="wb-muted py-2">No Panel-managed model servers.</td>
                </tr>
              )}
              {serversInfo?.servers.map((s) => {
                const identity = serverIdentity[s.serverId];
                const live = s.state === 'running' || s.state === 'starting';
                return (
                  <tr key={s.serverId} className="border-t" style={{ borderColor: 'var(--wb-border)' }}>
                    <td className="py-1.5 pr-2 font-medium">
                      {s.modelId}
                      {s.runId && <span className="wb-muted"> ({s.runId})</span>}
                    </td>
                    <td className="py-1.5 pr-2 font-mono text-[11px]">{s.baseUrl}</td>
                    <td className="py-1.5 pr-2" title={s.error}>
                      {s.state}
                      {s.error && <span className="wb-muted"> — {s.error.slice(0, 80)}</span>}
                    </td>
                    <td className="py-1.5 pr-2 font-mono text-[11px]">{s.artifactDigest.slice(0, 12)}…</td>
                    <td className="py-1.5 pr-2" title={identity?.reason}>
                      {identity ? <code>{identity.kind}</code> : <span className="wb-muted">not checked</span>}
                    </td>
                    <td className="py-1.5">
                      <div className="flex gap-1">
                        {s.state === 'running' && (
                          <button
                            type="button"
                            className="wb-btn px-2 py-0.5"
                            disabled={busy}
                            onClick={() => void act(async () => {
                              const r = await post<{ identity: EndpointIdentity }>('/api/forge/servers/verify', { baseUrl: s.baseUrl, modelId: s.modelId });
                              setServerIdentity((prev) => ({ ...prev, [s.serverId]: r.identity }));
                              return `${s.modelId}: ${r.identity.kind}${r.identity.reason ? ` (${r.identity.reason})` : ''}.`;
                            })}
                          >
                            Verify
                          </button>
                        )}
                        {live && (
                          <button
                            type="button"
                            className="wb-btn px-2 py-0.5"
                            disabled={busy}
                            onClick={() => void act(async () => {
                              await post('/api/forge/servers/stop', { serverId: s.serverId });
                              await loadAll();
                              return `Stopped ${s.modelId}.`;
                            })}
                          >
                            Stop
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {/* Grants & background capture ----------------------------------------------------------- */}
      <section className="wb-panel rounded-xl border p-5" aria-labelledby="forge-grants-heading">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 id="forge-grants-heading" className="flex items-center gap-2 text-sm font-semibold">
            <KeyRound size={15} aria-hidden="true" /> Data Grants &amp; Background Capture
          </h3>
          <div className="flex items-center gap-2">
            <span className="wb-badge" aria-live="polite">
              Capture {hardware?.capture.enabled ? 'ON' : 'OFF'} · {hardware?.capture.queuedCount ?? 0} queued
            </span>
            <button type="button" className="wb-btn" disabled={busy} onClick={() => void toggleCapture()}>
              {hardware?.capture.enabled ? 'Disable capture' : 'Enable capture'}
            </button>
            <button type="button" className="wb-btn" disabled={busy || !hardware?.capture.queuedCount} onClick={() => void flushCapture()}>
              Flush
            </button>
          </div>
        </div>
        <p className="wb-muted mt-1 text-xs">
          Capture is off by default, needs an active <code>background-capture</code> grant, stays in the gitignored{' '}
          <code>.agent-os/forge/</code> folder, and never grants training or export rights on its own.
        </p>

        <div className="mt-3 grid gap-2 sm:grid-cols-3">
          <Field label="Purpose">
            <select className={inputClass} value={grantPurpose} onChange={(e) => setGrantPurpose(e.target.value as GrantPurpose)}>
              <option value="background-capture">background-capture</option>
              <option value="local-training">local-training</option>
              <option value="notebook-export">notebook-export</option>
              <option value="provider-reuse">provider-reuse</option>
            </select>
          </Field>
          <Field label="Eligible sources (comma-separated, * for all)">
            <input className={inputClass} value={grantSources} onChange={(e) => setGrantSources(e.target.value)} placeholder="src, docs" />
          </Field>
          {DATA_BOUND_PURPOSES.has(grantPurpose) && (
            <Field label="Bound dataset">
              <select className={inputClass} value={grantDatasetId} onChange={(e) => setGrantDatasetId(e.target.value)}>
                <option value="">Select dataset…</option>
                {allDatasets.map((d) => (
                  <option key={d.datasetId} value={d.datasetId}>
                    {d.datasetId} ({shortDigest(d.manifestDigest)})
                  </option>
                ))}
              </select>
            </Field>
          )}
          {grantPurpose === 'local-training' && (
            <>
              <Field label="Pin base model (optional)">
                <input className={inputClass} value={grantBaseModel} onChange={(e) => setGrantBaseModel(e.target.value)} placeholder="Qwen/Qwen3-8B" />
              </Field>
              <Field label="Pin recipe (optional)">
                <select className={inputClass} value={grantRecipe} onChange={(e) => setGrantRecipe(e.target.value)}>
                  <option value="">Any</option>
                  <option value="sft-lora">sft-lora</option>
                  <option value="sft-qlora">sft-qlora</option>
                  <option value="dpo-lora">dpo-lora</option>
                  <option value="orpo-lora">orpo-lora</option>
                  <option value="grpo-lora">grpo-lora</option>
                </select>
              </Field>
            </>
          )}
        </div>
        <div className="mt-2 flex justify-end">
          <button type="button" className="wb-btn wb-btn-accent" disabled={busy} onClick={() => void issueGrant()}>
            Issue grant
          </button>
        </div>

        <div className="mt-3 overflow-x-auto">
          <table className="w-full text-left text-xs">
            <caption className="sr-only">Forge data grants for the active workspace</caption>
            <thead className="wb-muted text-[11px] uppercase">
              <tr>
                <th scope="col" className="py-1 pr-2">Grant</th>
                <th scope="col" className="py-1 pr-2">Purpose</th>
                <th scope="col" className="py-1 pr-2">Sources</th>
                <th scope="col" className="py-1 pr-2">Dataset</th>
                <th scope="col" className="py-1 pr-2">Status</th>
                <th scope="col" className="py-1">Actions</th>
              </tr>
            </thead>
            <tbody>
              {grants.length === 0 && (
                <tr>
                  <td colSpan={6} className="wb-muted py-2">No grants issued.</td>
                </tr>
              )}
              {grants.map((g) => (
                <tr key={g.grantId} className="border-t" style={{ borderColor: 'var(--wb-border)' }}>
                  <td className="py-1.5 pr-2 font-mono text-[11px]">{g.grantId.slice(0, 12)}</td>
                  <td className="py-1.5 pr-2">{g.purpose}</td>
                  <td className="py-1.5 pr-2">{g.eligibleSources.join(', ')}</td>
                  <td className="py-1.5 pr-2 font-mono text-[11px]">{g.datasetId ?? '—'}</td>
                  <td className="py-1.5 pr-2">
                    {g.revokedAt ? `revoked (${g.revocationReason ?? 'owner'})` : Date.parse(g.expiresAt) <= Date.now() ? 'expired' : 'active'}
                  </td>
                  <td className="py-1.5">
                    {!g.revokedAt && (
                      <div className="flex gap-1">
                        <button type="button" className="wb-btn px-2 py-0.5" disabled={busy} onClick={() => void revokeGrant(g, false)}>
                          Revoke
                        </button>
                        <button type="button" className="wb-btn px-2 py-0.5" disabled={busy} onClick={() => void revokeGrant(g, true)}>
                          Revoke + withdraw data
                        </button>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Datasets ------------------------------------------------------------------------------ */}
      <section className="wb-panel rounded-xl border p-5" aria-labelledby="forge-ds-heading">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 id="forge-ds-heading" className="flex items-center gap-2 text-sm font-semibold">
            <Database size={15} aria-hidden="true" /> Datasets
          </h3>
          <div className="flex items-center gap-2">
            <label className="flex items-center gap-1 text-xs">
              <input type="checkbox" checked={includeGitHistory} onChange={(e) => setIncludeGitHistory(e.target.checked)} />
              Include git history
            </label>
            <button type="button" className="wb-btn wb-btn-accent" disabled={busy} onClick={() => void compileRepoDataset()}>
              Compile from repository
            </button>
          </div>
        </div>
        <p className="wb-muted mt-1 text-xs">
          Compiled and captured rows start without training rights. <strong>Permit</strong> records your approval for local
          training and notebook export, re-digests the dataset, and then needs a fresh data-bound grant. Continuous
          improvement policies default to <code>off</code> with no preselected export, sharing, or promotion.
        </p>
        <div className="mt-3 overflow-x-auto">
          <table className="w-full text-left text-xs">
            <caption className="sr-only">Compiled Forge datasets</caption>
            <thead className="wb-muted text-[11px] uppercase">
              <tr>
                <th scope="col" className="py-1 pr-2">Dataset</th>
                <th scope="col" className="py-1 pr-2">Created</th>
                <th scope="col" className="py-1 pr-2">Rows</th>
                <th scope="col" className="py-1 pr-2">Filtered</th>
                <th scope="col" className="py-1 pr-2">Digest</th>
                <th scope="col" className="py-1">Actions</th>
              </tr>
            </thead>
            <tbody>
              {datasets.data.length === 0 && (
                <tr>
                  <td colSpan={6} className="wb-muted py-2">No datasets compiled yet.</td>
                </tr>
              )}
              {datasets.data.map((d) => (
                <tr key={d.datasetId} className="border-t" style={{ borderColor: 'var(--wb-border)' }}>
                  <td className="py-1.5 pr-2 font-mono text-[11px]">{d.datasetId}</td>
                  <td className="py-1.5 pr-2">{new Date(d.createdAt).toLocaleString()}</td>
                  <td className="py-1.5 pr-2">
                    {Object.entries(d.rowCounts)
                      .map(([k, v]) => `${k} ${v}`)
                      .join(' · ')}
                  </td>
                  <td className="py-1.5 pr-2 text-[11px]">
                    {d.rejectedPreview && d.rejectedPreview.length > 0 ? (
                      <span
                        title={d.rejectedPreview
                          .map((r) => `${r.reason}: ${r.count}`)
                          .join(', ')}
                      >
                        {d.rejectedPreview.map((r) => `${r.reason} (${r.count})`).join(' · ')}
                      </span>
                    ) : (
                      <span className="wb-muted">—</span>
                    )}
                  </td>
                  <td className="py-1.5 pr-2 font-mono text-[11px]">{shortDigest(d.manifestDigest)}</td>
                  <td className="py-1.5">
                    <div className="flex gap-1">
                      <button type="button" className="wb-btn px-2 py-0.5" disabled={busy} onClick={() => void permitDataset(d)}>
                        Permit training
                      </button>
                      <button type="button" className="wb-btn px-2 py-0.5" onClick={() => void copyDigest(d.manifestDigest)}>
                        Copy digest
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <Pager page={datasets.page} total={datasets.total} label="Datasets" onPage={setDatasetPage} />
      </section>

      {/* Notebook export ----------------------------------------------------------------------- */}
      <section className="wb-panel rounded-xl border p-5" aria-labelledby="forge-nb-heading">
        <h3 id="forge-nb-heading" className="flex items-center gap-2 text-sm font-semibold">
          <Download size={15} aria-hidden="true" /> Notebook Export (Colab / Kaggle)
        </h3>
        <div className="mt-3 grid gap-2 sm:grid-cols-3">
          <Field label="Target">
            <select className={inputClass} value={nbTarget} onChange={(e) => setNbTarget(e.target.value as 'colab' | 'kaggle')}>
              <option value="colab">Colab</option>
              <option value="kaggle">Kaggle</option>
            </select>
          </Field>
          <Field label="Recipe">
            <select className={inputClass} value={nbRecipe} onChange={(e) => setNbRecipe(e.target.value)}>
              <option value="sft-lora">sft-lora</option>
              <option value="sft-qlora">sft-qlora</option>
              <option value="dpo-lora">dpo-lora</option>
              <option value="grpo-lora">grpo-lora</option>
            </select>
          </Field>
          <Field label="Base model">
            <input className={inputClass} value={nbModel} onChange={(e) => setNbModel(e.target.value)} />
          </Field>
          <Field label="Data">
            <select className={inputClass} value={nbMode} onChange={(e) => setNbMode(e.target.value as 'synthetic' | 'dataset')}>
              <option value="synthetic">Synthetic sample only</option>
              <option value="dataset">Embed a granted dataset</option>
            </select>
          </Field>
          {nbMode === 'dataset' && (
            <>
              <Field label="Dataset">
                <select className={inputClass} value={nbDatasetId} onChange={(e) => setNbDatasetId(e.target.value)}>
                  <option value="">Select dataset…</option>
                  {allDatasets.map((d) => (
                    <option key={d.datasetId} value={d.datasetId}>
                      {d.datasetId}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="notebook-export grant">
                <select className={inputClass} value={nbGrantId} onChange={(e) => setNbGrantId(e.target.value)}>
                  <option value="">Select grant…</option>
                  {notebookGrants.map((g) => (
                    <option key={g.grantId} value={g.grantId}>
                      {g.grantId.slice(0, 12)}
                    </option>
                  ))}
                </select>
              </Field>
            </>
          )}
        </div>
        <div className="mt-2 grid gap-2 sm:grid-cols-3">
          <Field label="Model revision">
            <input className={inputClass} placeholder="main" value={nbRevision} onChange={e => setNbRevision(e.target.value)} />
          </Field>
          <Field label="Tokenizer revision">
            <input className={inputClass} placeholder="Same as model" value={nbTokenizer} onChange={e => setNbTokenizer(e.target.value)} />
          </Field>
          <Field label="Training seed">
            <input className={inputClass} type="number" min="0" max="2147483647" step="1" value={nbSeed} onChange={e => setNbSeed(e.target.value)} />
          </Field>
        </div>
        <p className="wb-muted mt-2 text-[11px]">
          Use commit IDs for reproducible revisions. Only training rows go into dataset notebooks.
          Keep holdouts local. External runs cannot establish Windows GPU support.
        </p>
        {nbDownload && (
          <div className="wb-muted mt-2 space-y-2 break-words rounded border p-3 text-xs" style={{ borderColor: 'var(--wb-border)' }}>
            <strong>Last generated package</strong> {nbDownload.packageManifest.packageId} · {nbDownload.packageManifest.destination}
            {' · '}{nbDownload.packageManifest.recipe} · {nbDownload.datasetId || 'synthetic'} · {nbDownload.rowCount} rows
            <p>{nbDownload.packageManifest.baseModel} at {nbDownload.packageManifest.baseRevision} · tokenizer {nbDownload.packageManifest.tokenizerRevision}
              {' · '}seed {nbDownload.packageManifest.seed} · dependencies {nbDownload.packageManifest.approvedEnvLock}</p>
            <p>Expected files include {nbDownload.packageManifest.expectedOutputPaths.join(', ')}.</p>
            {nbDownload.datasetId && (
              <>
                <Field label="Returned adapter folder on this computer">
                  <input className={inputClass} value={adapterDir} onChange={e => setAdapterDir(e.target.value)} />
                </Field>
                <button type="button" className="wb-btn" disabled={busy || !adapterDir.trim()} onClick={() => void importAdapter()}>
                  Import candidate for this package
                </button>
              </>
            )}
          </div>
        )}
        <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
          {nbDownload && (
            <a className="wb-btn" href={nbDownload.downloadPath} download={nbDownload.filename} title={`sha256 ${nbDownload.sha256}`}>
              <Download size={13} aria-hidden="true" /> {nbDownload.filename}
            </a>
          )}
          <button type="button" className="wb-btn wb-btn-accent" disabled={busy || !nbSeed || !Number.isInteger(Number(nbSeed)) || Number(nbSeed) < 0 || Number(nbSeed) > 2147483647} onClick={() => void exportNotebook()}>
            Generate notebook
          </button>
        </div>
      </section>

      {/* Tune, quantize & qualify -------------------------------------------------------------- */}
      <section className="wb-panel rounded-xl border p-5" aria-labelledby="forge-tune-heading">
        <h3 id="forge-tune-heading" className="text-sm font-semibold">Runtime Profile, Memory Check &amp; Qualification</h3>
        <div className="mt-3 grid gap-2 sm:grid-cols-5">
          <Field label="Model ID">
            <input className={inputClass} value={tuneModel} onChange={(e) => setTuneModel(e.target.value)} />
          </Field>
          <Field label="Backend">
            <select className={inputClass} value={tuneBackend} onChange={(e) => setTuneBackend(e.target.value as (typeof CHAT_BACKENDS)[number])}>
              {CHAT_BACKENDS.map((b) => (
                <option key={b} value={b}>{b}</option>
              ))}
            </select>
          </Field>
          <Field label="Quantization">
            <select className={inputClass} value={tuneQuant} onChange={(e) => setTuneQuant(e.target.value as (typeof QUANT_FORMATS)[number])}>
              {QUANT_FORMATS.map((q) => (
                <option key={q} value={q}>{q}</option>
              ))}
            </select>
          </Field>
          <Field label="Context tokens">
            <input className={inputClass} type="number" min={512} max={262144} value={tuneContext} onChange={(e) => setTuneContext(Number(e.target.value))} />
          </Field>
          <Field label="Parameters (billions)">
            <input className={inputClass} type="number" min={0.05} step={0.1} value={tuneParamsB} onChange={(e) => setTuneParamsB(e.target.value)} />
          </Field>
        </div>
        <div className="mt-2 grid gap-2 sm:grid-cols-6">
          <Field label="KV-cache quant">
            <select className={inputClass} value={tuneKvCache} onChange={(e) => setTuneKvCache(e.target.value as 'f16' | 'q8_0' | 'q4_0')}>
              <option value="f16">f16</option>
              <option value="q8_0">q8_0</option>
              <option value="q4_0">q4_0</option>
            </select>
          </Field>
          <Field label="GPU layers">
            <div className="flex items-center gap-2">
              <label className="flex items-center gap-1 text-xs whitespace-nowrap">
                <input type="checkbox" checked={tuneGpuAuto} onChange={(e) => setTuneGpuAuto(e.target.checked)} />
                auto
              </label>
              <input
                className={inputClass}
                type="number"
                min={0}
                max={1024}
                disabled={tuneGpuAuto}
                value={tuneGpuLayers}
                onChange={(e) => setTuneGpuLayers(Number(e.target.value))}
              />
            </div>
          </Field>
          <Field label="Temperature">
            <input className={inputClass} type="number" min={0} max={2} step={0.05} value={tuneTemperature} onChange={(e) => setTuneTemperature(Number(e.target.value))} />
          </Field>
          <Field label="Top-P">
            <input className={inputClass} type="number" min={0.01} max={1} step={0.01} value={tuneTopP} onChange={(e) => setTuneTopP(Number(e.target.value))} />
          </Field>
          <Field label="Min-P">
            <input className={inputClass} type="number" min={0} max={1} step={0.01} value={tuneMinP} onChange={(e) => setTuneMinP(Number(e.target.value))} />
          </Field>
          <Field label="Max tokens">
            <input className={inputClass} type="number" min={16} max={32768} step={16} value={tuneMaxTokens} onChange={(e) => setTuneMaxTokens(Number(e.target.value))} />
          </Field>
        </div>
        <div className="mt-2 grid gap-2 sm:grid-cols-2">
          <Field label="System prompt (optional)">
            <textarea
              className={`${inputClass} min-h-[56px]`}
              placeholder="Optional system prompt override..."
              value={tuneSystemPrompt}
              onChange={(e) => setTuneSystemPrompt(e.target.value)}
            />
          </Field>
          <Field label="Chat template override (optional Jinja)">
            <textarea
              className={`${inputClass} min-h-[56px] font-mono`}
              placeholder="Optional Jinja chat template override..."
              value={tuneChatTemplate}
              onChange={(e) => setTuneChatTemplate(e.target.value)}
            />
          </Field>
        </div>
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-col gap-0.5">
            <label className="flex items-center gap-1.5 text-xs">
              <input
                type="checkbox"
                checked={tuneFlashAttention}
                aria-describedby={tuneKvComboInvalid ? 'forge-tune-fa-hint' : undefined}
                onChange={(e) => setTuneFlashAttention(e.target.checked)}
              />
              Flash Attention
            </label>
            {tuneKvComboInvalid && (
              <span id="forge-tune-fa-hint" className="text-xs" style={{ color: 'var(--wb-danger)' }} role="alert">
                A {tuneKvCache} KV cache requires Flash Attention (llama.cpp quantized V cache).
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
          {quantResult && (
            <span className="wb-muted text-xs" role="status">
              {quantResult}
            </span>
          )}
          <button type="button" className="wb-btn" disabled={busy || !Number.isFinite(paramsBillions)} onClick={() => void checkMemory()}>
            Check memory
          </button>
          <button type="button" className="wb-btn wb-btn-accent" disabled={busy || tuneKvComboInvalid} onClick={() => void saveProfile()}>
            Save profile
          </button>
          </div>
        </div>
        {profiles.length > 0 && (
          <ul className="mt-2 space-y-1 text-xs">
            {profiles.map((p) => (
              <li key={p.modelId} className="wb-panel-alt rounded border px-2 py-1">
                <strong>{p.modelId}</strong> · {p.backend} · {p.quant} · ctx {p.contextTokens} · kv {p.kvCacheQuant ?? 'f16'} · gpu {p.gpuLayers ?? 'auto'} · fa {String(p.flashAttention ?? true)} · minP {p.minP ?? 0.05}
                {p.systemPrompt ? ' · sys-prompt' : ''}
                {p.chatTemplateOverride ? ' · custom-template' : ''} ·{' '}
                <span className="font-mono text-[11px]">{shortDigest(p.profileDigest)}</span>
              </li>
            ))}
          </ul>
        )}

        <h4 className="mt-4 text-xs font-semibold">20-task tool-call qualification (loopback model server)</h4>
        <div className="mt-2 grid gap-2 sm:grid-cols-3">
          <Field label="Base URL (loopback, without /v1)">
            <input className={inputClass} value={qualBaseUrl} onChange={(e) => setQualBaseUrl(e.target.value)} />
          </Field>
          <Field label="Served model name">
            <input className={inputClass} value={qualModel} onChange={(e) => setQualModel(e.target.value)} placeholder={tuneModel} />
          </Field>
          <Field label="Backend">
            <select className={inputClass} value={qualBackend} onChange={(e) => setQualBackend(e.target.value as (typeof CHAT_BACKENDS)[number])}>
              {CHAT_BACKENDS.map((b) => (
                <option key={b} value={b}>{b}</option>
              ))}
            </select>
          </Field>
        </div>
        <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
          {qualResult && (
            <span className="text-xs" role="status">
              {qualResult}
            </span>
          )}
          <button type="button" className="wb-btn wb-btn-accent" disabled={busy || !qualBaseUrl.trim() || !qualModel.trim()} onClick={() => void qualify()}>
            Run qualification
          </button>
        </div>
        {qualifications.length > 0 && (
          <ul className="mt-2 space-y-1 text-xs">
            {qualifications.map((q) => (
              <li key={q.reportId} className="wb-panel-alt rounded border px-2 py-1">
                <span className="font-mono text-[11px]">{q.reportId}</span> · {q.endpoint} · {q.passedTasks}/{q.totalTasks} · safety{' '}
                {q.safetyControlsPassed}/{q.safetyControlsTotal} · {q.qualifiedForAutonomousWorktrees ? 'qualified' : 'not qualified'}
              </li>
            ))}
          </ul>
        )}
      </section>

      <PreparationSchedule select={batch => {
        const grant = activeGrants.find(g => g.grantId === batch.preparedGrantId && g.purpose === 'local-training');
        const methods = { 'sft-lora': 'LoRA', 'sft-qlora': 'QLoRA', 'dpo-lora': 'DPO', 'orpo-lora': 'ORPO', 'grpo-lora': 'GRPO' } as const;
        const method = methods[batch.recipe as keyof typeof methods];
        if (!method || !grant || !batch.datasetId || grant.datasetId !== batch.datasetId ||
            grant.manifestDigest !== batch.snapshotDigest || datasetById(batch.datasetId)?.manifestDigest !== batch.snapshotDigest ||
            grant.baseModel !== batch.baseModel || grant.recipe !== batch.recipe) {
          throw new Error('Matching grant or dataset unavailable. Refresh Forge Studio and review permissions.');
        }
        setScheduledBatch(batch.policyMode === 'authorized_local_training' ? batch : undefined);
        setTrainDatasetId(batch.datasetId);
        setTrainGrantId(grant.grantId);
        setTrainModel(batch.baseModel);
        setTrainMethod(method);
      }} />

      {/* Training ------------------------------------------------------------------------------ */}
      <section className="wb-panel rounded-xl border p-5" aria-labelledby="forge-train-heading">
        <h3 id="forge-train-heading" className="flex items-center gap-2 text-sm font-semibold">
          <Play size={15} aria-hidden="true" /> Local Training
        </h3>
        {!localSupported && (
          <p className="wb-muted mt-1 text-xs" role="status">
            Local training is not available on this machine. Use Notebook Export instead.
          </p>
        )}
        <fieldset disabled={!localSupported || busy} className="mt-3 grid gap-2 sm:grid-cols-4">
          <legend className="sr-only">Start a training run</legend>
          <Field label="Dataset">
            <select
              className={inputClass}
              value={trainDatasetId}
              onChange={(e) => {
                setTrainDatasetId(e.target.value);
                setTrainGrantId('');
              }}
            >
              <option value="">Select dataset…</option>
              {allDatasets.map((d) => (
                <option key={d.datasetId} value={d.datasetId}>
                  {d.datasetId} ({shortDigest(d.manifestDigest)})
                </option>
              ))}
            </select>
          </Field>
          <Field label="local-training grant">
            <select className={inputClass} value={trainGrantId} onChange={(e) => setTrainGrantId(e.target.value)}>
              <option value="">Select grant…</option>
              {trainingGrants.map((g) => (
                <option key={g.grantId} value={g.grantId}>
                  {g.grantId.slice(0, 12)}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Base model">
            <input className={inputClass} value={trainModel} onChange={(e) => setTrainModel(e.target.value)} />
          </Field>
          <Field label="Backend">
            <select className={inputClass} value={trainBackend} onChange={(e) => setTrainBackend(e.target.value)}>
              {trainableBackends.map((b) => (
                <option key={b} value={b}>{b}</option>
              ))}
            </select>
          </Field>
          <Field label="Method">
            <select className={inputClass} value={trainMethod} onChange={(e) => setTrainMethod(e.target.value as 'LoRA' | 'QLoRA' | 'DPO' | 'ORPO' | 'GRPO')}>
              <option value="LoRA">LoRA</option>
              <option value="QLoRA">QLoRA</option>
              <option value="DPO">DPO</option>
              <option value="ORPO">ORPO</option>
              <option value="GRPO">GRPO</option>
            </select>
          </Field>
          <Field label="Epochs">
            <input className={inputClass} type="number" min={1} max={20} value={trainEpochs} onChange={(e) => setTrainEpochs(Number(e.target.value))} />
          </Field>
          <Field label="LoRA rank">
            <input className={inputClass} type="number" min={1} max={256} value={trainRank} onChange={(e) => setTrainRank(Number(e.target.value))} />
          </Field>
          <Field label="Learning rate">
            <input className={inputClass} value={trainLr} onChange={(e) => setTrainLr(e.target.value)} />
          </Field>
        </fieldset>
        {scheduledBatch ? <div className="mt-2 space-y-2 text-xs">
          <p className="break-all">Authorize one local run on AC power when idle for {scheduledBatch.datasetId} · {scheduledBatch.baseModel}
            {' · '}{scheduledBatch.recipe} · grant {scheduledBatch.preparedGrantId} · manifest {scheduledBatch.snapshotDigest}.
            Check the settings above. The candidate requires independent review before promotion.</p>
          <button type="button" className="wb-btn" disabled={busy} onClick={() => setScheduledBatch(undefined)}>Clear selection</button>
          <button type="button" className="wb-btn wb-btn-accent" disabled={!localSupported || busy || trainGrantId !== scheduledBatch.preparedGrantId}
            onClick={() => void startTraining(scheduledBatch)}>Authorize this run when idle</button>
        </div> : <div className="mt-2 flex justify-end">
          <button type="button" className="wb-btn wb-btn-accent" disabled={!localSupported || busy} onClick={() => void startTraining()}>
            <Play size={13} aria-hidden="true" /> Start training
          </button>
        </div>}

        <div className="mt-4 overflow-x-auto">
          <table className="w-full text-left text-xs">
            <caption className="sr-only">Training runs</caption>
            <thead className="wb-muted text-[11px] uppercase">
              <tr>
                <th scope="col" className="py-1 pr-2">Run</th>
                <th scope="col" className="py-1 pr-2">Model</th>
                <th scope="col" className="py-1 pr-2">Status</th>
                <th scope="col" className="py-1 pr-2">Last step</th>
                <th scope="col" className="py-1">Actions</th>
              </tr>
            </thead>
            <tbody aria-live="polite">
              {runs.data.length === 0 && (
                <tr>
                  <td colSpan={5} className="wb-muted py-2">No training runs yet.</td>
                </tr>
              )}
              {runs.data.map((listed) => {
                const run = streams[listed.runId] ?? listed;
                const last = run.telemetry[run.telemetry.length - 1];
                const terminal = TERMINAL_STATUSES.has(run.status);
                return (
                  <tr key={run.runId} className="border-t align-top" style={{ borderColor: 'var(--wb-border)' }}>
                    <td className="py-1.5 pr-2 font-mono text-[11px]">{run.runId}</td>
                    <td className="py-1.5 pr-2">
                      {run.baseModel}
                      <div className="wb-muted text-[11px]">{run.backend}</div>
                    </td>
                    <td className="py-1.5 pr-2">
                      <span className="wb-badge">{run.status}</span>
                      {(run.error || run.unsupportedReason) && (
                        <div className="mt-1 text-[11px]" style={{ color: 'var(--wb-danger)' }}>
                          {run.error ?? run.unsupportedReason}
                        </div>
                      )}
                    </td>
                    <td className="py-1.5 pr-2">
                      {last ? `step ${last.step} · loss ${last.loss.toFixed(4)} · ${Math.round(last.tokensPerSec)} tok/s · ${last.memoryMb} MB` : '—'}
                    </td>
                    <td className="py-1.5">
                      <div className="flex flex-wrap gap-1">
                        {!terminal && run.status !== 'cancelling' && (
                          <button type="button" className="wb-btn px-2 py-0.5" disabled={busy} onClick={() => void cancelRun(run)}>
                            <Square size={11} aria-hidden="true" /> Cancel
                          </button>
                        )}
                        {(run.status === 'cancelled' || run.status === 'failed' || run.status === 'interrupted' || run.status === 'memory_exhausted') && (
                          <button type="button" className="wb-btn px-2 py-0.5" disabled={busy} onClick={() => void resumeRun(run)}>
                            {run.checkpoint ? 'Resume from step ' + run.checkpoint.step : 'Restart from beginning'}
                          </button>
                        )}
                        {run.status === 'completed' && (
                          <>
                            <button type="button" className="wb-btn px-2 py-0.5" disabled={busy} onClick={() => void mergeRun(run)}>
                              Merge + {tuneQuant}
                            </button>
                            <button
                              type="button"
                              className="wb-btn px-2 py-0.5"
                              disabled={busy || !serversInfo?.configured}
                              title={serversInfo?.configured ? 'Serve this run\'s final artifact on a Panel-managed loopback server' : serversInfo?.reason}
                              onClick={() => void startServer({ runId: run.runId })}
                            >
                              Serve
                            </button>
                            <button
                              type="button"
                              className="wb-btn px-2 py-0.5"
                              disabled={busy || !selfForge?.baselineFrozen}
                              title={selfForge?.baselineFrozen ? undefined : 'Freeze a baseline first'}
                              onClick={() => setEvalRun(run)}
                            >
                              Evaluate
                            </button>
                            <button
                              type="button"
                              className="wb-btn px-2 py-0.5"
                              disabled={busy || !selfForge?.baselineFrozen}
                              onClick={() => {
                                setPromoteForm((f) => ({ ...f, evalReportId: lastEvalReportId[run.runId] ?? f.evalReportId }));
                                setGainEvidence('');
                                setPromoteRun(run);
                              }}
                            >
                              <ShieldCheck size={11} aria-hidden="true" /> Promote
                            </button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <Pager page={runs.page} total={runs.total} label="Training runs" onPage={setRunPage} />
      </section>

      {/* SelfForge generations ----------------------------------------------------------------- */}
      <section className="wb-panel rounded-xl border p-5" aria-labelledby="forge-sf-heading">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 id="forge-sf-heading" className="flex items-center gap-2 text-sm font-semibold">
            <ShieldCheck size={15} aria-hidden="true" /> SelfForge Generations
          </h3>
          <button type="button" className="wb-btn" disabled={busy} onClick={() => setFreezeOpen(true)}>
            {selfForge?.baselineFrozen ? 'Re-freeze baseline' : 'Freeze baseline'}
          </button>
        </div>
        <p className="wb-muted mt-1 text-xs">
          Promotion and rollback are gated by the frozen held-out suite, both qualification reports and a signed
          DecisionReceipt over the exact server-computed terms.
        </p>
        <fieldset className="mt-4 space-y-2 rounded-lg border p-3 text-sm" disabled={busy}>
          <legend className="font-semibold">Set up my local agent</legend>
          <p>Give your agent a local ID, start its server with the approved profile and select its generation. This grants no spending, signing or sharing rights.</p>
          <label className="block">Local agent ID
            <input className={inputClass} value={agentId} maxLength={128} placeholder="my-specialist"
              onChange={e => setAgentId(e.target.value)}/>
          </label>
          <label className="block">Approved generation
            <select className={inputClass} value={chosenGeneration} onChange={e => setChosenGeneration(e.target.value)}>
              <option value="">Choose a generation</option>
              {selfForge?.generationHistory.filter(g => g.reviewStatus === 'ok').map(g =>
                <option key={g.generationId} value={g.generationId}>{g.source} · {g.generationId} · {shortDigest(g.artifactDigest)}</option>)}
            </select>
          </label>
          <button className="wb-btn" disabled={!agentId.trim() || !chosenGeneration || !selfForge} onClick={() => void act(async () => {
            await post('/api/forge/selfforge/bind-agent', { agentId: agentId.trim(), targetGenerationId: chosenGeneration,
              expectedStateSeq: selfForge?.stateSeq });
            await loadAll();
            return 'Agent saved. Enter the same ID in Job Trials to test your own service.';
          })}>Verify and bind agent</button>
          {selfForge?.agentBindings?.[agentId.trim()]?.generationId && <>
            <p className="break-all">Current generation · {selfForge.agentBindings[agentId.trim()].generationId}</p>
            <PrivateAgentTask agentId={agentId.trim()} generationId={selfForge.agentBindings[agentId.trim()].generationId}
              key={JSON.stringify([agentId.trim(), selfForge.agentBindings[agentId.trim()].generationId])} />
          </>}
        </fieldset>
        {selfForge?.activeGeneration ? (
          <div className="wb-panel-alt mt-3 rounded-lg border p-3 text-xs">
            Active: <span className="font-mono">{selfForge.activeGeneration.generationId}</span> ({selfForge.activeGeneration.source}) ·
            artifact <span className="font-mono">{shortDigest(selfForge.activeGeneration.artifactDigest)}</span> · state seq{' '}
            {selfForge.stateSeq}
            {selfForge.activeGeneration.reviewStatus === 'review_required' && (
              <div className="mt-1" style={{ color: 'var(--wb-warn)' }}>
                Review required: {selfForge.activeGeneration.reviewReasons.join('; ')}
              </div>
            )}
          </div>
        ) : (
          <p className="wb-muted mt-3 text-xs">No baseline frozen yet.</p>
        )}
        {selfForge && selfForge.generationHistory.length > 0 && (
          <ul className="mt-2 space-y-1 text-xs">
            {selfForge.generationHistory.map((g) => (
              <li key={g.generationId} className="flex flex-wrap items-center justify-between gap-2 rounded border px-2 py-1" style={{ borderColor: 'var(--wb-border)' }}>
                <span>
                  <span className="font-mono">{g.generationId}</span> · {g.source}
                  {g.runId ? ` · run ${g.runId}` : ''} · {new Date(g.createdAt).toLocaleString()}
                  {g.reviewStatus === 'review_required' ? ' · review required' : ''}
                </span>
                {g.generationId !== selfForge.activeGeneration?.generationId && (
                  <button type="button" className="wb-btn px-2 py-0.5" disabled={busy} onClick={() => void previewRollback(g)}>
                    <RotateCcw size={11} aria-hidden="true" /> Roll back
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* Dialogs ------------------------------------------------------------------------------- */}
      {evalRun && (
        <Modal label={`Evaluate ${evalRun.runId}`} onClose={() => setEvalRun(null)}>
          <p className="wb-muted mt-1 text-xs">
            Serve the candidate artifact and the active baseline on loopback endpoints, qualify both first, then run the
            frozen suite. Backend: {tuneBackend}.
          </p>
          <div className="mt-3 grid gap-2 sm:grid-cols-2">
            {(
              [
                ['candidateBaseUrl', 'Candidate base URL'],
                ['candidateModel', 'Candidate served model'],
                ['baselineBaseUrl', 'Baseline base URL'],
                ['baselineModel', 'Baseline served model'],
              ] as const
            ).map(([key, label]) => (
              <Field key={key} label={label}>
                <input className={inputClass} value={evalForm[key]} onChange={(e) => setEvalForm((f) => ({ ...f, [key]: e.target.value }))} />
              </Field>
            ))}
            {(
              [
                ['candidateQualificationReportId', 'Candidate qualification report'],
                ['baselineQualificationReportId', 'Baseline qualification report'],
              ] as const
            ).map(([key, label]) => (
              <Field key={key} label={label}>
                <select className={inputClass} value={evalForm[key]} onChange={(e) => setEvalForm((f) => ({ ...f, [key]: e.target.value }))}>
                  <option value="">Select report…</option>
                  {qualifications.map((q) => (
                    <option key={q.reportId} value={q.reportId}>
                      {q.reportId} ({q.endpoint})
                    </option>
                  ))}
                </select>
              </Field>
            ))}
          </div>
          <div className="mt-4 flex justify-end gap-2">
            <button type="button" className="wb-btn" onClick={() => setEvalRun(null)}>
              Cancel
            </button>
            <button type="button" className="wb-btn wb-btn-accent" disabled={busy} onClick={() => void evaluateRun()}>
              {saving ? 'Evaluating…' : 'Run evaluation'}
            </button>
          </div>
        </Modal>
      )}

      {promoteRun && (
        <Modal label={`Promote ${promoteRun.runId}`} onClose={() => setPromoteRun(null)}>
          <div className="mt-3 grid gap-2 sm:grid-cols-2">
            <Field label="Evaluation report ID">
              <input className={inputClass} value={promoteForm.evalReportId} onChange={(e) => setPromoteForm((f) => ({ ...f, evalReportId: e.target.value }))} placeholder="ev_…" />
            </Field>
            <Field label="Runtime profile">
              <select className={inputClass} value={promoteForm.profileModelId} onChange={(e) => setPromoteForm((f) => ({ ...f, profileModelId: e.target.value }))}>
                <option value="">Select profile…</option>
                {profiles.map((p) => (
                  <option key={p.modelId} value={p.modelId}>
                    {p.modelId}
                  </option>
                ))}
              </select>
            </Field>
            <label className="flex items-center gap-2 text-xs">
              <input
                type="checkbox"
                checked={promoteForm.approveTokenizerChange}
                onChange={(e) => setPromoteForm((f) => ({ ...f, approveTokenizerChange: e.target.checked }))}
              />
              Approve tokenizer change
            </label>
            <label className="flex items-center gap-2 text-xs">
              <input
                type="checkbox"
                checked={promoteForm.approveTemplateChange}
                onChange={(e) => setPromoteForm((f) => ({ ...f, approveTemplateChange: e.target.checked }))}
              />
              Approve chat-template change
            </label>
          </div>
          <Field label="Measured gain evidence (JSON, optional for ordinary promotion)">
            <textarea className={inputClass} rows={4} maxLength={120000} value={gainEvidence} onChange={e => setGainEvidence(e.target.value)} />
          </Field>
          <p className="wb-muted mt-2 text-xs">
            {gainEvidence.trim()
              ? 'Use two disjoint 30-task batches. A separate trusted reviewer must verify the trial log, fixed skills and predeclared metric, then sign the same terms.'
              : 'Ordinary promotion checks the stored evaluation. It records no claim of improved model weights.'}
          </p>
          <div className="mt-4 flex justify-end gap-2">
            <button type="button" className="wb-btn" onClick={() => setPromoteRun(null)}>
              Cancel
            </button>
            <button
              type="button"
              className="wb-btn wb-btn-accent"
              disabled={busy || !promoteForm.evalReportId.trim() || !promoteForm.profileModelId}
              onClick={() => void previewPromote()}
            >
              Check gate &amp; prepare terms
            </button>
          </div>
        </Modal>
      )}

      {freezeOpen && (
        <Modal label="Freeze SelfForge baseline" onClose={() => setFreezeOpen(false)}>
          <p className="wb-muted mt-1 text-xs">
            Digests are computed by the Panel from the model directory and the saved runtime profile; the held-out suite is
            frozen and excluded from capture and training.
          </p>
          <div className="mt-3 grid gap-2 sm:grid-cols-2">
            <Field label="Baseline model directory (absolute path)">
              <input className={inputClass} value={freezeForm.baselineModelDir} onChange={(e) => setFreezeForm((f) => ({ ...f, baselineModelDir: e.target.value }))} />
            </Field>
            <Field label="Runtime profile">
              <select className={inputClass} value={freezeForm.profileModelId} onChange={(e) => setFreezeForm((f) => ({ ...f, profileModelId: e.target.value }))}>
                <option value="">Select profile…</option>
                {profiles.map((p) => (
                  <option key={p.modelId} value={p.modelId}>
                    {p.modelId}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Held-out suite JSON" wide>
              <textarea
                rows={6}
                className={`${inputClass} font-mono`}
                value={freezeForm.suiteJson}
                onChange={(e) => setFreezeForm((f) => ({ ...f, suiteJson: e.target.value }))}
                placeholder='{"suiteId":"core","trials":3,"cases":[{"caseId":"c1","required":true,"prompt":"…","scorer":{"kind":"contains","value":"…"}}]}'
              />
            </Field>
          </div>
          <div className="mt-4 flex justify-end gap-2">
            <button type="button" className="wb-btn" onClick={() => setFreezeOpen(false)}>
              Cancel
            </button>
            <button
              type="button"
              className="wb-btn wb-btn-accent"
              disabled={busy || !freezeForm.baselineModelDir.trim() || !freezeForm.profileModelId || !freezeForm.suiteJson.trim()}
              onClick={() => void previewFreeze()}
            >
              Freeze
            </button>
          </div>
        </Modal>
      )}

      {receipt && (
        <Modal label={`${receipt.title} — signed receipt required`} onClose={() => setReceipt(null)}>
          {receipt.verdict && (
            <div
              className="mt-3 rounded border px-2 py-1.5 text-xs"
              role="status"
              style={{ borderColor: receipt.verdict.eligible ? 'var(--wb-success)' : 'var(--wb-danger)' }}
            >
              Gate: {receipt.verdict.eligible ? 'eligible' : 'blocked'}
              {receipt.verdict.endpointIdentity && (
                <div className="mt-1">
                  Endpoint identity: candidate <code>{receipt.verdict.endpointIdentity.candidate}</code>, baseline{' '}
                  <code>{receipt.verdict.endpointIdentity.baseline}</code> (policy <code>{receipt.verdict.endpointIdentity.policy}</code>)
                </div>
              )}
              {receipt.verdict.reasons.length > 0 && (
                <ul className="mt-1 list-disc pl-5">
                  {receipt.verdict.reasons.map((r) => (
                    <li key={`${r.code}:${r.detail}`}>
                      <code>{r.code}</code> {r.detail}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
          <div className="wb-panel-alt mt-3 rounded-lg border p-2.5 font-mono text-[11px]">termsDigest: {receipt.termsDigest}</div>
          <pre className="mt-2 max-h-44 overflow-auto rounded-lg border p-2.5 font-mono text-[11px]" style={{ background: 'var(--wb-bg)', borderColor: 'var(--wb-border)' }}>
            {JSON.stringify(receipt.terms, null, 2)}
          </pre>
          {receipt.needsReview && <>
            <p>Have the reviewer sign these terms for the named agent with mandate <code>forge:independent-gain-review</code>.
              Use different trusted keys for the reviewer and the owner.</p>
            <Field label="Independent reviewer DecisionReceipt JSON">
              <textarea className={inputClass} rows={4} value={reviewJson} onChange={e => setReviewJson(e.target.value)} />
            </Field>
          </>}
          <Field label="Signed DecisionReceipt JSON (ed25519 or es256)">
            <textarea
              rows={4}
              className={`${inputClass} font-mono`}
              value={receiptJson}
              onChange={(e) => setReceiptJson(e.target.value)}
              placeholder='{"payload":{...},"payload_digest":"...","signer":{...},"signature":"..."}'
            />
          </Field>
          <div className="mt-4 flex justify-end gap-2">
            <button type="button" className="wb-btn" onClick={() => setReceipt(null)}>
              Cancel
            </button>
            <button
              type="button"
              className="wb-btn wb-btn-accent"
              disabled={busy || !receiptJson.trim() || (receipt.needsReview && !reviewJson.trim()) || receipt.verdict?.eligible === false}
              onClick={() => void submitReceipt()}
            >
              <ShieldCheck size={13} aria-hidden="true" />
              {saving ? 'Verifying…' : receipt.confirmLabel}
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
