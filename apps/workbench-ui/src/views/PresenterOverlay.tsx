// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 40 Sprint 40.0.8 — Privacy-Safe Desktop Presenter Mode (`D11`).
 *
 * Invariants:
 * - Strict allowlist projection: zero private filenames, drafts, balances, internal IDs,
 *   notifications, command history, or operator controls appear in any frame or exit screen.
 * - Clearly labels `• SAMPLE REPLAY` vs separately selected `APPROVED LIVE RESULT`.
 * - Full keyboard control (`Space`, `ArrowLeft`, `ArrowRight`, `Escape`) + `prefers-reduced-motion`.
 * - Mandatory Safe Exit confirmation dialog: never automatically returns to private workspace.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Pause, Play, ShieldCheck, X } from 'lucide-react';

export interface PresenterChapter {
  index: number;
  code: string;
  label: string;
  startSec: number;
  endSec: number;
  headline: string;
  body: string;
}

export interface PresenterOverlayProps {
  open: boolean;
  mode: 'sample_replay' | 'approved_live_result';
  provenancePill: string;
  chapters: PresenterChapter[];
  reducedMotion: boolean;
  onConfirmExit: () => void;
}

function formatClock(sec: number): string {
  const clamped = Math.max(0, Math.min(45, Math.floor(sec)));
  return `0:${String(clamped).padStart(2, '0')} / 0:45`;
}

