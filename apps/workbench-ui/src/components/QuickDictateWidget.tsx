// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 54 / Sprint 54.0.2 (`P25`) — Optional Hideable Quick-Dictate Desktop Widget.
 *
 * - OFF and hidden by default; operator can show or hide at any time.
 * - Local-first ASR mode (`localOnlyAsr: true`) refuses cloud audio upload (0 bytes off-device).
 * - Optional non-blocking text-cleanup toggle; `VOICE_CANNOT_SIGN` is immutable (drafts only,
 *   never signs or commits approvals).
 * - Cancelling preserves the operator's existing unsent composer text verbatim.
 */

import { useState } from 'react';

export interface QuickDictateWidgetProps {
  visible: boolean;
  onHide: () => void;
  onInsertDraft: (draftText: string, downgradedWarning?: string) => void;
  onCancelPreservingDraft: () => void;
}

const PRIVILEGED_VERB_RE =
  /\b(approve|sign|confirm|pay|mint|deploy|transfer|spend|merge|publish|export|revoke|delete|authorize|authorise|grant|withdraw|purchase|send|reject|execute)\b/i;

function localCleanup(raw: string): string {
  const clean = raw
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b(?:uh+|um+|erm+)\b[,.]?\s*/gi, '')
    .replace(/\s+([.,!?;:])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return '';
  return clean[0]!.toUpperCase() + clean.slice(1);
}

export function QuickDictateWidget({
  visible,
  onHide,
  onInsertDraft,
  onCancelPreservingDraft,
}: QuickDictateWidgetProps) {
  const [localOnlyAsr, setLocalOnlyAsr] = useState(true);
  const [cleanupEnabled, setCleanupEnabled] = useState(false);
  const [rawUtterance, setRawUtterance] = useState('');
  const [notice, setNotice] = useState<string | null>(null);

  if (!visible) return null;

  const handleApplyDraft = () => {
    const raw = rawUtterance.normalize('NFKC').trim();
    if (!raw) return;
    const cleaned = cleanupEnabled ? localCleanup(raw) : raw;
    const hasPriv =
      PRIVILEGED_VERB_RE.test(raw) ||
      PRIVILEGED_VERB_RE.test(cleaned) ||
      (/\brelease\b(?!\s+(?:notes?|checklist|plan|summary|doc|docs|history)\b)/i.test(raw));
    if (hasPriv) {
      const warning =
        'VOICE_CANNOT_SIGN: Privileged approval/signing phrase downgraded to editable draft only. Physical confirmation required.';
      setNotice(warning);
      onInsertDraft(cleaned, warning);
    } else {
      setNotice(null);
      onInsertDraft(cleaned);
    }
    setRawUtterance('');
  };

  return (
    <section
      className="wb-panel rounded-xl border p-3 space-y-2 text-xs"
      aria-label="Quick-Dictate Local ASR Widget"
      data-testid="quick-dictate-widget"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <strong>Quick-Dictate (Optional · Local-First)</strong>
          <span className="wb-badge" data-testid="quick-dictate-privacy-badge">
            {localOnlyAsr ? 'Local-Only ASR · 0 Cloud Audio' : 'Opt-In Cloud BYOK'}
          </span>
          <span className="wb-badge">VOICE_CANNOT_SIGN</span>
        </div>
        <button
          type="button"
          className="wb-btn min-h-[28px] text-[11px]"
          onClick={onHide}
          data-testid="quick-dictate-hide-btn"
        >
          Hide Widget
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-4">
        <label className="inline-flex items-center gap-1.5 cursor-pointer">
          <input
            type="checkbox"
            checked={localOnlyAsr}
            onChange={(e) => setLocalOnlyAsr(e.target.checked)}
            data-testid="quick-dictate-local-only-toggle"
          />
          <span>Local-only ASR (block cloud audio upload)</span>
        </label>
        <label className="inline-flex items-center gap-1.5 cursor-pointer">
          <input
            type="checkbox"
            checked={cleanupEnabled}
            onChange={(e) => setCleanupEnabled(e.target.checked)}
            data-testid="quick-dictate-cleanup-toggle"
          />
          <span>Non-blocking local text cleanup</span>
        </label>
      </div>

      {notice && (
        <div role="status" className="wb-alert text-[11px]" data-testid="quick-dictate-notice">
          {notice}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <input
          type="text"
          value={rawUtterance}
          onChange={(e) => setRawUtterance(e.target.value)}
          placeholder="Dictated text from local ASR (drafts only — never signs approvals)…"
          className="wb-input flex-1 min-w-[200px] min-h-[34px] text-xs"
          data-testid="quick-dictate-input"
        />
        <button
          type="button"
          className="wb-btn wb-btn-accent min-h-[34px]"
          disabled={!rawUtterance.trim()}
          onClick={handleApplyDraft}
          data-testid="quick-dictate-insert-btn"
        >
          Insert Draft
        </button>
        <button
          type="button"
          className="wb-btn min-h-[34px]"
          onClick={() => {
            setRawUtterance('');
            setNotice(null);
            onCancelPreservingDraft();
          }}
          data-testid="quick-dictate-cancel-btn"
        >
          Cancel (Keep Composer Draft)
        </button>
      </div>
    </section>
  );
}
