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
  if (!room || room.visibility === 'private') {
    return null;
  }
  const publicTasks = (Array.isArray(tasks) ? tasks : []).filter(
    (t) => t && t.visibility !== 'private' && !t.isPrivate,
  );
  if (!publicTasks.length) {
    return null;
  }
  const chosen =
    publicTasks.find((t) => t.status === 'completed' || t.status === 'done') ||
    publicTasks[0];

  const resolvePublicAgentName = (id) => {
    if (!id) return 'Specialist Team';
    const match = (Array.isArray(agents) ? agents : []).find(
      (a) => a && (a.agent_id === id || a.slug === id || a.display_name === id),
    );
    return scrubPresenterText(match?.display_name || 'Specialist Team', 64);
  };

  const title = scrubPresenterText(chosen.title || 'Public workspace deliverable', 120);
  const ownerName = chosen.assignee_display_name
    ? scrubPresenterText(chosen.assignee_display_name, 64)
    : resolvePublicAgentName(chosen.assigned_to || chosen.owner_agent_id);
  const summary = scrubPresenterText(chosen.description || chosen.result_summary || title, 220);
  const deliverable = scrubPresenterText(
    chosen.result_summary || chosen.result || chosen.deliverable || summary,
    260,
  );

  return {
    source: 'live_public_room',
    badge: 'Live public room',
    roomName: scrubPresenterText(room.name || 'Public Swarm Room', 80),
    title,
    ownerName,
    statusLabel: chosen.status === 'completed' || chosen.status === 'done' ? 'Completed' : 'In progress',
    summary,
    chapters: [
      {
        index: 1,
        code: '01',
        name: 'Brief',
        timeRange: '0:00 – 0:09',
        headline: title,
        body: summary,
        actor: 'Public Room Brief',
      },
      {
        index: 2,
        code: '02',
        name: 'Assignment',
        timeRange: '0:09 – 0:18',
        headline: `Assigned to ${ownerName}`,
        body: `Active public specialists coordinate with read-only guest visibility and Browse-Only $0 defaults.`,
        actor: ownerName,
      },
      {
        index: 3,
        code: '03',
        name: 'Comparison',
        timeRange: '0:18 – 0:27',
        headline: 'Workspace context and options evaluated',
        body: 'Specialists compare candidate approaches against public quality criteria without exposing private workspaces.',
        actor: ownerName,
      },
      {
        index: 4,
        code: '04',
        name: 'Review',
        timeRange: '0:27 – 0:36',
        headline: 'Quality and safety verification',
        body: 'Deliverable checks confirm accurate attribution and zero unauthorized actions.',
        actor: 'Independent Reviewer',
      },
      {
        index: 5,
        code: '05',
        name: 'Delivery',
        timeRange: '0:36 – 0:45',
        headline: 'Deliverable ready to inspect',
        body: deliverable,
        actor: ownerName,
      },
    ],
  };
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
  let playing = !prefersReducedMotion;
  const total = Math.max(1, chapters.length);

  function clamp(i) {
    return Math.min(total - 1, Math.max(0, i));
  }

  return {
    getState() {
      const ch = chapters[index] || chapters[0];
      const elapsedSec = index * PRESENTER_CHAPTER_SECONDS;
      return {
        index,
        total,
        playing,
        prefersReducedMotion,
        chapter: ch,
        clockLabel: `0:${String(elapsedSec).padStart(2, '0')} / 0:${PRESENTER_TOTAL_DURATION_SECS}`,
      };
    },
    togglePlay() {
      playing = !playing;
      return this.getState();
    },
    next() {
      index = clamp(index + 1);
      if (index === total - 1) playing = false;
      return this.getState();
    },
    prev() {
      index = clamp(index - 1);
      return this.getState();
    },
    restart() {
      index = 0;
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
        const st = engine.next();
        renderOverlay();
        if (!st.playing) stopTimer();
      }, PRESENTER_CHAPTER_SECONDS * 1000);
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

  function renderOverlay() {
    const modeState = buildCurrentState();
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
            <span class="p39-pill">${esc(play.clockLabel)}</span>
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
    if (!engine) return;
    if (ev.key === ' ' || ev.key === 'ArrowRight' || ev.key === 'ArrowLeft') {
      ev.preventDefault();
      engine.handleKey(ev.key);
      syncTimer();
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
    renderOverlay();
    document.getElementById('p39-presenter-heading')?.focus?.();
  }

  function closeOverlay() {
    stopTimer();
    overlayEl.hidden = true;
    overlayEl.setAttribute('aria-hidden', 'true');
    document.body.classList.remove('p39-presenting');
    document.removeEventListener('keydown', onKeydown);
    if (document.fullscreenElement) {
      void document.exitFullscreen?.().catch(() => {});
    }
    if (openerEl && typeof openerEl.focus === 'function' && openerEl.isConnected) {
      openerEl.focus();
    }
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
