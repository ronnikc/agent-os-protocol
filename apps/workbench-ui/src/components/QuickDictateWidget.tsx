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

import { useEffect, useRef, useState } from 'react';
import { fetchJson } from '../api';

// Normalize browser recordings to mono 16 kHz PCM for loopback Whisper servers.
async function wavBase64(blob: Blob) {
  const rate = 16000;
  const ctx = new OfflineAudioContext(1, rate, rate);
  const audio = await ctx.decodeAudioData(await blob.arrayBuffer());
  if (!audio.length || audio.duration > 21) throw new Error('Record up to 20 seconds.');
  const samples = audio.getChannelData(0);
  const data = new DataView(new ArrayBuffer(44 + samples.length * 2));
  const literal = (at: number, str: string) => [...str].forEach((ch, i) => data.setUint8(at+i, ch.charCodeAt(0)));
  literal(0, 'RIFF'); data.setUint32(4, data.byteLength-8, true); literal(8, 'WAVEfmt ');
  data.setUint32(16, 16, true); data.setUint16(20, 1, true); data.setUint16(22, 1, true);
  data.setUint32(24, rate, true); data.setUint32(28, rate*2, true); data.setUint16(32, 2, true);
  data.setUint16(34, 16, true); literal(36, 'data'); data.setUint32(40, samples.length*2, true);
  samples.forEach((n, i) => data.setInt16(44+i*2, Math.max(-32768, Math.min(32767, Math.round(n*32767))), true));
  const bytes = new Uint8Array(data.buffer);
  let raw = '';
  for (let i = 0; i < bytes.length; i += 8192) raw += String.fromCharCode(...bytes.subarray(i, i+8192));
  return btoa(raw);
}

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
  const [phase, setPhase] = useState<'idle' | 'starting' | 'recording' | 'transcribing'>('idle');
  const recorder = useRef<MediaRecorder | null>(null);
  const pending = useRef<AbortController | null>(null);
  const timer = useRef<number | undefined>(undefined);
  function stop() {
    window.clearTimeout(timer.current);
    const rec = recorder.current;
    if (rec && rec.state !== 'inactive') rec.stop();
    rec?.stream.getTracks().forEach(track => track.stop());
    recorder.current = null;
  }
  function cancel() {
    pending.current?.abort();
    stop();
  }
  useEffect(() => {
    if (!visible) {
      setPhase('idle');
      setRawUtterance('');
      setNotice(null);
    }
    return cancel;
  }, [visible]);
  const [cleanupEnabled, setCleanupEnabled] = useState(false);
  const [rawUtterance, setRawUtterance] = useState('');
  const [notice, setNotice] = useState<string | null>(null);

  async function record() {
    if (phase === 'recording') { stop(); return; }
    if (phase !== 'idle') return;
    const controller = new AbortController();
    const { signal } = controller;
    pending.current = controller;
    setPhase('starting');
    setNotice(null);
    let stream: MediaStream | undefined;
    try {
      const cfg = await fetchJson<{localAsrConfigured: boolean}>('/api/workbench/phase54/dictation', {signal});
      if (signal.aborted) return;
      if (!cfg.localAsrConfigured) throw new Error('Set AGENT_OS_LOCAL_WHISPER_URL to a loopback Whisper service first.');
      stream = await navigator.mediaDevices.getUserMedia({audio: {channelCount: 1}});
      if (signal.aborted) return;
      const rec = new MediaRecorder(stream);
      const parts: Blob[] = [];
      recorder.current = rec;
      await new Promise<void>((resolve, reject) => {
        rec.ondataavailable = ev => { if (ev.data.size) parts.push(ev.data); };
        rec.onstop = () => resolve();
        rec.onerror = () => reject(new Error('Recording failed.'));
        rec.start();
        setPhase('recording');
        timer.current = window.setTimeout(stop, 20_000);
      });
      if (signal.aborted) return;
      stop();
      setPhase('transcribing');
      const audio = await wavBase64(new Blob(parts, {type: rec.mimeType}));
      if (signal.aborted) return;
      const result = await fetchJson<{rawTranscript: string; latency: {elapsedMs: number}}>(
        '/api/workbench/phase54/dictation/transcribe',
        {method:'POST', signal, body: JSON.stringify({audio, cleanupEnabled})});
      if (!signal.aborted) {
        setRawUtterance(result.rawTranscript);
        setNotice('Local transcription took ' + result.latency.elapsedMs + ' ms. Review before inserting.');
      }
    } catch (err) {
      if (!signal.aborted) setNotice(err instanceof Error ? err.message : 'Local transcription failed.');
    } finally {
      stream?.getTracks().forEach(track => track.stop());
      if (!signal.aborted) { stop(); setPhase('idle'); }
    }
  }

  if (!visible) return null;

  const handleApplyDraft = () => {
    const raw = rawUtterance.normalize('NFKC').trim();
    if (!raw) return;
    const cleaned = cleanupEnabled ? localCleanup(raw) : raw;
    const hasPriv =
      PRIVILEGED_VERB_RE.test(raw) ||
      PRIVILEGED_VERB_RE.test(cleaned) ||
      (/\brelease\b(?!\s+(?:notes?|checklist|plan|summary|doc|docs|history)\b)/i.test(raw));
    if (hasPriv || /\brelease\b(?!\s+(?:notes?|checklist|plan|summary|doc|docs|history)\b)/i.test(cleaned)) {
      const warning =
        'VOICE_CANNOT_SIGN: Privileged approval/signing phrase held for review. Physical confirmation required.';
      setNotice(warning);
      // Keep privileged language out of the ordinary composer, even on Enter.
      return;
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
            Local ASR only
          </span>
          <span className="wb-badge">VOICE_CANNOT_SIGN</span>
        </div>
        <button
          type="button"
          className="wb-btn min-h-[28px] text-[11px]"
          onClick={() => { cancel(); onHide(); }}
          data-testid="quick-dictate-hide-btn"
        >
          Hide Widget
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-4">
        <button type="button" className="wb-btn" disabled={phase === 'starting' || phase === 'transcribing' || !!rawUtterance}
          data-testid="quick-dictate-record" onClick={() => void record()}>
          {phase === 'recording' ? 'Stop and transcribe' : phase === 'starting' ? 'Starting…' : phase === 'transcribing' ? 'Transcribing…' : 'Record locally (20s)'}
        </button>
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
          disabled={phase !== 'idle'}
          onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); } }}
          value={rawUtterance}
          onChange={(e) => setRawUtterance(e.target.value)}
          placeholder="Dictated text from local ASR (drafts only — never signs approvals)…"
          className="wb-input flex-1 min-w-[200px] min-h-[34px] text-xs"
          data-testid="quick-dictate-input"
        />
        <button
          type="button"
          className="wb-btn wb-btn-accent min-h-[34px]"
          disabled={phase !== 'idle' || !rawUtterance.trim()}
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
            cancel(); onCancelPreservingDraft();
          }}
          data-testid="quick-dictate-cancel-btn"
        >
          Cancel (Keep Composer Draft)
        </button>
      </div>
    </section>
  );
}