export function PresenterOverlay({
  open,
  provenancePill,
  chapters,
  reducedMotion,
  onConfirmExit,
}: PresenterOverlayProps) {
  const [chapterIdx, setChapterIdx] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [exitConfirmOpen, setExitConfirmOpen] = useState(false);

  const stage = useRef<HTMLDialogElement>(null);
  const confirmation = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = stage.current;
    if (!open || !dialog) return;
    const trigger = document.activeElement;
    dialog.showModal();
    return () => {
      dialog.close();
      if (trigger instanceof HTMLElement) trigger.focus();
    };
  }, [open]);
  useLayoutEffect(() => {
    const dialog = confirmation.current;
    if (!exitConfirmOpen || !dialog) return;
    dialog.showModal();
    return () => dialog.close();
  }, [exitConfirmOpen]);

  const safeChapters = useMemo(() => chapters.length > 0 ? chapters : [
    { index: 1, code: '01', label: 'Brief', startSec: 0, endSec: 9, headline: 'Private Supplier Quote Verification', body: 'Compare quotes locally at $0 spend with zero external data egress.' },
    { index: 2, code: '02', label: 'Scope', startSec: 9, endSec: 18, headline: 'Scoped Local Agent', body: 'Minimum permissions · Private on this device.' },
    { index: 3, code: '03', label: 'Execution', startSec: 18, endSec: 27, headline: 'Local Run', body: 'Completed locally with zero silent cloud fallback.' },
    { index: 4, code: '04', label: 'Review', startSec: 27, endSec: 36, headline: 'Human Approval Gate', body: 'Browse only · $0 automatic spend.' },
    { index: 5, code: '05', label: 'Delivery', startSec: 36, endSec: 45, headline: 'Verified Outcome', body: 'Structured deliverable ready for owner decision.' },
  ], [chapters]);

  const goChapter = useCallback((nextIdx: number) => {
    const clamped = Math.max(0, Math.min(safeChapters.length - 1, nextIdx));
    setChapterIdx(clamped);
    setElapsedSec(safeChapters[clamped].startSec);
  }, [safeChapters]);

  const togglePlay = useCallback(() => {
    if (reducedMotion) return;
    if (elapsedSec >= 45) goChapter(0);
    setPlaying(p => !p);
  }, [elapsedSec, reducedMotion, goChapter]);

  useEffect(() => {
    if (!open) {
      setPlaying(false);
      setExitConfirmOpen(false);
      setChapterIdx(0);
      setElapsedSec(0);
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (exitConfirmOpen) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        setPlaying(false);
        setExitConfirmOpen(true);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        goChapter(chapterIdx + 1);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        goChapter(chapterIdx - 1);
      } else if (e.key === ' ' && !exitConfirmOpen) {
        e.preventDefault();
        togglePlay();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [chapterIdx, exitConfirmOpen, goChapter, open, togglePlay]);

  useEffect(() => {
    if (!open || !playing || reducedMotion || exitConfirmOpen) return;
    const id = window.setInterval(() => {
      setElapsedSec((prev) => {
        const next = prev + 1;
        if (next >= 45) {
          setPlaying(false);
          setChapterIdx(safeChapters.length - 1);
          return 45;
        }
        const idx = safeChapters.findIndex((c) => next >= c.startSec && next < c.endSec);
        if (idx >= 0) setChapterIdx(idx);
        return next;
      });
    }, 1000);
    return () => window.clearInterval(id);
  }, [exitConfirmOpen, open, playing, reducedMotion, safeChapters]);

  if (!open) return null;

  const current = safeChapters[chapterIdx] ?? safeChapters[0];

  return (
    <dialog
      ref={stage}
      onCancel={e => { e.preventDefault(); setPlaying(false); setExitConfirmOpen(true); }}
      className="fixed inset-0 m-0 flex h-dvh max-h-none w-screen max-w-none flex-col justify-between gap-3 overflow-y-auto border-0 p-8"
      style={{ background: '#080f1d', color: '#f3f7ff' }}
      role="dialog"
      aria-modal="true"
      aria-label="Privacy-safe Presenter Mode"
      data-testid="desktop-presenter-overlay"
    >
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <span
            className="rounded-full border px-3 py-1 font-mono text-xs font-semibold"
            style={{ borderColor: '#ffd18a', color: '#ffd18a', background: 'rgba(255, 209, 138, 0.12)' }}
          >
            {provenancePill}
          </span>
          <span className="font-mono text-xs" style={{ color: '#a4b9d2' }}>
            {formatClock(elapsedSec)}
          </span>
        </div>
        <button
          type="button"
          className="wb-btn min-h-[44px]"
          onClick={() => { setPlaying(false); setExitConfirmOpen(true); }}
          aria-label="Exit presentation mode"
        >
          <X size={15} aria-hidden="true" />
          Exit presentation (Esc)
        </button>
      </header>

      <div className="mx-auto my-auto max-w-3xl space-y-5 text-center" aria-live="polite">
        <div className="font-mono text-sm uppercase tracking-widest" style={{ color: '#4ce4cd' }}>
          CHAPTER {current.code} · {current.label.toUpperCase()}
        </div>
        <h2 className="text-3xl font-bold tracking-tight sm:text-4xl">{current.headline}</h2>
        <p className="mx-auto max-w-2xl text-base leading-relaxed sm:text-lg" style={{ color: '#c8d9ed' }}>
          {current.body}
        </p>
      </div>

      <footer className="mx-auto flex w-full max-w-3xl flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <button type="button" className="wb-btn min-h-[44px]" onClick={() => goChapter(chapterIdx - 1)} disabled={chapterIdx === 0} aria-label="Previous chapter">
            <ChevronLeft size={16} aria-hidden="true" /> Prev
          </button>
          <button type="button" className="wb-btn wb-btn-accent min-h-[44px] px-4" onClick={togglePlay} disabled={reducedMotion}>
            {playing ? <Pause size={15} aria-hidden="true" /> : <Play size={15} aria-hidden="true" />}
            {reducedMotion ? 'Manual step (Reduced motion)' : playing ? 'Pause (Space)' : 'Play (Space)'}
          </button>
          <button type="button" className="wb-btn min-h-[44px]" onClick={() => goChapter(chapterIdx + 1)} disabled={chapterIdx === safeChapters.length - 1} aria-label="Next chapter">
            Next <ChevronRight size={16} aria-hidden="true" />
          </button>
        </div>

        <ol className="flex items-center gap-1.5" aria-label="Presentation chapters">
          {safeChapters.map((c, idx) => (
            <li key={c.code}>
              <button
                type="button"
                className="wb-btn min-h-[38px] px-2.5 font-mono text-xs"
                style={idx === chapterIdx ? { borderColor: '#4ce4cd', color: '#4ce4cd' } : undefined}
                onClick={() => goChapter(idx)}
              >
                {c.code}
              </button>
            </li>
          ))}
        </ol>
      </footer>

      {/* Mandatory Safe Exit Confirmation (zero automatic transition back to private workspace) */}
      {exitConfirmOpen && (
        <dialog ref={confirmation} onCancel={e => { e.preventDefault(); setExitConfirmOpen(false); }}
          className="fixed inset-0 m-0 flex h-dvh max-h-none w-screen max-w-none items-center justify-center border-0 p-4 text-inherit" style={{ background: 'rgba(2, 6, 23, 0.85)' }} role="alertdialog" aria-modal="true" aria-labelledby="presenter-safe-exit-title">
          <div className="wb-panel w-full max-w-md rounded-2xl border p-6 text-left space-y-4">
            <div className="flex items-center gap-2">
              <ShieldCheck size={18} style={{ color: '#4ce4cd' }} aria-hidden="true" />
              <h3 id="presenter-safe-exit-title" className="text-base font-semibold">
                Finished presenting?
              </h3>
            </div>
            <p className="text-sm leading-relaxed" style={{ color: '#c8d9ed' }}>
              Stop sharing your screen before returning to the private workspace.
            </p>
            <div className="flex flex-wrap justify-end gap-2">
              <button type="button" className="wb-btn min-h-[44px]" onClick={() => setExitConfirmOpen(false)}>
                Stay here
              </button>
              <button type="button" className="wb-btn wb-btn-accent min-h-[44px] px-4" onClick={onConfirmExit}>
                Return to workspace
              </button>
            </div>
          </div>
        </dialog>
      )}
    </dialog>
  );
}
