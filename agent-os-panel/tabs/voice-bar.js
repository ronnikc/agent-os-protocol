/**
 * Local-First Voice Control Bar (`agent-os-panel/tabs/voice-bar.js` — Phase 14 / AO-14E).
 *
 * Progressive & privacy-first:
 * - Supports 100% offline Local Whisper / Piper or zero-install Browser Web Speech API,
 *   plus strictly opt-in Cloud BYOK.
 * - Live editable transcript preview before sending; spoken Boss Agent status summaries.
 * - Gracefully degrades on fresh machines with zero voice engines installed.
 * - Security Invariant (`VOICE_CANNOT_SIGN`): voice can draft tasks, brief the Boss Agent,
 *   or open the Approvals modal, NEVER cryptographically sign or commit approvals.
 */

import { escapeHtml, fetchJson, postJson, showModal, closeModal } from '../app.js';

let cachedVoiceCapability = null;

async function fetchVoiceStatus() {
  try {
    const data = await fetchJson('/api/voice/status');
    if (data?.ok) cachedVoiceCapability = data.capability;
  } catch {
    cachedVoiceCapability = {
      provider: 'disabled',
      configured: false,
      offline: true,
      recordingLeavesMachine: false,
      status: 'unconfigured',
      guidance: 'Voice control is optional and not configured on this machine.',
    };
  }
  return cachedVoiceCapability;
}

async function openVoiceModal() {
  const cap = await fetchVoiceStatus();
  const hasWebSpeech = Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);
  const badgeText = cap.offline ? '100% Local / Offline' : 'Cloud BYOK (Opt-In)';

  showModal(`
    <h2 style="margin-top:0;">Voice Control (Local-First)</h2>
    <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:10px;font-size:12px;">
      <span class="badge ${cap.configured ? 'badge-success' : 'badge-muted'}">${escapeHtml(cap.provider)} (${escapeHtml(cap.status)})</span>
      <span class="badge badge-info">${escapeHtml(badgeText)}</span>
      <span class="badge badge-warning" title="Voice transcripts cannot commit approvals or sign transactions">VOICE_CANNOT_SIGN Guard Active</span>
    </div>
    <p style="font-size:12px;color:var(--text-muted);margin:0 0 10px 0;">${escapeHtml(cap.guidance || '')}</p>
    <div class="skill-subcard" style="margin-bottom:10px;">
      <div style="display:flex;gap:8px;align-items:center;margin-bottom:8px;">
        <button type="button" class="btn btn-primary btn-sm" id="voice-btn-ptt" ${hasWebSpeech ? '' : 'title="Browser SpeechRecognition unavailable — type or use local Whisper"'}>
          🎙 Push to Talk
        </button>
        <button type="button" class="btn btn-secondary btn-sm" id="voice-btn-speak-summary">🔊 Speak Boss Status Summary</button>
        <span id="voice-recording-indicator" style="font-size:11px;color:var(--color-red);display:none;">● Listening...</span>
      </div>
      <label class="form-label">Editable Transcript Preview (review before drafting — voice never auto-commits)
        <textarea class="form-input" id="voice-transcript-input" rows="3" placeholder="Speak or dictate a task for the Boss Agent..."></textarea>
      </label>
      <div style="display:flex;gap:8px;margin-top:8px;">
        <button type="button" class="btn btn-primary btn-sm" id="voice-btn-draft">Preview Voice Draft Action</button>
      </div>
      <div id="voice-draft-preview" style="margin-top:10px;font-size:12px;"></div>
    </div>
    <div style="display:flex;justify-content:flex-end;">
      <button type="button" class="btn btn-secondary" id="voice-close-btn">Close</button>
    </div>
  `, { wide: true, keyboardDialog: true });

  document.getElementById('voice-close-btn')?.addEventListener('click', closeModal);

  const pttBtn = document.getElementById('voice-btn-ptt');
  const indicator = document.getElementById('voice-recording-indicator');
  const transcriptEl = document.getElementById('voice-transcript-input');

  pttBtn?.addEventListener('click', () => {
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) {
      const preview = document.getElementById('voice-draft-preview');
      if (preview) preview.textContent = 'Browser Web Speech API is unavailable here. Type above or connect local Whisper on 127.0.0.1.';
      return;
    }
    const rec = new SpeechRec();
    rec.lang = 'en-US';
    rec.interimResults = true;
    if (indicator) indicator.style.display = 'inline';
    rec.onresult = (ev) => {
      const text = Array.from(ev.results).map((r) => r[0]?.transcript || '').join(' ');
      if (transcriptEl) transcriptEl.value = text;
    };
    rec.onend = () => {
      if (indicator) indicator.style.display = 'none';
    };
    rec.onerror = () => {
      if (indicator) indicator.style.display = 'none';
    };
    rec.start();
  });

  document.getElementById('voice-btn-draft')?.addEventListener('click', async () => {
    const transcript = transcriptEl?.value?.trim() || '';
    const preview = document.getElementById('voice-draft-preview');
    if (!transcript || !preview) return;
    const res = await postJson('/api/voice/draft', { transcript });
    if (!res?.ok) {
      preview.textContent = `Draft failed: ${res?.error || 'unknown error'}`;
      return;
    }
    const d = res.draft;
    preview.innerHTML = `
      <div style="padding:8px;border:1px solid var(--border);border-radius:6px;background:var(--bg-base);">
        <div><strong>Intent:</strong> <code>${escapeHtml(d.intent)}</code> · <strong>canSign:</strong> <code>false</code></div>
        <div style="margin-top:4px;"><strong>Title:</strong> ${escapeHtml(d.title)}</div>
        ${d.notice ? `<div style="margin-top:4px;color:var(--color-yellow);">${escapeHtml(d.notice)}</div>` : ''}
      </div>
    `;
  });

  document.getElementById('voice-btn-speak-summary')?.addEventListener('click', async () => {
    const res = await postJson('/api/voice/summary', {});
    const preview = document.getElementById('voice-draft-preview');
    if (res?.summaryText && window.speechSynthesis) {
      const utter = new SpeechSynthesisUtterance(res.summaryText);
      window.speechSynthesis.speak(utter);
    }
    if (preview && res?.summaryText) {
      preview.textContent = `Spoken summary: "${res.summaryText}"`;
    }
  });
}

document.getElementById('btn-voice-ptt')?.addEventListener('click', () => {
  void openVoiceModal();
});
