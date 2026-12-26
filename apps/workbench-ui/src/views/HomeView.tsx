// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 40 Sprint 40.0.2 — Unified Desktop Home View (Checkpoint A).
 *
 * First-time profiles answer all three permanent UX questions on screen 1 without a model,
 * wallet, account, or network:
 * 1. What can I do here? ("Meet your first agent" + 1-click labeled offline sample task)
 * 2. What will happen on my device? ("This device" honest summary, Browse only · $0, Learning off)
 * 3. What should I do next? (Get started wizard, Try sample, Check your device, Start your own job, Moving from an older version?)
 *
 * Returning profiles surface resumable recent tasks, pending approvals, last delivered result,
 * and quick jump to any pinned expert starting workspace.
 */

import { useState } from 'react';
import {
  ArrowRight,
  Bot,
  CheckCircle2,
  Cpu,
  History,
  Play,
  ShieldCheck,
  Sparkles,
  Wrench,
} from 'lucide-react';
import type { DesktopWorkspaceId, TaskSummary, WorkbenchThreadSummary, WorkspaceInfo } from '../api';

export interface HomeViewProps {
  workspace: WorkspaceInfo | null;
  tasks: TaskSummary[];
  threads: WorkbenchThreadSummary[];
  agentCount: number;
  pendingApprovalsCount: number | null;
  preferredStartWorkspace: DesktopWorkspaceId;
  activeModelMode: 'sample' | 'local' | 'provider';
  sampleResult: SampleRunResult | null;
  onRunSample: () => void;
  onOpenWizard: () => void;
  onNavigate: (ws: DesktopWorkspaceId) => void;
  onOpenProjects?: () => void;
  onOpenThreads?: () => void;
  onOpenPresent: () => void;
}

export interface SampleRunResult {
  id: string;
  ranAt: string;
  title: string;
  summary: string;
  deliverable: string;
  provenance: 'Sample data · Offline · $0';
  networkCallsMade: 0;
}

const PROGRESS_STEPS = [
  { num: 1, label: 'Explore', ws: 'home' as DesktopWorkspaceId },
  { num: 2, label: 'Set up', ws: 'settings' as DesktopWorkspaceId },
  { num: 3, label: 'Run a task', ws: 'work' as DesktopWorkspaceId },
  { num: 4, label: 'Improve', ws: 'learning' as DesktopWorkspaceId },
  { num: 5, label: 'Offer a service', ws: 'services' as DesktopWorkspaceId },
];

