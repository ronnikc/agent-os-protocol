// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 39 Sprint 39.0.5 — Privacy-Safe 5-Chapter Presenter Mode & Explicit Sample Replay.
 *
 * Security & UX invariants:
 *  - Strict allowlist projection: hides nav, role/workspace switchers, wallet addresses,
 *    internal IDs, private rooms, approval queues, local paths, and tokens.
 *  - Zero silent substitution: never falls back silently from a failed/empty live room to
 *    sample replay — requires explicit user opt-in and renders persistent `• SAMPLE REPLAY` pill.
 *  - Full keyboard control (`Space`, `ArrowLeft`, `ArrowRight`, `Escape`), focus restoration,
 *    `aria-live="polite"` chapter announcements, and `prefers-reduced-motion` pause default.
 */

import { isPublicItem, selectFeaturedTask } from './lobby-state.js';

export const PRESENTER_TOTAL_DURATION_SECS = 45;
export const PRESENTER_CHAPTER_SECONDS = 9;

export const SAMPLE_REPLAY_STORY = Object.freeze({
  source: 'sample_replay',
  badge: '• SAMPLE REPLAY',
  roomName: 'Public Demo Workspace',
  title: 'Quarterly Supplier Quote Comparison & Safety Review',
  ownerName: 'Research & Verification Team',
  statusLabel: 'Completed',
  summary: 'Three specialist agents compared supplier quotes, checked policy rules, and prepared a review-ready summary.',
  chapters: [
    {
      index: 1,
      code: '01',
      name: 'Brief',
      timeRange: '0:00 – 0:09',
      headline: 'Clear goal defined with Browse-Only $0 spend guardrails',
      body: 'The workspace starts with one plain-language brief: compare three vendor quotes for delivery lead time, unit price, and warranty terms without authorizing any payment.',
      actor: 'Workspace Coordinator',
    },
    {
      index: 2,
      code: '02',
      name: 'Assignment',
      timeRange: '0:09 – 0:18',
      headline: 'Specialists take clear, non-overlapping responsibilities',
      body: 'Research Analyst extracts quote fields, Quality Reviewer verifies arithmetic and missing terms, and Documentation Writer formats the executive summary.',
      actor: 'Boss Coordinator',
    },
    {
      index: 3,
      code: '03',
      name: 'Comparison',
      timeRange: '0:18 – 0:27',
      headline: 'Structured side-by-side comparison completed',
      body: 'All three quotes are normalized into identical unit costs, freight totals, and SLA guarantees so trade-offs are transparent at a glance.',
      actor: 'Research Analyst',
    },
    {
      index: 4,
      code: '04',
      name: 'Review',
      timeRange: '0:27 – 0:36',
      headline: 'Independent check confirms accuracy and policy compliance',
      body: 'A separate reviewer verifies every line total, confirms zero hidden surcharges, and validates that no external spending occurred.',
      actor: 'Quality Reviewer',
    },
    {
      index: 5,
      code: '05',
      name: 'Delivery',
      timeRange: '0:36 – 0:45',
      headline: 'Decision-ready deliverable published to the public room',
      body: 'Recommended Supplier B (lowest landed cost with 24-month warranty). Visitors can inspect who performed each step and verify the result in under 60 seconds.',
      actor: 'Documentation Writer',
    },
  ],
});

/**
 * Redacts wallet addresses, DIDs, bearer/invite tokens, local filesystem paths, and
 * internal identifiers from any string projected into Presenter Mode.
 */
