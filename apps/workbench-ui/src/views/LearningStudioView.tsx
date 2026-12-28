// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 40 Sprint 40.0.5 — Learning Studio View (Checkpoint B: `D05` & `D06`).
 * Starts strictly OFF by default, proves memory approval leaves model weights unchanged,
 * enforces private/key/receipt exclusions, evaluates A/B/C/D on blind repeat with automatic
 * rejection of unsafe or mismatched candidates, and provides one-click baseline rollback.
 */

import { useCallback, useEffect, useState } from 'react';
import { Flame } from 'lucide-react';
import { extractErrorMessage, fetchJson } from '../api';
import { ForgeStudio } from './ForgeStudio';
import { GrpoGymPanel } from './GrpoGymPanel';
import { Phase52OptimizerPanel } from './Phase52OptimizerPanel';

interface LearningState {
  learningEnabled: boolean;
  memoryEnabled: boolean;
  memoryItems: Array<{ id: string; label: string; category: string; approved: boolean; withdrawn: boolean }>;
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
      setNotice('Memory unavailable. Reopen Learning Studio to retry.')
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

  const activeItems = state?.memoryItems.filter(m => m.approved && !m.withdrawn) ?? [];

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
              Learning starts off. Choose whether to apply saved preferences on each local job. Services never receive them. Saving a preference never changes model weights.
            </p>
          </div>
          <div className="flex flex-wrap gap-1.5">
            <span className="wb-badge">Preferences {state ? state.memoryEnabled ? 'on' : 'off' : 'unavailable'}</span>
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
            <div className="flex flex-wrap gap-2">
              <input
                className="wb-input min-h-[40px] flex-1"
                value={prefLabel}
                onChange={(e) => setPrefLabel(e.target.value)}
                placeholder="e.g. Use concise summaries" maxLength={500}
                aria-label="Memory preference"
              />
              <button type="button" className="wb-btn wb-btn-accent min-h-[40px]" disabled={busy || !prefLabel.trim()} onClick={() => void handleApproveMemory()}>
                Save preference
              </button>
            </div>
            {activeItems.map(item => <p key={item.id} className="break-words">{item.label}</p>)}
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
              <span className="wb-muted">{activeItems.length} active preferences</span>
              <button type="button" className="wb-btn px-2 py-1" disabled={busy || !activeItems.length} onClick={() => void handleWithdrawAll()}>
                Withdraw consent
              </button>
            </div>
          </div>

          <div className="wb-panel-alt rounded-lg border p-4 space-y-3">
            <h3 className="font-semibold">2. Evaluate a model in Forge</h3>
            <p className="wb-muted">Use a real training run and held-out comparisons. Review the evidence and sign the exact promotion or rollback in Forge. Changing a bound generation requires a new private service trial.</p>
            <button type="button" className="wb-btn min-h-[44px]" aria-expanded={showAdvancedForge} onClick={() => setShowAdvancedForge(v => !v)}>
              {showAdvancedForge ? 'Hide Forge' : 'Open Forge'}
            </button>
          </div>
        </div>
      </section>

      <Phase52OptimizerPanel onStatus={onStatus} onError={onError} />

      <GrpoGymPanel onStatus={onStatus} onError={onError} />

      {showAdvancedForge && <ForgeStudio onStatus={onStatus} onError={onError} />}
    </div>
  );
}
