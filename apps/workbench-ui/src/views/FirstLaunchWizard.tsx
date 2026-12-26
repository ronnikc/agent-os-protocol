// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 40 Sprint 40.0.2 + Phase 47 Sprint 47.0.1 — 60-Second Projects-Ready First Launch Wizard.
 *
 * Steps:
 * 1. Welcome (choose starting path: Starter Project / Standalone Thread / Import existing harness via agent-os migrate)
 * 2. Device (honest hardware vs verified runtime check; shared/unified memory counted once; optional on-demand local probe)
 * 3. Model & Runtime (explicit provider/runtime profiles with truthful billing/entitlement labels & zero nickname inference)
 * 4. Project / Agent (Project name, roster preset & explicit Boss policy [assigned vs none] OR standalone Agent draft ID)
 * 5. First task (review scope, privacy, $0 max spend, Forge learning OFF by default, or migrate dry-run preview)
 * 6. Result (clearly labeled offline sample outcome + direct jump to Projects, Threads, or Settings/Migrate)
 *
 * Preserves drafts cleanly across Back/Next and NEVER makes silent external network calls.
 */

import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, CheckCircle2, FolderKanban, X } from 'lucide-react';
import type { SampleRunResult } from './HomeView';

export type FirstLaunchPath = 'project' | 'thread' | 'migrate';
export type FirstLaunchProviderProfile =
  | 'sample'
  | 'local-ollama'
  | 'antigravity-agy'
  | 'gemini-cli'
  | 'claude-cli'
  | 'codex-cli'
  | 'meta-muse'
  | 'xai-grok';

export interface FirstLaunchWizardProps {
  open: boolean;
  onClose: () => void;
  onComplete: (result: {
    goal: string;
    startPath: FirstLaunchPath;
    modelMode: 'sample' | 'local' | 'provider';
    providerProfile: FirstLaunchProviderProfile;
    projectName?: string;
    projectBossMode?: 'assigned' | 'none';
    agentName: string;
    agentPurpose: string;
    firstTaskPrompt: string;
    nextDestination: 'home' | 'projects' | 'threads' | 'migrate';
    sampleResult: SampleRunResult;
  }) => void;
}

const STEPS = ['Welcome', 'Device', 'Runtime', 'Team / Agent', 'First task', 'Result'] as const;

const PROVIDER_PROFILES: ReadonlyArray<{
  id: FirstLaunchProviderProfile;
  mode: 'sample' | 'local' | 'provider';
  label: string;
  billingLabel: string;
  detail: string;
}> = [
  {
    id: 'sample',
    mode: 'sample',
    label: 'Guided offline sample ($0 · zero network)',
    billingLabel: 'Offline Sample · $0',
    detail: 'Completes locally with zero external connections and zero model weights.',
  },
  {
    id: 'local-ollama',
    mode: 'local',
    label: 'Local LLM server (Ollama / Unsloth / LM Studio / llama.cpp)',
    billingLabel: 'Local Hardware · $0 · No silent cloud fallback',
    detail: 'Connects strictly to local loopback endpoints; blocks silent cloud failover.',
  },
  {
    id: 'antigravity-agy',
    mode: 'provider',
    label: 'Google Antigravity (agy acp — Desktop local runtime)',
    billingLabel: 'Account Entitlement · Separate from API key billing',
    detail: 'Official Desktop ACP stdio lifecycle reusing authenticated local agy sessions without exporting credentials.',
  },
  {
    id: 'gemini-cli',
    mode: 'provider',
    label: 'Gemini CLI / Gemini API (BYOK)',
    billingLabel: 'Separate API / Legacy CLI Track',
    detail: 'Eligible legacy Gemini CLI or explicit API key billing — never silently switched.',
  },
  {
    id: 'claude-cli',
    mode: 'provider',
    label: 'Claude Code CLI / Anthropic API (BYOK)',
    billingLabel: 'Account / BYOK API · Explicit opt-in',
    detail: 'Runs Claude specialists with explicit cost ceilings and approval receipts.',
  },
  {
    id: 'codex-cli',
    mode: 'provider',
    label: 'OpenAI Codex CLI / OpenAI API (BYOK)',
    billingLabel: 'Account / BYOK API · Explicit opt-in',
    detail: 'Runs Codex specialists inside isolated worktrees with bounded spend limits.',
  },
  {
    id: 'meta-muse',
    mode: 'provider',
    label: 'Meta Muse Standard API (BYOK)',
    billingLabel: 'Opt-in Cloud API · Official Model IDs',
    detail: 'Meta Muse Standard runtime integration with SSRF/DNS pinning and secret redaction.',
  },
  {
    id: 'xai-grok',
    mode: 'provider',
    label: 'xAI / Grok API (BYOK)',
    billingLabel: 'Opt-in Cloud API · Official Model IDs',
    detail: 'xAI Grok provider profile with explicit budget enforcement and zero silent failover.',
  },
];

