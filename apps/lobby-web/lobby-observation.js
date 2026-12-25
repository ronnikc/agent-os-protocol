// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 39 Sprints 39.0.1 & 39.0.2 — Public Lobby Observation-First Controller
 * Renders the 2x2 observation grid (Featured task, Agent team, Recent tasks, Team activity),
 * AccessibleModal dialogs (Lobby directory, View result, Follow the task), and the
 * 7-state recovery banner powered by `lobby-state.js`.
 */

import {
  DEFAULT_STALL_TIMEOUT_MS,
  deriveConnectionBanner,
  formatHumanActivityEvent,
  sanitizePublicRoomPayload,
  selectFeaturedTask,
  isPublicItem,
} from './lobby-state.js';

function esc(val) {
  return String(val ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function showTime(value) {
  if (!value) return '';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  return `<time class="p39-dir-sub" datetime="${date.toISOString()}">${esc(date.toLocaleString())}</time>`;
}

function createAccessibleModalController(modalEl, closeBtnEl, titleEl) {
  let opener = null;

  function trapKeydown(ev) {
    if (!modalEl || modalEl.hidden) return;
    if (ev.key === 'Escape') {
      ev.preventDefault();
      close();
      return;
    }
    if (ev.key !== 'Tab') return;
    const focusables = [...modalEl.querySelectorAll('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')];
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (ev.shiftKey && (document.activeElement === first || document.activeElement === titleEl)) {
      ev.preventDefault();
      last.focus();
    } else if (!ev.shiftKey && document.activeElement === last) {
      ev.preventDefault();
      first.focus();
    }
  }

  function open(triggerEl) {
    if (!modalEl) return;
    opener = triggerEl || document.activeElement;
    modalEl.hidden = false;
    modalEl.setAttribute('aria-hidden', 'false');
    document.addEventListener('keydown', trapKeydown);
    (titleEl || closeBtnEl || modalEl).focus?.();
  }

  function close() {
    if (!modalEl || modalEl.hidden) return;
    modalEl.hidden = true;
    modalEl.setAttribute('aria-hidden', 'true');
    document.removeEventListener('keydown', trapKeydown);
    if (opener && typeof opener.focus === 'function' && opener.isConnected) {
      opener.focus();
    }
  }

  closeBtnEl?.addEventListener('click', close);
  modalEl?.addEventListener('click', (ev) => {
    if (ev.target === modalEl) close();
  });

  return { open, close };
}

function initObservationShell() {
  const dirModal = document.getElementById('lobby-directory-modal');
  const dirClose = document.getElementById('btn-close-lobby-directory');
  const dirTitle = document.getElementById('lobby-directory-title');
  const directoryDialog = createAccessibleModalController(dirModal, dirClose, dirTitle);

  const taskModal = document.getElementById('task-detail-modal');
  const taskClose = document.getElementById('btn-close-task-detail');
  const taskTitle = document.getElementById('task-detail-title');
  const taskDialog = createAccessibleModalController(taskModal, taskClose, taskTitle);

  let lastFeaturedTask = null;
  let previousRoom;
  let panelPath = '/panel/';
  let previousActivity;
  let previousBanner;
  let stallMarked = false;
  const stallTimer = setTimeout(() => {
    const st = window.state;
    const confirmed = st?.reliability?.lastConfirmedAt;
    if (!confirmed) {
      stallMarked = true;
      renderAll();
    }
  }, DEFAULT_STALL_TIMEOUT_MS);

  document.getElementById('btn-open-lobby-directory')?.addEventListener('click', (ev) => {
    renderLobbyDirectory(directoryDialog);
    directoryDialog.open(ev.currentTarget);
  });

  document.getElementById('btn-obs-view-result')?.addEventListener('click', (ev) => {
    if (!lastFeaturedTask) return;
    const bodyEl = document.getElementById('task-detail-body');
    if (taskTitle) taskTitle.textContent = lastFeaturedTask.title;
    if (bodyEl) {
      bodyEl.innerHTML = `
        <div class="p39-modal-meta">
          <span class="p39-pill p39-pill-ok">${esc(lastFeaturedTask.statusLabel)}</span>
          <span>Owner: <strong>${esc(lastFeaturedTask.ownerName)}</strong></span>
        </div>
        <p class="p39-modal-summary">${esc(lastFeaturedTask.resultText)}</p>
      `;
    }
    taskDialog.open(ev.currentTarget);
  });

  document.getElementById('btn-obs-follow-task')?.addEventListener('click', (ev) => {
    if (!lastFeaturedTask) return;
    const bodyEl = document.getElementById('task-detail-body');
    if (taskTitle) taskTitle.textContent = `Follow the task: ${lastFeaturedTask.title}`;
    if (bodyEl) {
      bodyEl.innerHTML = `
        <ol class="p39-step-list">
          ${lastFeaturedTask.steps
            .map(
              (s) => `
              <li>
                <span class="p39-step-num">0${esc(s.index)}</span>
                <div>
                  <strong>${esc(s.name)}</strong>
                  <p>${esc(s.detail)}</p>
                </div>
              </li>`,
            )
            .join('')}
        </ol>
      `;
    }
    taskDialog.open(ev.currentTarget);
  });

  document.getElementById('btn-obs-all-agents')?.addEventListener('click', () => {
    window.location.assign(panelPath + '#agents');
  });

  document.getElementById('btn-obs-all-activity')?.addEventListener('click', () => {
    window.location.assign(panelPath + '#activity');
  });

  document.getElementById('btn-obs-open-board')?.addEventListener('click', () => {
    window.location.href = panelPath + '#tasks';
  });

  function renderLobbyDirectory(dialogCtrl) {
    const listEl = document.getElementById('lobby-directory-list');
    if (!listEl) return;
    const lobbies = Array.isArray(window.state?.lobbies) ? window.state.lobbies : [];
    const activeId = window.state?.activeLobbyId || null;
    if (!lobbies.length) {
      listEl.innerHTML = '<p class="p39-muted">No rooms loaded yet. Try reconnecting or refreshing the lobby list.</p>';
      return;
    }
    listEl.innerHTML = lobbies
      .map((raw) => {
        const l = sanitizePublicRoomPayload(raw);
        const isCurrent = l.lobby_id === activeId;
        const visLabel = l.visibility === 'private' ? 'Invite-only workspace' : 'Public room';
        return `
          <button type="button" class="p39-dir-item${isCurrent ? ' is-active' : ''}" data-select-lobby="${esc(l.lobby_id)}">
            <div>
              <strong>${esc(l.name || l.lobby_id)}</strong>
              <span class="p39-dir-sub">${esc(visLabel)}</span>
            </div>
            <span class="p39-pill">${isCurrent ? 'Current' : 'Open'}</span>
          </button>
        `;
      })
      .join('');
    listEl.querySelectorAll('[data-select-lobby]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const targetId = btn.getAttribute('data-select-lobby');
        dialogCtrl.close();
        btn.disabled = true;
        try {
          if (typeof window.selectLobby === 'function' && targetId) {
            await window.selectLobby(targetId);
          }
        } finally {
          btn.disabled = false;
        }
      });
    });
  }

  function renderAll() {
    const st = window.state;
    if (!st) return;
    const rel = st.reliability || {
      status: 'loading',
      lastConfirmedAt: null,
      errorMessage: null,
      roomStatus: 'loading',
      reconnecting: false,
    };
    if (rel.lastConfirmedAt) {
      stallMarked = false;
      clearTimeout(stallTimer);
    }

    const activeLobby = (st.lobbies || []).find((l) => l.lobby_id === st.activeLobbyId);
    const publicRoom = activeLobby?.visibility === 'public';
    const tasks = publicRoom ? st.tasks.filter(isPublicItem) : st.tasks;
    if (previousRoom !== st.activeLobbyId || rel.status === 'access_expired') {
      taskDialog.close();
      directoryDialog.close();
      document.getElementById('task-detail-body')?.replaceChildren();
      previousRoom = st.activeLobbyId;
    }
    const query = new URLSearchParams();
    if (activeLobby) {
      query.set('lobby', activeLobby.lobby_id);
      query.set('returnTo', '/?lobby=' + encodeURIComponent(activeLobby.lobby_id));
    }
    panelPath = '/panel/?' + query;
    document.querySelectorAll('[data-room-panel]').forEach(link => { link.href = panelPath; });
    document.querySelector('#btn-open-lobby-directory .p39-eyebrow').textContent =
      activeLobby && !publicRoom ? 'Private workspace' : 'Public room';
    document.getElementById('lobby-role-badge').textContent =
      st.session?.token && (st.session.lobbyId === st.activeLobbyId || st.session.isPlatformAdmin)
        && rel.status === 'connected' ? 'Signed in · Observing' : 'Guest · Read-only';
    const activeRoomNameEl = document.getElementById('obs-active-room-name');
    if (activeRoomNameEl) {
      activeRoomNameEl.textContent = activeLobby?.name || (rel.status === 'loading' ? 'Loading workspace…' : 'Choose a room');
    }

    const banner = deriveConnectionBanner({
      stalled: stallMarked,
      serviceConnection: {
        status: rel.status || 'loading',
        lastConfirmedAt: rel.lastConfirmedAt,
        errorMessage: rel.errorMessage,
      },
      roomSlices: {
        roster: {
          status: rel.roomStatus || 'loading',
          data: rel.roomStatus === 'ready' || rel.roomStatus === 'stale' ? st.agents : null,
        },
      },
    });

    // Connection pill
    const pill = document.getElementById('lobby-connection-pill');
    if (pill) {
      pill.textContent = banner.badge;
      pill.dataset.tone = banner.tone;
    }

    // Recovery banner
    const bannerEl = document.getElementById('lobby-recovery-banner');
    const bannerKey = JSON.stringify([banner, rel.reconnecting]);
    if (bannerEl && previousBanner !== bannerKey) {
      previousBanner = bannerKey;
      if (banner.state === 'healthy') {
        bannerEl.hidden = true;
      } else {
        bannerEl.hidden = false;
        bannerEl.dataset.tone = banner.tone;
        bannerEl.innerHTML = `
          <div class="p39-banner-copy">
            <strong>${esc(banner.headline)}</strong>
            ${banner.detail ? `<span>${esc(banner.detail)}</span>` : ''}
          </div>
          <div class="p39-banner-actions">
            ${banner.actions
              .map(
                (a) =>
                  `<button type="button" class="${a.primary ? 'p39-btn-primary' : 'p39-btn-secondary'}" data-recovery-action="${esc(a.id)}" ${rel.reconnecting ? 'disabled' : ''}>${esc(rel.reconnecting && (a.id === 'retry' || a.id === 'reconnect') ? 'Reconnecting…' : a.label)}</button>`,
              )
              .join('')}
          </div>
        `;
        bannerEl.querySelectorAll('[data-recovery-action]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const action = btn.getAttribute('data-recovery-action');
            if (action === 'retry' || action === 'reconnect') {
              btn.disabled = true;
              btn.textContent = 'Reconnecting…';
              try {
                if (typeof window.reconnectLobbyWorkspace === 'function') {
                  await window.reconnectLobbyWorkspace();
                }
              } finally {
                btn.disabled = false;
              }
            } else if (action === 'continue_guest') {
              await window.continueAsLobbyGuest();
            } else if (action === 'sign_in') {
              try { localStorage.removeItem('agentos.hosted.session'); } catch { /* optional storage */ }
              window.location.assign('/panel/');
            } else if (action === 'switch_room') {
              renderLobbyDirectory(directoryDialog);
              directoryDialog.open(btn);
            } else if (action === 'back_lobby') {
              window.location.href = '/';
            } else if (action === 'reload') {
              window.location.reload();
            }
          });
        });
      }
    }

    // 1. Featured task card
    const featuredBody = document.getElementById('obs-featured-task-body');
    const viewResultBtn = document.getElementById('btn-obs-view-result');
    const followTaskBtn = document.getElementById('btn-obs-follow-task');
    const isRoomLoading = rel.roomStatus === 'loading' || rel.status === 'loading';
    if (!isRoomLoading && !rel.lastConfirmedAt) {
      lastFeaturedTask = previousActivity = null;
      for (const id of ['obs-featured-task-body', 'obs-agent-team-body', 'obs-recent-tasks-body', 'obs-team-activity-body']) {
        document.getElementById(id).textContent = 'Waiting for confirmed room data.';
      }
      document.getElementById('obs-agent-team-count').textContent = '—';
      viewResultBtn.disabled = followTaskBtn.disabled = true;
      return;
    }
    if (featuredBody) {
      if (isRoomLoading) {
        featuredBody.innerHTML = '<div class="p39-skeleton" aria-busy="true">Loading featured deliverable…</div>';
        if (viewResultBtn) viewResultBtn.disabled = true;
        if (followTaskBtn) followTaskBtn.disabled = true;
      } else {
        lastFeaturedTask = selectFeaturedTask(tasks, st.agents);
        if (!lastFeaturedTask) {
          featuredBody.innerHTML =
            '<p class="p39-muted">No completed task in this room yet. Switch rooms or open the Hosted Panel to assign and track tasks.</p>';
          if (viewResultBtn) viewResultBtn.disabled = true;
          if (followTaskBtn) followTaskBtn.disabled = true;
        } else {
          featuredBody.innerHTML = `
            <div class="p39-featured-head">
              <h3>${esc(lastFeaturedTask.title)}</h3>
              <span class="p39-pill p39-pill-ok">${esc(lastFeaturedTask.statusLabel)}</span>
            </div>
            <p class="p39-muted">${esc(lastFeaturedTask.summary)}</p>
            <div class="p39-featured-meta">${lastFeaturedTask.resultText ? 'Delivered by' : 'Assignment'} <strong>${esc(lastFeaturedTask.ownerName)}</strong></div>
          `;
          if (viewResultBtn) viewResultBtn.disabled = !lastFeaturedTask.resultText;
          if (followTaskBtn) followTaskBtn.disabled = false;
        }
      }
    }

    // 2. Compact Agent team card (never 0-for-unknown while loading)
    const teamBody = document.getElementById('obs-agent-team-body');
    const teamCount = document.getElementById('obs-agent-team-count');
    if (teamBody) {
      if (isRoomLoading && !rel.lastConfirmedAt) {
        teamBody.innerHTML = '<div class="p39-skeleton" aria-busy="true">Loading active team…</div>';
        if (teamCount) teamCount.textContent = 'Loading…';
      } else if (!st.agents || st.agents.length === 0) {
        teamBody.innerHTML = '<p class="p39-muted">No activity yet. This room has no connected agents.</p>';
        if (teamCount) teamCount.textContent = banner.hideCounts ? '' : 'Confirmed empty';
      } else {
        if (teamCount) teamCount.textContent = `${st.agents.length} active`;
        teamBody.innerHTML = st.agents
          .slice(0, 6)
          .map((raw) => {
            const a = sanitizePublicRoomPayload(raw);
            return `
              <div class="p39-team-row">
                <div>
                  <strong>${esc(a.display_name || 'Specialist')}</strong>
                  <span class="p39-dir-sub">${esc(a.agent_role || 'Specialist')}</span>
                </div>
                <span class="p39-pill">${esc(a.status || 'active')}</span>
              </div>
            `;
          })
          .join('');
      }
    }

    // 3. Recent tasks card
    const tasksBody = document.getElementById('obs-recent-tasks-body');
    if (tasksBody) {
      if (isRoomLoading) {
        tasksBody.innerHTML = '<div class="p39-skeleton" aria-busy="true">Loading recent tasks…</div>';
      } else if (!tasks.length) {
        tasksBody.innerHTML = '<p class="p39-muted">No tasks recorded in this room yet.</p>';
      } else {
        const visibleTasks = tasks.slice(0, 6).map((raw) => sanitizePublicRoomPayload(raw));
        tasksBody.innerHTML = visibleTasks
          .map((t, idx) => {
            const owner = t.assignee_display_name || st.agents.find((a) => a.agent_id === t.assigned_to)?.display_name || 'Team';
            return `
              <button type="button" class="p39-task-row p39-task-row-btn" data-obs-task-idx="${idx}">
                <div>
                  <strong>${esc(t.title || t.task_id || 'Task')}</strong>
                  <span class="p39-dir-sub">${esc(owner)}</span>
                  ${showTime(t.updated_at || t.created_at)}
                </div>
                <span class="p39-pill">${esc(t.status || 'open')}</span>
              </button>
            `;
          })
          .join('');
        tasksBody.querySelectorAll('[data-obs-task-idx]').forEach((btn) => {
          btn.addEventListener('click', (ev) => {
            const t = visibleTasks[Number(btn.getAttribute('data-obs-task-idx'))];
            if (!t) return;
            const bodyEl = document.getElementById('task-detail-body');
            const owner = t.assignee_display_name || st.agents.find((a) => a.agent_id === t.assigned_to)?.display_name || 'Team';
            const taskId = t.task_id || t.id;
            const detailHref = taskId
              ? `/panel/plan/${encodeURIComponent(taskId)}?${query.toString()}`
              : `${panelPath}#tasks`;
            const resultText = [t.result_summary, t.result, t.deliverable].find((v) => typeof v === 'string' && v.trim());
            if (taskTitle) taskTitle.textContent = t.title || taskId || 'Task details';
            if (bodyEl) {
              bodyEl.innerHTML = `
                <div class="p39-modal-meta">
                  <span class="p39-pill p39-pill-ok">${esc(t.status || 'open')}</span>
                  <span>Owner: <strong>${esc(owner)}</strong></span>
                </div>
                ${t.description ? `<p class="p39-modal-summary">${esc(t.description)}</p>` : ''}
                <p class="p39-modal-summary"><strong>Result:</strong> ${esc(resultText || 'No result recorded yet.')}</p>
                <div class="p39-card-actions" style="margin-top:12px;">
                  <a class="p39-btn-primary" href="${esc(detailHref)}">Open in Hosted Panel →</a>
                </div>
              `;
            }
            taskDialog.open(ev.currentTarget);
          });
        });
      }
    }

    // 4. Team activity card (plain English + Technical details disclosure)
    const activityBody = document.getElementById('obs-team-activity-body');
    const activityKey = JSON.stringify([isRoomLoading, st.activeLobbyId, st.events.slice(-6)]);
    if (activityBody && previousActivity !== activityKey) {
      previousActivity = activityKey;
      if (isRoomLoading && !(st.events && st.events.length)) {
        activityBody.innerHTML = '<div class="p39-skeleton" aria-busy="true">Loading team activity…</div>';
      } else if (!st.events || st.events.length === 0) {
        activityBody.innerHTML = '<p class="p39-muted">No activity yet in this room.</p>';
      } else {
        activityBody.innerHTML = st.events
          .slice(-6)
          .reverse()
          .map((raw) => {
            const item = formatHumanActivityEvent(raw);
            return `
              <div class="p39-activity-row">
                <p class="p39-activity-summary">${esc(item.summary)}</p>
                ${showTime(item.at)}
                <details class="p39-tech-details">
                  <summary>Technical details</summary>
                  <pre>${esc(item.technicalJson)}</pre>
                </details>
              </div>
            `;
          })
          .join('');
      }
    }
  }

  window.addEventListener('agentos:lobby-state', renderAll);
  window.addEventListener('offline', () => {
    if (window.state?.reliability) {
      window.state.reliability.status = 'offline';
      window.state.reliability.errorMessage = 'Browser network connection dropped.';
      window.dispatchEvent(new CustomEvent('agentos:lobby-state'));
    }
  });
  window.addEventListener('online', () => {
    if (typeof window.reconnectLobbyWorkspace === 'function') {
      void window.reconnectLobbyWorkspace();
    }
  });
  renderAll();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initObservationShell, { once: true });
} else {
  initObservationShell();
}