export function HomeView({
  workspace,
  tasks,
  threads,
  agentCount,
  pendingApprovalsCount,
  preferredStartWorkspace,
  activeModelMode,
  sampleResult,
  onRunSample,
  onOpenWizard,
  onNavigate,
  onOpenProjects,
  onOpenThreads,
  onOpenPresent,
}: HomeViewProps) {
  const [runningSample, setRunningSample] = useState(false);
  const isReturning = tasks.length > 0 || threads.length > 0 || (pendingApprovalsCount ?? 0) > 0;
  const recentTask = tasks[0] ?? null;
  const recentThread = threads[0] ?? null;

  const triggerSample = () => {
    setRunningSample(true);
    window.setTimeout(() => {
      onRunSample();
      setRunningSample(false);
    }, 120);
  };

  return (
    <div className="space-y-5" data-testid="desktop-home-view">
      {/* Top transparency & status chips */}
      <section className="wb-panel rounded-xl border p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="wb-badge" style={{ borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' }}>
              {activeModelMode === 'sample' ? 'Sample data' : activeModelMode === 'local' ? 'Local model' : 'Provider selected'}
            </span>
            <span className="wb-badge" style={{ borderColor: 'var(--wb-success)', color: 'var(--wb-success)' }}>
              Browse only · $0
            </span>
            <button type="button" className="wb-btn min-h-[44px]" onClick={() => onNavigate('wallet')}>Check wallet</button>
          </div>
          <button
            type="button"
            className="wb-btn"
            onClick={onOpenPresent}
            aria-label="Open privacy-safe presentation mode"
          >
            <Play size={13} aria-hidden="true" />
            Present (45s)
          </button>
        </div>

        <div className="mt-4 flex flex-wrap items-start justify-between gap-4">
          <div className="max-w-2xl">
            <h2 className="text-xl font-semibold tracking-tight">
              {isReturning ? `Welcome back to ${workspace?.name ?? 'your workspace'}` : 'Meet your first agent'}
            </h2>
            <p className="wb-muted mt-1.5 text-sm leading-relaxed">
              {isReturning
                ? 'Resume your active work, review pending approvals, or jump straight into expert workflows with Ctrl/Cmd+K.'
                : 'Try a useful private example right now with no model download, no wallet, no account, and no network — then connect your own model whenever you are ready.'}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="wb-btn wb-btn-accent min-h-[44px] px-4"
              onClick={onOpenWizard}
              data-testid="home-get-started-btn"
            >
              <Sparkles size={14} aria-hidden="true" />
              Get started
            </button>
            <button
              type="button"
              className="wb-btn min-h-[44px] px-4"
              disabled={runningSample}
              onClick={triggerSample}
              data-testid="home-try-sample-btn"
            >
              <Play size={14} aria-hidden="true" />
              {runningSample ? 'Running sample…' : 'Try sample'}
            </button>
          </div>
        </div>

        {/* 5-step progress strip */}
        <ol
          className="mt-5 grid grid-cols-2 gap-2 sm:grid-cols-5"
          aria-label="Getting started progress"
        >
          {PROGRESS_STEPS.map((step) => {
            const done = step.num === 1 && Boolean(sampleResult);
            return (
              <li key={step.num}>
                <button
                  type="button"
                  onClick={() => (step.num === 1 ? triggerSample() : onNavigate(step.ws))}
                  className="wb-panel-alt flex min-h-[44px] w-full items-center gap-2 rounded-lg border px-2.5 py-2 text-left text-xs transition-colors hover:border-[var(--wb-accent)]"
                >
                  <span
                    className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full font-mono text-[11px] font-bold"
                    style={{
                      background: done ? 'var(--wb-success-bg)' : 'var(--wb-surface)',
                      color: done ? 'var(--wb-success)' : 'var(--wb-accent)',
                      border: '1px solid var(--wb-border)',
                    }}
                  >
                    {done ? '✓' : step.num}
                  </span>
                  <span className="truncate font-medium">{step.label}</span>
                </button>
              </li>
            );
          })}
        </ol>
      </section>

      {/* Labeled Offline Sample Result (zero model/wallet/network) */}
      {sampleResult && (
        <section
          className="wb-panel rounded-xl border p-5"
          style={{ borderColor: 'var(--wb-accent)' }}
          aria-live="polite"
          data-testid="home-sample-result"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <CheckCircle2 size={16} style={{ color: 'var(--wb-success)' }} aria-hidden="true" />
              <h3 className="text-sm font-semibold">{sampleResult.title}</h3>
            </div>
            <span className="wb-badge" style={{ borderColor: 'var(--wb-warn)', color: 'var(--wb-warn)' }}>
              {sampleResult.provenance}
            </span>
          </div>
          <p className="wb-muted mt-2 text-xs leading-relaxed">{sampleResult.summary}</p>
          <div className="wb-panel-alt mt-3 rounded-lg border p-3 text-xs leading-relaxed">
            <div className="font-semibold">Example deliverable (offline sample — not live inference)</div>
            <p className="mt-1 whitespace-pre-line">{sampleResult.deliverable}</p>
          </div>
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <span className="wb-muted">
              Network calls made: <strong>0</strong> · Wallet spend: <strong>$0</strong> · Completed at {sampleResult.ranAt}
            </span>
            <button type="button" className="wb-btn" onClick={() => onNavigate('work')}>
              Start with your own job
              <ArrowRight size={12} aria-hidden="true" />
            </button>
          </div>
        </section>
      )}

      {/* Returning user continuity cards */}
      {isReturning && (
        <section className="grid grid-cols-1 gap-3 md:grid-cols-3" aria-label="Returning workspace summary">
          <div className="wb-panel rounded-xl border p-4">
            <div className="wb-muted flex items-center gap-1.5 text-[11px] font-semibold uppercase">
              <History size={12} aria-hidden="true" />
              Resume recent work
            </div>
            <div className="mt-1.5 truncate text-sm font-semibold">
              {recentTask ? recentTask.title : recentThread ? recentThread.title : 'Ready for your next task'}
            </div>
            <p className="wb-muted mt-1 text-xs">
              {recentTask ? `Status: ${recentTask.status}` : recentThread ? `Branch: ${recentThread.branch ?? 'shared'}` : 'Open Work to author a local job.'}
            </p>
            <button type="button" className="wb-btn mt-3" onClick={() => onNavigate(recentTask ? 'work' : 'advanced')}>
              Open {recentTask ? 'Work' : 'Worktree review'}
            </button>
          </div>

          <div className="wb-panel rounded-xl border p-4">
            <div className="wb-muted flex items-center gap-1.5 text-[11px] font-semibold uppercase">
              <ShieldCheck size={12} aria-hidden="true" />
              Pending approvals
            </div>
            <div className="mt-1.5 text-sm font-semibold">
              {pendingApprovalsCount === null ? 'Request count unavailable' : pendingApprovalsCount === 0 ? 'No pending requests' : `${pendingApprovalsCount} awaiting review`}
            </div>
            <p className="wb-muted mt-1 text-xs">
              Workspace requests only. Review wallet requests separately.
            </p>
            <button type="button" className="wb-btn mt-3" onClick={() => onNavigate('approvals')}>
              Review Approvals
            </button>
          </div>

          <div className="wb-panel rounded-xl border p-4">
            <div className="wb-muted flex items-center gap-1.5 text-[11px] font-semibold uppercase">
              <Wrench size={12} aria-hidden="true" />
              Starting workspace
            </div>
            <div className="mt-1.5 text-sm font-semibold capitalize">{preferredStartWorkspace}</div>
            <p className="wb-muted mt-1 text-xs">
              Pin Work or Advanced → Worktree review in Settings for instant developer launch.
            </p>
            <button type="button" className="wb-btn mt-3" onClick={() => onNavigate('settings')}>
              Change start page
            </button>
          </div>
        </section>
      )}

      {/* This device + Your next steps */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <section className="wb-panel rounded-xl border p-4">
          <div className="flex items-center justify-between gap-2">
            <h3 className="flex items-center gap-2 text-sm font-semibold">
              <Cpu size={15} style={{ color: 'var(--wb-accent)' }} aria-hidden="true" />
              This device
            </h3>
            <span className="wb-badge">Ships without a model</span>
          </div>
          <p className="wb-muted mt-2 text-xs leading-relaxed">
            Agent OS keeps hardware detection separate from verified runtime capabilities and counts unified or shared memory once — never double-counting RAM and VRAM.
          </p>
          <dl className="mt-3 space-y-1.5 text-xs">
            <div className="flex justify-between gap-2">
              <dt className="wb-muted">Active workspace</dt>
              <dd className="truncate font-mono">{workspace?.name ?? 'Local profile'}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="wb-muted">Specialist catalog</dt>
              <dd className="font-mono">{agentCount} local specialists</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="wb-muted">Model mode</dt>
              <dd className="font-mono">
                {activeModelMode === 'sample' ? 'Guided sample (offline)' : activeModelMode === 'local' ? 'Local model (BYO)' : 'Opt-in provider'}
              </dd>
            </div>
          </dl>
          <button
            type="button"
            className="wb-btn mt-3 min-h-[44px]"
            onClick={() => onNavigate('settings')}
          >
            Check your device &amp; models
          </button>
        </section>

        <section className="wb-panel rounded-xl border p-4">
          <h3 className="flex items-center gap-2 text-sm font-semibold">
            <Bot size={15} style={{ color: 'var(--wb-accent)' }} aria-hidden="true" />
            Your next steps
          </h3>
          <ul className="mt-3 space-y-2 text-xs">
            <li>
              <button
                type="button"
                className="wb-panel-alt flex min-h-[44px] w-full items-center justify-between rounded-lg border px-3 py-2 text-left hover:border-[var(--wb-accent)]"
                onClick={() => (onOpenProjects ? onOpenProjects() : onNavigate('work'))}
                data-testid="home-open-projects-btn"
              >
                <span>
                  <strong className="block">Create or resume a Project</strong>
                  <span className="wb-muted">Private Root Thread, explicit Project Boss, DAG, scoped context &amp; Forge (OFF by default).</span>
                </span>
                <ArrowRight size={14} aria-hidden="true" />
              </button>
            </li>
            <li>
              <button
                type="button"
                className="wb-panel-alt flex min-h-[44px] w-full items-center justify-between rounded-lg border px-3 py-2 text-left hover:border-[var(--wb-accent)]"
                onClick={() => (onOpenThreads ? onOpenThreads() : onNavigate('work'))}
                data-testid="home-open-threads-btn"
              >
                <span>
                  <strong className="block">Start a standalone Thread</strong>
                  <span className="wb-muted">Create a single-focus thread or custom job with minimal permissions.</span>
                </span>
                <ArrowRight size={14} aria-hidden="true" />
              </button>
            </li>
            <li>
              <button
                type="button"
                className="wb-panel-alt flex min-h-[44px] w-full items-center justify-between rounded-lg border px-3 py-2 text-left hover:border-[var(--wb-accent)]"
                onClick={() => onNavigate('settings')}
              >
                <span>
                  <strong className="block">Check your device or import existing setup</strong>
                  <span className="wb-muted">Verify local models, hardware profile, or run safe dry-run agent-os migrate.</span>
                </span>
                <ArrowRight size={14} aria-hidden="true" />
              </button>
            </li>
          </ul>
        </section>
      </div>
    </div>
  );
}