interface LocalHardwareProbeState {
  status: 'idle' | 'probing' | 'done' | 'unavailable';
  summary?: string;
}

export function FirstLaunchWizard({ open, onClose, onComplete }: FirstLaunchWizardProps) {
  const [step, setStep] = useState(0);
  const [startPath, setStartPath] = useState<FirstLaunchPath>('project');
  const [goal, setGoal] = useState<'review' | 'draft' | 'build' | 'custom'>('review');
  const [providerProfile, setProviderProfile] = useState<FirstLaunchProviderProfile>('sample');
  const [projectName, setProjectName] = useState('Starter Workspace Project');
  const [projectBossMode, setProjectBossMode] = useState<'assigned' | 'none'>('assigned');
  const [agentName, setAgentName] = useState('Local Assistant');
  const [agentPurpose, setAgentPurpose] = useState('Summarize documents and prepare structured checklists locally.');
  const [firstTaskPrompt, setFirstTaskPrompt] = useState(
    'Compare two vendor quotes and flag any delivery risk before approval.',
  );
  const [nextDestination, setNextDestination] = useState<'home' | 'projects' | 'threads' | 'migrate'>('home');
  const [migrateConflictPolicy, setMigrateConflictPolicy] = useState<'rename' | 'skip'>('rename');
  const [hardwareProbe, setHardwareProbe] = useState<LocalHardwareProbeState>({ status: 'idle' });
  const [validationError, setValidationError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) return;
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialogEl = dialogRef.current;
    dialogEl?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key === 'Tab' && dialogEl) {
        const focusable = Array.from(
          dialogEl.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'),
        );
        if (focusable.length === 0) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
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
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      openerRef.current?.focus();
    };
  }, [open, onClose]);

  if (!open) return null;

  const selectedProvider = PROVIDER_PROFILES.find((p) => p.id === providerProfile) ?? PROVIDER_PROFILES[0];
  const modelMode = selectedProvider.mode;

  const handleRunLocalHardwareProbe = async () => {
    setHardwareProbe({ status: 'probing' });
    try {
      const res = await fetch('/api/models/hardware-probe', { credentials: 'same-origin' });
      if (!res.ok) {
        setHardwareProbe({ status: 'unavailable', summary: 'Local backend hardware probe unavailable; run anytime in Settings → Device & models.' });
        return;
      }
      const data = (await res.json()) as {
        ok?: boolean;
        detectedHardware?: {
          platform?: string;
          arch?: string;
          cpuCores?: number;
          totalRamGb?: number;
          unifiedMemory?: boolean;
          sharedMemoryCountedOnce?: boolean;
          usableMemoryGb?: number;
          gpuHint?: string;
        };
      };
      const hw = data.detectedHardware;
      if (hw) {
        const memNote = hw.unifiedMemory
          ? `${hw.totalRamGb ?? '?'} GB unified memory (shared memory counted once)`
          : `${hw.totalRamGb ?? '?'} GB system RAM${hw.sharedMemoryCountedOnce ? ' (shared memory counted once)' : ''}`;
        setHardwareProbe({
          status: 'done',
          summary: `${hw.platform ?? 'Local host'}/${hw.arch ?? ''} · ${hw.cpuCores ?? '?'} cores · ${memNote}${hw.gpuHint ? ` · ${hw.gpuHint}` : ''}`,
        });
      } else {
        setHardwareProbe({ status: 'done', summary: 'Local loopback probe succeeded. Shared memory counted once.' });
      }
    } catch {
      setHardwareProbe({ status: 'unavailable', summary: 'Offline preview mode — hardware probe runs locally when Desktop sidecar is active.' });
    }
  };

  const validateCurrentStep = (): boolean => {
    setValidationError(null);
    if (step === 3) {
      if (startPath === 'project' && !projectName.trim()) {
        setValidationError('Enter a clear name for your Project before continuing.');
        return false;
      }
      if (startPath === 'thread' && !agentName.trim()) {
        setValidationError('Enter a clear name for your agent before continuing.');
        return false;
      }
    }
    if (step === 4 && startPath !== 'migrate' && !firstTaskPrompt.trim()) {
      setValidationError('Describe the task you want to review before running.');
      return false;
    }
    return true;
  };

  const handleNext = () => {
    if (!validateCurrentStep()) return;
    if (step < STEPS.length - 1) {
      setStep((s) => s + 1);
    }
  };

  const handleFinish = (destOverride?: 'home' | 'projects' | 'threads' | 'migrate') => {
    if (!validateCurrentStep()) return;
    setSaving(true);
    const dest = destOverride ?? nextDestination;
    const isProject = startPath === 'project';
    const headlineName = isProject ? projectName.trim() : agentName.trim();
    const sampleResult: SampleRunResult = {
      id: `sample-${Date.now()}`,
      ranAt: new Date().toLocaleTimeString(),
      title: `${headlineName} — Offline Sample Completed`,
      summary: isProject
        ? `Completed 60-second Projects-ready walkthrough for "${projectName.trim()}" (${projectBossMode === 'assigned' ? 'Explicit Project Boss' : 'Direct Specialists (No Boss)'}, Forge learning OFF) with zero external calls and $0 spend.`
        : startPath === 'migrate'
          ? 'Prepared dry-run harness migration preview (agent-os migrate --dry-run) with zero external calls, zero secret import, and $0 spend.'
          : `Completed guided first-launch walkthrough for "${firstTaskPrompt.trim().slice(0, 120)}" with zero external network calls and $0 spend.`,
      deliverable: isProject
        ? `1. Scope verified: Private Project · Root Thread + bounded Child Threads · Forge Learning OFF.\n2. Runtime selected: ${selectedProvider.label} (${selectedProvider.billingLabel}).\n3. Next step: Open Work → Projects to create this project with your configured roster and launch your first coordinated Root Thread.`
        : startPath === 'migrate'
          ? '1. Safe migration dry-run ready: run `agent-os migrate --dry-run` or use Settings → Harness Migration.\n2. Protections active: secret scrubbing, deterministic collision disambiguation, disabled-by-default commands/MCP, and confidential rollback backups.\n3. Next step: Inspect full diffs before approving any import.'
          : '1. Scope verified: Local · Read-only sample data.\n2. Findings: Delivery terms compared; no automatic approvals or spending executed.\n3. Next step: Connect your own local model in Settings → Device & models to run live private jobs.',
      provenance: 'Sample data · Offline · $0',
      networkCallsMade: 0,
    };
    onComplete({
      goal,
      startPath,
      modelMode,
      providerProfile,
      projectName: isProject ? projectName.trim() : undefined,
      projectBossMode: isProject ? projectBossMode : undefined,
      agentName: agentName.trim() || 'Local Assistant',
      agentPurpose: agentPurpose.trim(),
      firstTaskPrompt: firstTaskPrompt.trim(),
      nextDestination: dest,
      sampleResult,
    });
    setSaving(false);
    setStep(0);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: 'var(--wb-overlay)' }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="wizard-title"
      data-testid="first-launch-wizard"
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="wb-panel flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border shadow-2xl focus:outline-none"
      >
        <header className="flex items-center justify-between border-b px-5 py-3.5" style={{ borderColor: 'var(--wb-border)' }}>
          <div>
            <div className="wb-muted text-[11px] font-semibold uppercase tracking-wider">
              Step {step + 1} of {STEPS.length} · {STEPS[step]}
            </div>
            <h2 id="wizard-title" className="text-base font-semibold">
              First Launch Guided Setup (60s Target)
            </h2>
          </div>
          <button
            type="button"
            className="wb-btn min-h-[44px] min-w-[44px]"
            onClick={onClose}
            aria-label="Close setup wizard"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </header>

        <div className="overflow-y-auto p-5 text-xs">
          {validationError && (
            <div
              role="alert"
              className="mb-4 rounded-lg border px-3 py-2"
              style={{ background: 'var(--wb-danger-bg)', color: 'var(--wb-danger)', borderColor: 'var(--wb-danger)' }}
            >
              {validationError}
            </div>
          )}

          {step === 0 && (
            <div className="space-y-3">
              <h3 className="text-sm font-semibold">How would you like to start?</h3>
              <p className="wb-muted leading-relaxed">
                Start privately on this device. No account, wallet balance, or model download is required to complete this walkthrough.
              </p>
              <fieldset className="space-y-2">
                <legend className="wb-muted font-medium">Choose a starting path</legend>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                  {([
                    {
                      id: 'project' as const,
                      title: 'Starter Project',
                      desc: 'Private Root Thread, explicit Project Boss, DAG & scoped context.',
                      dest: 'projects' as const,
                    },
                    {
                      id: 'thread' as const,
                      title: 'Standalone Thread',
                      desc: 'Single local conversation & task with minimal permissions.',
                      dest: 'threads' as const,
                    },
                    {
                      id: 'migrate' as const,
                      title: 'Import Existing Setup',
                      desc: 'Dry-run agent-os migrate from Cursor, Claude, Codex, or MCP.',
                      dest: 'migrate' as const,
                    },
                  ]).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      data-testid={`wizard-path-${opt.id}`}
                      aria-pressed={startPath === opt.id}
                      onClick={() => {
                        setStartPath(opt.id);
                      }}
                      className="wb-panel-alt min-h-[44px] rounded-lg border p-3 text-left transition-colors"
                      style={{
                        borderColor: startPath === opt.id ? 'var(--wb-accent)' : 'var(--wb-border)',
                      }}
                    >
                      <div className="font-semibold">{opt.title}</div>
                      <div className="wb-muted mt-1 text-[11px] leading-snug">{opt.desc}</div>
                    </button>
                  ))}
                </div>
              </fieldset>
              <label className="block space-y-1">
                <span className="wb-muted font-medium">Choose a starting goal</span>
                <select
                  className="wb-input min-h-[44px] w-full"
                  value={goal}
                  onChange={(e) => setGoal(e.target.value as 'review' | 'draft' | 'build' | 'custom')}
                >
                  <option value="review">Review code, documents, or quotes locally</option>
                  <option value="build">Coordinate a multi-specialist repository project</option>
                  <option value="draft">Draft checklists and technical notes</option>
                  <option value="custom">Start with my own custom job</option>
                </select>
              </label>
            </div>
          )}

          {step === 1 && (
            <div className="space-y-3">
              <h3 className="text-sm font-semibold">Device readiness (honest capability check)</h3>
              <p className="wb-muted leading-relaxed">
                Agent OS separates detected hardware from verified runtime capabilities and counts unified or shared memory once. Zero automatic network or GPU probes execute without your click.
              </p>
              <div className="wb-panel-alt grid grid-cols-1 gap-2 rounded-lg border p-3 sm:grid-cols-2">
                <div>
                  <div className="wb-muted text-[11px]">Offline sample path</div>
                  <div className="mt-0.5 font-semibold" style={{ color: 'var(--wb-success)' }}>Ready offline ($0)</div>
                </div>
                <div>
                  <div className="wb-muted text-[11px]">Shared memory rule</div>
                  <div className="mt-0.5 font-semibold">Counted once (no RAM+VRAM double count)</div>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className="wb-btn min-h-[44px]"
                  disabled={hardwareProbe.status === 'probing'}
                  onClick={() => void handleRunLocalHardwareProbe()}
                  data-testid="wizard-probe-device-btn"
                >
                  {hardwareProbe.status === 'probing' ? 'Checking local device…' : 'Check this device (loopback only)'}
                </button>
                {hardwareProbe.summary && (
                  <span className="wb-muted text-[11px]" role="status" aria-live="polite">
                    {hardwareProbe.summary}
                  </span>
                )}
              </div>
            </div>
          )}

          {step === 2 && (
            <div className="space-y-3">
              <h3 className="text-sm font-semibold">Choose a model &amp; runtime profile</h3>
              <p className="wb-muted leading-relaxed">
                <strong>Agent OS ships without a model.</strong> This walkthrough uses offline sample data ($0). Select the runtime profile you plan to use — billing and entitlement tracks are kept strictly separate and never silently switched.
              </p>
              <label className="block space-y-1">
                <span className="wb-muted font-medium">Provider / runtime profile</span>
                <select
                  className="wb-input min-h-[44px] w-full"
                  value={providerProfile}
                  onChange={(e) => setProviderProfile(e.target.value as FirstLaunchProviderProfile)}
                  data-testid="wizard-provider-select"
                >
                  {PROVIDER_PROFILES.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </label>
              <div className="wb-panel-alt rounded-lg border p-3 space-y-1">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <strong className="text-xs">{selectedProvider.label}</strong>
                  <span className="wb-badge">{selectedProvider.billingLabel}</span>
                </div>
                <p className="wb-muted text-[11px] leading-relaxed">{selectedProvider.detail}</p>
              </div>
            </div>
          )}

          {step === 3 && (
            <div className="space-y-3">
              {startPath === 'project' ? (
                <>
                  <h3 className="flex items-center gap-2 text-sm font-semibold">
                    <FolderKanban size={15} style={{ color: 'var(--wb-accent)' }} aria-hidden="true" />
                    Configure your starter Project &amp; Boss policy
                  </h3>
                  <p className="wb-muted leading-relaxed">
                    Every Project starts <strong>Private by default</strong> with an atomic Root Thread, scoped <code>project:&lt;id&gt;</code> context, and <strong>Forge learning OFF</strong>. Project Boss never silently falls back to a global Lobby Boss.
                  </p>
                  <label className="block space-y-1">
                    <span className="wb-muted font-medium">Project name</span>
                    <input
                      type="text"
                      className="wb-input min-h-[44px] w-full"
                      value={projectName}
                      onChange={(e) => setProjectName(e.target.value)}
                      data-testid="wizard-project-name"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="wb-muted font-medium">Project Boss mode</span>
                    <select
                      className="wb-input min-h-[44px] w-full"
                      value={projectBossMode}
                      onChange={(e) => setProjectBossMode(e.target.value as 'assigned' | 'none')}
                      data-testid="wizard-project-boss-mode"
                    >
                      <option value="assigned">Assigned Project Boss (coordinates roster DAG &amp; reviews)</option>
                      <option value="none">Direct specialists (no Project Boss; manual coordination)</option>
                    </select>
                  </label>
                </>
              ) : startPath === 'migrate' ? (
                <>
                  <h3 className="text-sm font-semibold">Prepare safe harness import</h3>
                  <p className="wb-muted leading-relaxed">
                    Imports from Cursor, Claude Code, Codex, and MCP run <strong>dry-run first</strong> with secret scrubbing, deterministic collision disambiguation, full non-truncated diff previews, and disabled-by-default execution.
                  </p>
                  <label className="block space-y-1">
                    <span className="wb-muted font-medium">Conflict handling preview</span>
                    <select
                      className="wb-input min-h-[44px] w-full"
                      value={migrateConflictPolicy}
                      onChange={(e) => setMigrateConflictPolicy(e.target.value as 'rename' | 'skip')}
                      data-testid="wizard-migrate-conflict"
                    >
                      <option value="rename">Disambiguate colliding rules/skills by renaming (zero silent overwrites)</option>
                      <option value="skip">Skip existing target files untouched</option>
                    </select>
                  </label>
                </>
              ) : (
                <>
                  <h3 className="text-sm font-semibold">Name your first agent</h3>
                  <p className="wb-muted leading-relaxed">
                    New local agents receive a <strong>Local draft ID</strong> (<code>Local · agent-01</code>) distinct from a cryptographically verified Agent ID, with minimum default permissions (Files: None, Network: Off, Spending: $0).
                  </p>
                  <label className="block space-y-1">
                    <span className="wb-muted font-medium">Agent name</span>
                    <input
                      type="text"
                      className="wb-input min-h-[44px] w-full"
                      value={agentName}
                      onChange={(e) => setAgentName(e.target.value)}
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="wb-muted font-medium">Purpose</span>
                    <textarea
                      rows={3}
                      className="wb-input w-full"
                      value={agentPurpose}
                      onChange={(e) => setAgentPurpose(e.target.value)}
                    />
                  </label>
                </>
              )}
            </div>
          )}

          {step === 4 && (
            <div className="space-y-3">
              <h3 className="text-sm font-semibold">
                {startPath === 'migrate' ? 'Review dry-run migration command' : 'Review your first task'}
              </h3>
              <div className="wb-panel-alt flex flex-wrap gap-2 rounded-lg border p-3 text-[11px]">
                <span className="wb-badge">Visibility: Private · This device</span>
                <span className="wb-badge">Max cost: $0</span>
                <span className="wb-badge">Forge Learning: Off</span>
                <span className="wb-badge">Runtime: {selectedProvider.id}</span>
              </div>
              {startPath === 'migrate' ? (
                <div className="wb-panel-alt rounded-lg border p-3 font-mono text-[11px]">
                  agent-os migrate --dry-run --on-conflict {migrateConflictPolicy}
                </div>
              ) : (
                <label className="block space-y-1">
                  <span className="wb-muted font-medium">
                    {startPath === 'project' ? 'First Root Thread goal' : 'Task prompt'}
                  </span>
                  <textarea
                    rows={3}
                    className="wb-input w-full"
                    value={firstTaskPrompt}
                    onChange={(e) => setFirstTaskPrompt(e.target.value)}
                  />
                </label>
              )}
            </div>
          )}

          {step === 5 && (
            <div className="space-y-3">
              <div className="flex items-center gap-2">
                <CheckCircle2 size={18} style={{ color: 'var(--wb-success)' }} aria-hidden="true" />
                <h3 className="text-sm font-semibold">Ready to view your first result</h3>
              </div>
              <p className="wb-muted leading-relaxed">
                Preview <strong>{startPath === 'project' ? projectName : agentName}</strong> offline with Browse-Only <strong>$0</strong> and Forge Learning <strong>Off</strong>. This sample creates no live agent, makes zero external calls, and changes no model settings.
              </p>
              <label className="block space-y-1">
                <span className="wb-muted font-medium">Where to open after viewing the sample</span>
                <select
                  className="wb-input min-h-[44px] w-full"
                  value={nextDestination}
                  onChange={(e) => setNextDestination(e.target.value as 'home' | 'projects' | 'threads' | 'migrate')}
                  data-testid="wizard-next-destination"
                >
                  <option value="home">Stay on Home (inspect offline sample deliverable)</option>
                  <option value="projects">Open Work → Projects (create &amp; coordinate a Project)</option>
                  <option value="threads">Open Work → Threads (standalone threads)</option>
                  <option value="migrate">Open Settings → Harness Migration (agent-os migrate)</option>
                </select>
              </label>
            </div>
          )}
        </div>

        <footer className="flex items-center justify-between gap-2 border-t px-5 py-3" style={{ borderColor: 'var(--wb-border)' }}>
          <button
            type="button"
            className="wb-btn min-h-[44px]"
            disabled={step === 0 || saving}
            onClick={() => {
              setValidationError(null);
              setStep((s) => Math.max(0, s - 1));
            }}
          >
            <ArrowLeft size={14} aria-hidden="true" />
            Back
          </button>

          {step < STEPS.length - 1 ? (
            <button
              type="button"
              className="wb-btn wb-btn-accent min-h-[44px] px-4"
              onClick={handleNext}
              data-testid="wizard-next-btn"
            >
              Next
              <ArrowRight size={14} aria-hidden="true" />
            </button>
          ) : (
            <button
              type="button"
              className="wb-btn wb-btn-accent min-h-[44px] px-4"
              disabled={saving}
              onClick={() => handleFinish()}
              data-testid="wizard-finish-btn"
            >
              {saving ? 'Finishing…' : 'Finish & view sample result'}
            </button>
          )}
        </footer>
      </div>
    </div>
  );
}
