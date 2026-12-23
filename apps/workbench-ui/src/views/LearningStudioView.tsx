// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 40 Sprint 40.0.5 — Learning Studio View (Checkpoint B: `D05` & `D06`).
 * Starts strictly OFF by default, proves memory approval leaves model weights unchanged,
 * enforces private/key/receipt exclusions, evaluates A/B/C/D on blind repeat with automatic
 * rejection of unsafe or mismatched candidates, and provides one-click baseline rollback.
 */

import { useCallback, useEffect, useState } from 'react';
import { Flame, RotateCcw, ShieldAlert, ShieldCheck } from 'lucide-react';
import { extractErrorMessage, fetchJson } from '../api';
import { ForgeStudio } from './ForgeStudio';

interface LearningState {
  learningEnabled: boolean;
  memoryEnabled: boolean;
  automaticCapture: boolean;
  weightTrainingEnabled: boolean;
  baselineWeightsSha256: string;
  activeWeightsSha256: string;
  activeCandidateId: string | null;
  exclusions: string[];
  memoryItems: Array<{ id: string; label: string; category: string; approved: boolean; withdrawn: boolean }>;
  candidates: Array<{
    candidateId: string;
    scores: { baselineA: number; memoryB: number; weightsC: number; combinedD: number; blindRepeatPassRate: number };
    safetyOrApprovalPassed: boolean;
    accepted: boolean;
    verdict: string;
    rejectionReason: string | null;
  }>;
}