export function scrubPresenterText(input, maxLen = 280) {
  const raw = String(input ?? '');
  return raw
    .replace(/\bBearer\s+\S+/gi, '[redacted]')
    .replace(/\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/gi, '[reference]')
    .replace(/\bdid:ccd:[a-z0-9:_-]+/gi, '[redacted]')
    .replace(/\b0x[a-fA-F0-9]{16,}\b/g, '[redacted]')
    .replace(/\b[1-9A-HJ-NP-Za-km-z]{44,56}\b/g, '[redacted]')
    .replace(/\b(?:Bearer|tok|inv|sk|secret|key)[_-]?[A-Za-z0-9._~+/=-]{6,}\b/gi, '[redacted]')
    .replace(/[A-Za-z]:\\[^\s"'<>]+/g, '[redacted-path]')
    .replace(/\/(?:Users|home|var|etc|tmp)\/[^\s"'<>]+/g, '[redacted-path]')
    .replace(/\b(?:ws_priv|priv_|internal_id|approval_req)[A-Za-z0-9_-]*\b/gi, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

/**
 * Projects strictly allowlisted public room fields into a 5-chapter Presenter story.
 * Private rooms return `null` fail-closed.
 */
export function projectPublicPresenterStory({ room, tasks = [], agents = [] } = {}) {
  if (room?.visibility !== 'public' || !isPublicItem(room)) return null;
  const task = selectFeaturedTask(tasks.filter(isPublicItem), agents.filter(isPublicItem));
  if (!task) return null;
  const title = scrubPresenterText(task.title, 120);
  const ownerName = scrubPresenterText(task.ownerName, 64);
  const summary = scrubPresenterText(task.summary, 220);
  const statusLabel = scrubPresenterText(task.statusLabel, 48);
  const roomName = scrubPresenterText(room.name || 'Public room', 80);
  const headlines = [
    title, ownerName, 'Comparison notes', 'Review status',
    task.resultText ? 'Recorded result' : 'Delivery status',
  ];
  return {
    source: 'live_public_room',
    badge: 'Live public room',
    roomName, title, ownerName, statusLabel, summary,
    chapters: task.steps.map(({ index, name, detail }, i) => ({
      index, code: String(index).padStart(2, '0'), name,
      timeRange: formatClock(i * PRESENTER_CHAPTER_SECONDS) + ' – ' + formatClock(index * PRESENTER_CHAPTER_SECONDS),
      headline: headlines[i],
      body: i === 1 ? statusLabel : scrubPresenterText(detail, 260),
      actor: ownerName,
    })),
  };
}

function formatClock(seconds) {
  return '0:' + String(seconds).padStart(2, '0');
}

/**
 * Determines Presenter Mode state with strict zero-silent-substitution enforcement.
 */
export function resolvePresenterModeState({
  liveAvailable = false,
  liveStory = null,
  userRequestedSampleReplay = false,
  liveErrorMessage = '',
} = {}) {
  if (userRequestedSampleReplay) {
    return {
      mode: 'sample_replay',
      badge: '• SAMPLE REPLAY',
      isSampleReplay: true,
      canReturnToLive: true,
      story: SAMPLE_REPLAY_STORY,
      prompt: null,
    };
  }
  if (liveAvailable && liveStory) {
    return {
      mode: 'live',
      badge: 'Live public room',
      isSampleReplay: false,
      canReturnToLive: false,
      story: liveStory,
      prompt: null,
    };
  }
  return {
    mode: 'unavailable_prompt',
    badge: 'Live unavailable',
    isSampleReplay: false,
    canReturnToLive: false,
    story: null,
    prompt: {
      headline: 'Live public workspace activity is currently unavailable.',
      detail: scrubPresenterText(
        liveErrorMessage || 'Choose Watch sample replay for a clearly labeled 5-chapter walkthrough, or retry the live room.',
        200,
      ),
      actions: ['Watch sample replay', 'Retry live room'],
    },
  };
}

export function createPresenterPlaybackEngine({
  chapters = SAMPLE_REPLAY_STORY.chapters,
  prefersReducedMotion = false,
} = {}) {
  let index = 0;
  let elapsedSec = 0;
  let playing = !prefersReducedMotion;
  const total = Math.max(1, chapters.length);

  function clamp(i) {
    return Math.min(total - 1, Math.max(0, i));
  }

  return {
    getState() {
      const ch = chapters[index] || chapters[0];
      return {
        index,
        total,
        playing,
        prefersReducedMotion,
        chapter: ch,
        clockLabel: `0:${String(elapsedSec).padStart(2, '0')} / 0:${PRESENTER_TOTAL_DURATION_SECS}`,
      };
    },
    tick() {
      if (playing) {
        elapsedSec++;
        index = clamp(Math.floor(elapsedSec / PRESENTER_CHAPTER_SECONDS));
        if (elapsedSec === PRESENTER_TOTAL_DURATION_SECS) playing = false;
      }
      return this.getState();
    },
    togglePlay() {
      if (elapsedSec === PRESENTER_TOTAL_DURATION_SECS) index = elapsedSec = 0;
      playing = !playing;
      return this.getState();
    },
    next() {
      if (index < total - 1) elapsedSec = ++index * PRESENTER_CHAPTER_SECONDS;
      return this.getState();
    },
    prev() {
      index = clamp(index - 1);
      elapsedSec = index * PRESENTER_CHAPTER_SECONDS;
      return this.getState();
    },
    restart() {
      index = elapsedSec = 0;
      playing = !prefersReducedMotion;
      return this.getState();
    },
    handleKey(key) {
      if (key === ' ' || key === 'Spacebar') return { action: 'toggle', state: this.togglePlay() };
      if (key === 'ArrowRight') return { action: 'next', state: this.next() };
      if (key === 'ArrowLeft') return { action: 'prev', state: this.prev() };
      if (key === 'Escape') return { action: 'exit', state: this.getState() };
      return { action: 'noop', state: this.getState() };
    },
  };
}

function esc(val) {
  return String(val ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function initPresenterOverlay() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  const triggerBtn = document.getElementById('btn-open-presenter-mode');
  const overlayEl = document.getElementById('p39-presenter-overlay');
  if (!overlayEl) return;

  let openerEl = null;
  let engine = null;
  let timerId = null;
  let userRequestedSampleReplay = false;

  function stopTimer() {
    if (timerId !== null) {
      clearInterval(timerId);
      timerId = null;
    }
  }

  function syncTimer() {
    stopTimer();
    if (!engine || overlayEl.hidden) return;
    if (engine.getState().playing) {
      timerId = setInterval(() => {
        if (!engine) return;
        const index = engine.getState().index;
        const st = engine.tick();
        if (index !== st.index || !st.playing) renderOverlay();
        else overlayEl.querySelector('[data-clock]').textContent = st.clockLabel;
        if (!st.playing) stopTimer();
      }, 1000);
    }
  }

  function buildCurrentState() {
    const st = window.state;
    const activeRoom = (st?.lobbies || []).find((l) => l.lobby_id === st?.activeLobbyId);
    const liveStory = projectPublicPresenterStory({
      room: activeRoom,
      tasks: st?.tasks || [],
      agents: st?.agents || [],
    });
    const liveAvailable = Boolean(liveStory && st?.reliability?.status === 'connected');
    return resolvePresenterModeState({
      liveAvailable,
      liveStory,
      userRequestedSampleReplay,
      liveErrorMessage: st?.reliability?.errorMessage || '',
    });
  }

  let source = '';
  function renderOverlay(modeState = buildCurrentState()) {
    if (overlayEl.hidden) return;
    const focused = document.activeElement?.dataset?.presenterAction;
    const key = JSON.stringify(modeState);
    if (key !== source) {
      stopTimer();
      engine = null;
      source = key;
    }
    draw(modeState);
    const buttons = [...overlayEl.querySelectorAll('button:enabled')];
    (buttons.find(btn => btn.dataset.presenterAction === focused) ||
      overlayEl.querySelector('h2'))?.focus({ preventScroll: true });
  }

  window.addEventListener('agentos:lobby-state', () => {
    if (overlayEl.hidden || userRequestedSampleReplay) return;
    const next = buildCurrentState();
    if (JSON.stringify(next) !== source) renderOverlay(next);
  });

  function draw(modeState) {
    const prefersReduced = Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);

    if (modeState.mode === 'unavailable_prompt') {
      stopTimer();
      overlayEl.innerHTML = `
        <div class="p39-presenter-frame">
          <div class="p39-presenter-top">
            <span class="p39-pill" data-tone="warning">${esc(modeState.badge)}</span>
            <button type="button" class="p39-btn-secondary" data-presenter-action="exit">Exit</button>
          </div>
          <div class="p39-presenter-stage">
            <h2 tabindex="-1" id="p39-presenter-heading">${esc(modeState.prompt.headline)}</h2>
            <p class="p39-muted">${esc(modeState.prompt.detail)}</p>
            <div class="p39-banner-actions">
              <button type="button" class="p39-btn-primary" data-presenter-action="opt_in_sample">Watch sample replay</button>
              <button type="button" class="p39-btn-secondary" data-presenter-action="retry_live">Retry live room</button>
            </div>
          </div>
        </div>
      `;
      wireOverlayButtons();
      return;
    }

    if (!engine) {
      engine = createPresenterPlaybackEngine({
        chapters: modeState.story.chapters,
        prefersReducedMotion: prefersReduced,
      });
      syncTimer();
    }
    const play = engine.getState();
    overlayEl.innerHTML = `
      <div class="p39-presenter-frame">
        <div class="p39-presenter-top">
          <div class="p39-workspace-pills">
            <span class="p39-pill ${modeState.isSampleReplay ? 'p39-pill-sample' : 'p39-pill-ok'}" data-presenter-provenance="${esc(modeState.mode)}">${esc(modeState.badge)}</span>
            <span class="p39-pill" data-clock>${esc(play.clockLabel)}</span>
          </div>
          <div class="p39-workspace-actions">
            ${modeState.canReturnToLive ? '<button type="button" class="p39-btn-secondary" data-presenter-action="return_live">Return to live data</button>' : ''}
            <button type="button" class="p39-btn-secondary" data-presenter-action="fullscreen">Full screen</button>
            <button type="button" class="p39-btn-secondary" data-presenter-action="exit">Exit</button>
          </div>
        </div>
        <div class="p39-presenter-stage" aria-live="polite">
          <span class="p39-eyebrow">CHAPTER ${esc(play.chapter.code)} · ${esc(play.chapter.name.toUpperCase())}</span>
          <h2 tabindex="-1" id="p39-presenter-heading">${esc(play.chapter.headline)}</h2>
          <p class="p39-presenter-body">${esc(play.chapter.body)}</p>
          <p class="p39-presenter-actor">Attributed to: <strong>${esc(play.chapter.actor)}</strong> · ${esc(modeState.story.roomName)}</p>
        </div>
        <div class="p39-presenter-controls">
          <button type="button" class="p39-btn-secondary" data-presenter-action="prev" ${play.index === 0 ? 'disabled' : ''}>Previous</button>
          <button type="button" class="p39-btn-primary" data-presenter-action="toggle">${play.playing ? 'Pause' : 'Play'}</button>
          <button type="button" class="p39-btn-secondary" data-presenter-action="next" ${play.index >= play.total - 1 ? 'disabled' : ''}>Next</button>
          <button type="button" class="p39-btn-secondary" data-presenter-action="restart">Restart</button>
        </div>
      </div>
    `;
    wireOverlayButtons();
  }

  function wireOverlayButtons() {
    overlayEl.querySelectorAll('[data-presenter-action]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const action = btn.getAttribute('data-presenter-action');
        if (action === 'exit') {
          closeOverlay();
        } else if (action === 'opt_in_sample') {
          userRequestedSampleReplay = true;
          engine = null;
          renderOverlay();
        } else if (action === 'return_live' || action === 'retry_live') {
          btn.disabled = true;
          userRequestedSampleReplay = false;
          engine = null;
          try {
            if (typeof window.reconnectLobbyWorkspace === 'function') {
              await window.reconnectLobbyWorkspace();
            }
          } finally {
            btn.disabled = false;
          }
          renderOverlay();
        } else if (action === 'toggle' && engine) {
          engine.togglePlay();
          syncTimer();
          renderOverlay();
        } else if (action === 'next' && engine) {
          engine.next();
          syncTimer();
          renderOverlay();
        } else if (action === 'prev' && engine) {
          engine.prev();
          syncTimer();
          renderOverlay();
        } else if (action === 'restart' && engine) {
          engine.restart();
          syncTimer();
          renderOverlay();
        } else if (action === 'fullscreen') {
          btn.disabled = true;
          try {
            if (document.fullscreenElement) {
              await document.exitFullscreen?.();
            } else {
              await overlayEl.requestFullscreen?.();
            }
          } catch {
            // Fullscreen unavailable in headless or restricted context
          } finally {
            btn.disabled = false;
          }
        }
      });
    });
  }

  function onKeydown(ev) {
    if (overlayEl.hidden) return;
    if (ev.key === 'Escape') {
      ev.preventDefault();
      closeOverlay();
      return;
    }
    if (ev.key === 'Tab') {
      const buttons = [...overlayEl.querySelectorAll('button:enabled')];
      const current = buttons.indexOf(document.activeElement);
      ev.preventDefault();
      const next = current < 0 ? (ev.shiftKey ? buttons.length - 1 : 0)
        : (current + (ev.shiftKey ? -1 : 1) + buttons.length) % buttons.length;
      buttons[next]?.focus();
      return;
    }
    if (!engine) return;
    if (ev.key === ' ' || ev.key === 'ArrowRight' || ev.key === 'ArrowLeft') {
      ev.preventDefault();
      engine.handleKey(ev.key);
      syncTimer();
      renderOverlay();
    }
  }

  function onVisibilityChange() {
    if (document.hidden && !overlayEl.hidden && engine && engine.getState().playing) {
      engine.togglePlay();
      stopTimer();
      renderOverlay();
    }
  }

  function openOverlay({ sampleReplay = false, trigger = null } = {}) {
    openerEl = trigger || document.activeElement;
    userRequestedSampleReplay = Boolean(sampleReplay);
    engine = null;
    overlayEl.hidden = false;
    overlayEl.setAttribute('aria-hidden', 'false');
    document.body.classList.add('p39-presenting');
    document.addEventListener('keydown', onKeydown);
    document.addEventListener('visibilitychange', onVisibilityChange);
    renderOverlay();
    document.getElementById('p39-presenter-heading')?.focus?.();
  }

  function closeOverlay() {
    stopTimer();
    engine = null;
    source = '';
    overlayEl.replaceChildren();
    overlayEl.hidden = true;
    overlayEl.setAttribute('aria-hidden', 'true');
    document.body.classList.remove('p39-presenting');
    document.removeEventListener('keydown', onKeydown);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    if (document.fullscreenElement) {
      void document.exitFullscreen?.().catch(() => {});
    }
    if (openerEl && typeof openerEl.focus === 'function' && openerEl.isConnected) {
      openerEl.focus();
    } else triggerBtn?.focus();
  }

  triggerBtn?.addEventListener('click', (ev) => {
    openOverlay({ sampleReplay: false, trigger: ev.currentTarget });
  });

  window.addEventListener('agentos:open-presenter', (ev) => {
    const sample = ev?.detail?.mode === 'sample_replay';
    openOverlay({ sampleReplay: sample, trigger: triggerBtn });
  });
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initPresenterOverlay, { once: true });
  } else {
    initPresenterOverlay();
  }
}
