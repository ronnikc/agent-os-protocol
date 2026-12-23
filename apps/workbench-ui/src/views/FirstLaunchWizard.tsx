// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 40 Sprint 40.0.2 — 6-Step First Launch Wizard.
 *
 * Steps:
 * 1. Welcome (choose goal or custom job)
 * 2. Device (honest hardware vs verified runtime check; shared memory counted once)
 * 3. Model (Guided sample / Local model / Connected provider — "Agent OS ships without a model")
 * 4. Agent (name, purpose, Local draft ID vs Verified Agent ID)
 * 5. First task (review route, visibility, $0 max cost)
 * 6. Result (clearly labeled sample or local task outcome)
 *
 * Preserves drafts cleanly across Back/Next and never makes silent network calls.
 */

import { useState } from 'react';
import { ArrowLeft, ArrowRight, CheckCircle2, X } from 'lucide-react';
import type { SampleRunResult } from './HomeView';

export interface FirstLaunchWizardProps {
  open: boolean;
  onClose: () => void;
  onComplete: (result: {
    goal: string;
    modelMode: 'sample' | 'local' | 'provider';
    agentName: string;
    agentPurpose: string;
    firstTaskPrompt: string;
    sampleResult: SampleRunResult;
  }) => void;
}

const STEPS = ['Welcome', 'Device', 'Model', 'Agent', 'First task', 'Result'] as const;

export function FirstLaunchWizard({ open, onClose, onComplete }: FirstLaunchWizardProps) {
  const [step, setStep] = useState(0);
  const [goal, setGoal] = useState<'review' | 'draft' | 'custom'>('review');
  const [modelMode, setModelMode] = useState<'sample' | 'local' | 'provider'>('sample');
  const [agentName, setAgentName] = useState('Local Assistant');
  const [agentPurpose, setAgentPurpose] = useState('Summarize documents and prepare structured checklists locally.');
  const [firstTaskPrompt, setFirstTaskPrompt] = useState(
    'Compare two vendor quotes and flag any delivery risk before approval.',
  );
  const [validationError, setValidationError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  if (!open) return null;

  const validateCurrentStep = (): boolean => {
    setValidationError(null);
    if (step === 3 && !agentName.trim()) {
      setValidationError('Enter a clear name for your agent before continuing.');
      return false;
    }
    if (step === 4 && !firstTaskPrompt.trim()) {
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

  const handleFinish = () => {
    if (!validateCurrentStep()) return;
    setSaving(true);
    const sampleResult: SampleRunResult = {
      id: `sample-${Date.now()}`,
      ranAt: new Date().toLocaleTimeString(),
      title: `${agentName.trim()} — Offline Sample Completed`,
      summary: `Completed guided first-launch walkthrough for "${firstTaskPrompt.trim().slice(0, 120)}" with zero external network calls and $0 spend.`,
      deliverable:
        '1. Scope verified: Local · Read-only sample data.\n2. Findings: Delivery terms compared; no automatic approvals or spending executed.\n3. Next step: Connect your own local model in Settings → Device & models to run live private jobs.',
      provenance: 'Sample data · Offline · $0',
      networkCallsMade: 0,
    };
    onComplete({
      goal,
      modelMode,
      agentName: agentName.trim(),
      agentPurpose: agentPurpose.trim(),
      firstTaskPrompt: firstTaskPrompt.trim(),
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
    >
      <div className="wb-panel flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border shadow-2xl">
        <header className="flex items-center justify-between border-b px-5 py-3.5" style={{ borderColor: 'var(--wb-border)' }}>
          <div>
            <div className="wb-muted text-[11px] font-semibold uppercase tracking-wider">
              Step {step + 1} of {STEPS.length} · {STEPS[step]}
            </div>
            <h2 id="wizard-title" className="text-base font-semibold">
              First Launch Guided Setup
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
              <h3 className="text-sm font-semibold">What would you like to do first?</h3>
              <p className="wb-muted leading-relaxed">
                Start privately on this device. No account, wallet balance, or model download is required to complete this walkthrough.
              </p>
              <label className="block space-y-1">
                <span className="wb-muted font-medium">Choose a starting goal</span>
                <select
                  className="wb-input min-h-[44px] w-full"
                  value={goal}
                  onChange={(e) => setGoal(e.target.value as 'review' | 'draft' | 'custom')}
                >
                  <option value="review">Review documents or quotes locally</option>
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
                Agent OS separates detected hardware from verified runtime capabilities and counts unified or shared memory once. You can run the live backend probe anytime in Settings → Device &amp; models.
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
            </div>
          )}

          {step === 2 && (
            <div className="space-y-3">
              <h3 className="text-sm font-semibold">Choose a model path</h3>
              <p className="wb-muted leading-relaxed">
                <strong>Agent OS ships without a model.</strong> This walkthrough uses offline sample data. Select the mode you plan to set up afterwards.
              </p>
              <label className="block space-y-1">
                <span className="wb-muted font-medium">Model mode</span>
                <select
                  className="wb-input min-h-[44px] w-full"
                  value={modelMode}
                  onChange={(e) => setModelMode(e.target.value as 'sample' | 'local' | 'provider')}
                >
                  <option value="sample">Guided sample (Ready offline · $0 · zero network)</option>
                  <option value="local">Local model (Bring your own Ollama / Unsloth / LM Studio / GGUF)</option>
                  <option value="provider">Connected provider (Opt-in BYOK — review data destination first)</option>
                </select>
              </label>
            </div>
          )}

          {step === 3 && (
            <div className="space-y-3">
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
            </div>
          )}

          {step === 4 && (
            <div className="space-y-3">
              <h3 className="text-sm font-semibold">Review your first task</h3>
              <div className="wb-panel-alt flex flex-wrap gap-2 rounded-lg border p-3 text-[11px]">
                <span className="wb-badge">Visibility: Only you · This device</span>
                <span className="wb-badge">Max cost: $0</span>
                <span className="wb-badge">Learning: Off</span>
              </div>
              <label className="block space-y-1">
                <span className="wb-muted font-medium">Task prompt</span>
                <textarea
                  rows={3}
                  className="wb-input w-full"
                  value={firstTaskPrompt}
                  onChange={(e) => setFirstTaskPrompt(e.target.value)}
                />
              </label>
            </div>
          )}

          {step === 5 && (
            <div className="space-y-3">
              <div className="flex items-center gap-2">
                <CheckCircle2 size={18} style={{ color: 'var(--wb-success)' }} aria-hidden="true" />
                <h3 className="text-sm font-semibold">Ready to view your first result</h3>
              </div>
              <p className="wb-muted leading-relaxed">
                Preview <strong>{agentName}</strong> offline with Browse-Only <strong>$0</strong> and Learning <strong>Off</strong>. This sample creates no agent and changes no model settings. {modelMode !== 'sample' && 'To run live work, configure your model in Settings and create an agent in My Agents.'}
              </p>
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
            >
              Next
              <ArrowRight size={14} aria-hidden="true" />
            </button>
          ) : (
            <button
              type="button"
              className="wb-btn wb-btn-accent min-h-[44px] px-4"
              disabled={saving}
              onClick={handleFinish}
            >
              {saving ? 'Finishing…' : 'Finish & view sample result'}
            </button>
          )}
        </footer>
      </div>
    </div>
  );
}