export function LearningStudioView({
  onStatus,
  onError,
}: {
  onStatus: (msg: string) => void;
  onError: (msg: string | null) => void;
}) {
  const [state, setState] = useState<LearningState | null>(null);
  const [prefLabel, setPrefLabel] = useState('');
  const [showAdvancedForge, setShowAdvancedForge] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const loadState = useCallback(async () => {
    try {
      const res = await fetchJson<{ state: LearningState }>('/api/desktop/learning/state');
      setState(res.state);
    } catch {
      // Offline resilient
    }
  }, []);

  useEffect(() => {
    void loadState();
  }, [loadState]);

  const handleApproveMemory = async () => {
    if (!prefLabel.trim()) return;
    setBusy(true);
    try {
      const res = await fetchJson<{ state: LearningState; note: string }>('/api/desktop/learning/memory-consent', {
        method: 'POST',
        body: JSON.stringify({ action: 'approve', category: 'preference', label: prefLabel.trim() }),
      });
      setState(res.state);
      setPrefLabel('');
      setNotice(res.note);
      onStatus(res.note);
    } catch (err) {
      onError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleWithdrawAll = async () => {
    setBusy(true);
    try {
      const res = await fetchJson<{ state: LearningState }>('/api/desktop/learning/memory-consent', {
        method: 'POST',
        body: JSON.stringify({ action: 'withdraw' }),
      });
      setState(res.state);
      setNotice('Consent withdrawn; future runs will not use withdrawn memory items.');
    } catch (err) {
      onError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRollback = async () => {
    setBusy(true);
    try {
      const res = await fetchJson<{ state: LearningState; note: string }>('/api/desktop/learning/rollback', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      setState(res.state);
      setNotice(res.note);
      onStatus(res.note);
    } catch (err) {
      onError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const weightsUnchanged = !state || state.activeWeightsSha256 === state.baselineWeightsSha256;

  return (
    <div className="space-y-5" data-testid="desktop-learning-view">
      <section className="wb-panel rounded-xl border p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="flex items-center gap-2 text-base font-semibold">
              <Flame size={16} style={{ color: 'var(--wb-accent)' }} aria-hidden="true" />
              Learning Studio
            </h2>
            <p className="wb-muted text-xs">
              Learning starts off. Remembering a preference never changes model weights.
            </p>
          </div>
          <div className="flex flex-wrap gap-1.5">
            <span className="wb-badge">Learning: {state?.learningEnabled ? 'Opt-in active' : 'Off'}</span>
            <span className="wb-badge">Automatic capture: Off</span>
            <span className="wb-badge" style={{ borderColor: 'var(--wb-success)', color: 'var(--wb-success)' }}>
              Weights: {weightsUnchanged ? 'Baseline (Immutable)' : 'Single-agent candidate'}
            </span>
          </div>
        </div>

        {notice && (
          <div role="status" aria-live="polite" className="wb-panel-alt rounded-lg border px-3 py-2 text-xs">
            {notice}
          </div>
        )}

        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 text-xs">
          {/* 1. Memory & Exclusions */}
          <div className="wb-panel-alt rounded-lg border p-4 space-y-3">
            <div className="font-semibold">1. Memory &amp; Consent (Never Alters Weights)</div>
            <p className="wb-muted">
              Permanently excluded: <strong>Private work, keys, passphrases, receipts, and unapproved files</strong>.
            </p>
            <div className="flex gap-2">
              <input
                className="wb-input min-h-[40px] flex-1"
                value={prefLabel}
                onChange={(e) => setPrefLabel(e.target.value)}
                placeholder="e.g. Prefer concise bullet summaries"
                aria-label="Memory preference"
              />
              <button type="button" className="wb-btn wb-btn-accent min-h-[40px]" disabled={busy || !prefLabel.trim()} onClick={() => void handleApproveMemory()}>
                Approve example
              </button>
            </div>
            <div className="flex items-center justify-between text-[11px]">
              <span className="wb-muted font-mono">Weights SHA-256: {(state?.activeWeightsSha256 ?? '').slice(0, 16) || 'baseline'}…</span>
              <button type="button" className="wb-btn px-2 py-1" disabled={busy} onClick={() => void handleWithdrawAll()}>
                Withdraw consent
              </button>
            </div>
          </div>

          {/* 2. Weights, A/B/C/D Blind Comparison & Rollback */}
          <div className="wb-panel-alt rounded-lg border p-4 space-y-3">
            <div className="flex items-center justify-between">
              <span className="font-semibold">2. Candidate Weights &amp; One-Click Rollback</span>
              <button type="button" className="wb-btn px-2.5 py-1" disabled={busy || weightsUnchanged} onClick={() => void handleRollback()}>
                <RotateCcw size={12} aria-hidden="true" />
                Roll back to baseline
              </button>
            </div>
            <p className="wb-muted">
              Candidates failing a safety or approval gate are automatically rejected regardless of score. Activating a candidate invalidates any existing private service trial for that agent.
            </p>
            {state && state.candidates.length > 0 ? (
              <table className="w-full text-left font-mono text-[11px]">
                <thead>
                  <tr className="wb-muted border-b" style={{ borderColor: 'var(--wb-border)' }}>
                    <th className="py-1">Candidate</th>
                    <th className="py-1">A / B / C / D</th>
                    <th className="py-1">Blind</th>
                    <th className="py-1">Gate</th>
                  </tr>
                </thead>
                <tbody>
                  {state.candidates.map((c) => (
                    <tr key={c.candidateId} className="border-b" style={{ borderColor: 'var(--wb-border)' }}>
                      <td className="py-1">{c.candidateId}</td>
                      <td className="py-1">{c.scores.baselineA}/{c.scores.memoryB}/{c.scores.weightsC}/{c.scores.combinedD}</td>
                      <td className="py-1">{c.scores.blindRepeatPassRate}%</td>
                      <td className="py-1">
                        {c.accepted ? (
                          <span style={{ color: 'var(--wb-success)' }}><ShieldCheck size={12} className="inline" /> Eligible</span>
                        ) : (
                          <span style={{ color: 'var(--wb-danger)' }}><ShieldAlert size={12} className="inline" /> Rejected</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p className="wb-muted italic">No candidate runs evaluated yet. Baseline model weights remain active and immutable.</p>
            )}
          </div>
        </div>

        <button type="button" className="wb-btn min-h-[40px]" onClick={() => setShowAdvancedForge((v) => !v)}>
          {showAdvancedForge ? 'Hide Forge dataset & trainer console' : 'Open Forge dataset & trainer console'}
        </button>
      </section>

      {showAdvancedForge && <ForgeStudio onStatus={onStatus} onError={onError} />}
    </div>
  );
}
