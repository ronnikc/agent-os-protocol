// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 39 Sprints 39.0.3 & 39.0.4 — Role-Aware Hosted Panel Shell, Deep-Link Router,
 * Hosted vs. Local Capability Labels, Human-Readable Activity Formatter, and Legacy Escape Guard.
 *
 * Activates strictly on hosted origins (`window.AGENT_OS_HOSTED === true`) when `?legacy=1`
 * is NOT set — leaving Local Desktop Panel and `/panel/?legacy=1` 100% untouched.
 * Zero inline scripts; 100% strict CSP (`script-src 'self'`) compliant.
 */

export const HOSTED_ROLE_TABS = Object.freeze({
  visitor: [
    { id: 'overview', label: 'Overview', panelTab: 'agents' },
    { id: 'agents', label: 'Agents', panelTab: 'agents' },
    { id: 'tasks', label: 'Tasks', panelTab: 'tasks' },
    { id: 'activity', label: 'Activity', panelTab: 'lobby' },
  ],
  guest: [
    { id: 'overview', label: 'Overview', panelTab: 'agents' },
    { id: 'agents', label: 'Agents', panelTab: 'agents' },
    { id: 'tasks', label: 'Tasks', panelTab: 'tasks' },
    { id: 'activity', label: 'Activity', panelTab: 'lobby' },
  ],
  invited: [
    { id: 'overview', label: 'Overview', panelTab: 'agents' },
    { id: 'agents', label: 'Agents', panelTab: 'agents' },
    { id: 'tasks', label: 'Tasks', panelTab: 'tasks' },
    { id: 'activity', label: 'Activity', panelTab: 'lobby' },
  ],
  member: [
    { id: 'overview', label: 'Overview', panelTab: 'agents' },
    { id: 'agents', label: 'Agents', panelTab: 'agents' },
    { id: 'tasks', label: 'Tasks', panelTab: 'tasks' },
    { id: 'activity', label: 'Activity', panelTab: 'lobby' },
    { id: 'messages', label: 'Messages', panelTab: 'messages' },
  ],
  owner: [
    { id: 'overview', label: 'Overview', panelTab: 'agents' },
    { id: 'agents', label: 'Agents', panelTab: 'agents' },
    { id: 'tasks', label: 'Tasks', panelTab: 'tasks' },
    { id: 'activity', label: 'Activity', panelTab: 'lobby' },
    { id: 'messages', label: 'Messages', panelTab: 'messages' },
    { id: 'approvals', label: 'Approvals', panelTab: 'requests' },
    { id: 'team', label: 'Team & access', panelTab: 'lobby' },
    { id: 'integrations', label: 'Integrations', panelTab: 'apps' },
  ],
  admin: [
    { id: 'overview', label: 'Overview', panelTab: 'agents' },
    { id: 'agents', label: 'Agents', panelTab: 'agents' },
    { id: 'tasks', label: 'Tasks', panelTab: 'tasks' },
    { id: 'activity', label: 'Activity', panelTab: 'lobby' },
    { id: 'messages', label: 'Messages', panelTab: 'messages' },
    { id: 'approvals', label: 'Approvals', panelTab: 'requests' },
    { id: 'team', label: 'Team & access', panelTab: 'lobby' },
    { id: 'integrations', label: 'Integrations', panelTab: 'apps' },
  ],
});

export const HOSTED_CAPABILITY_LABELS = Object.freeze({
  hostedModeBanner: 'Hosted workspace · Local files, terminal PTY, and desktop sidecar controls require the Desktop app.',
  guestBanner: 'Guest view · Read public work. No wallet needed.',
  guestSpendPill: 'Browse only · $0',
  legacyEscapePath: '/panel/?legacy=1',
});

export function isLegacyPanelMode(search = '') {
  try {
    const params = new URLSearchParams(String(search || ''));
    return params.get('legacy') === '1';
  } catch {
    return false;
  }
}

export function getRoleTabs(role) {
  const normalized = String(role || 'guest').toLowerCase();
  return HOSTED_ROLE_TABS[normalized] || HOSTED_ROLE_TABS.guest;
}

/**
 * Validates deep-link targets & return paths strictly against same-origin allowlists
 * (rejecting open-redirect, protocol-relative, and javascript: schemes).
 */
export function parseSafePanelRoute({ pathname = '/panel/', hash = '', search = '' } = {}) {
  const cleanPath = String(pathname || '/panel/').replace(/[\r\n]/g, '');
  const cleanHash = String(hash || '').replace(/^#/, '').trim().toLowerCase();
  const params = new URLSearchParams(String(search || ''));
  const rawReturn = params.get('returnTo') || '/';
  const safeReturnTo =
    rawReturn.startsWith('/') && !rawReturn.startsWith('//') && !/^\/[\\a-z]+:/i.test(rawReturn)
      ? rawReturn
      : '/';

  const nestedMatch = /^\/panel\/([a-z0-9_-]+)(?:\/([a-z0-9_.-]+))?\/?$/i.exec(cleanPath);
  if (nestedMatch) {
    const section = nestedMatch[1].toLowerCase();
    const entityId = nestedMatch[2] || null;
    return { section, entityId, returnTo: safeReturnTo, legacy: isLegacyPanelMode(search) };
  }
  const section = /^[a-z0-9_-]+$/i.test(cleanHash) ? cleanHash : 'overview';
  return { section, entityId: null, returnTo: safeReturnTo, legacy: isLegacyPanelMode(search) };
}

/**
 * Formats an event/activity item into plain English with raw JSON tucked behind
 * a labeled `<details><summary>Technical details</summary>` disclosure.
 */
export function formatPanelActivityHtml(ev) {
  const esc = (s) =>
    String(s ?? '')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;');
  const safe = { ...(ev || {}) };
  delete safe.token;
  delete safe.apiKey;
  delete safe.invite_token;
  delete safe.secret;
  const actor = safe.actor_display_name || safe.actor_id || 'Workspace';
  const type = String(safe.type || 'activity');
  const summary =
    safe.summary ||
    safe.detail?.title ||
    `${actor} recorded ${type.replace(/[._-]+/g, ' ')}`;
  return `
    <div class="p39-panel-activity-item">
      <p class="p39-panel-activity-text">${esc(summary)}</p>
      <details class="p39-tech-details">
        <summary>Technical details</summary>
        <pre>${esc(JSON.stringify(safe, null, 2))}</pre>
      </details>
    </div>
  `;
}

/**
 * Maps 401/403 and API errors into plain-language guidance without dead Retry loops.
 */
export function describeRoleAccessError(status, fallbackMessage = '') {
  if (status === 401 || status === 403) {
    return {
      code: status === 401 ? 'SIGN_IN_REQUIRED' : 'ROLE_FORBIDDEN',
      headline: 'Team access is required for this view.',
      detail: 'Sign in with an invited or owner wallet, or continue reading public work as a guest.',
      allowRetry: false,
      actions: ['Sign in', 'Continue as guest'],
    };
  }
  return {
    code: 'PANEL_REQUEST_FAILED',
    headline: fallbackMessage || 'Workspace update paused.',
    detail: 'No changes were applied. You can retry or return to the Public Lobby.',
    allowRetry: true,
    actions: ['Retry', 'Back to Lobby'],
  };
}

function escHtml(val) {
  return String(val ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export async function initHostedRolePanelShell() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null;
  if (!window.AGENT_OS_HOSTED) return null;
  const route = parseSafePanelRoute({
    pathname: window.location.pathname,
    hash: window.location.hash,
    search: window.location.search,
  });
  if (route.legacy) {
    document.body.classList.add('hosted-legacy-mode');
    return { mode: 'legacy', route };
  }

  document.body.classList.add('hosted-mode', 'p39-role-panel');

  let capabilities = {
    role: 'guest',
    authenticated: false,
    lobbyId: null,
    visibleTabs: ['overview', 'agents', 'tasks', 'activity'],
    permissions: {
      canReadPublic: true,
      canReadPrivate: false,
      canCreateTask: false,
      canSendMessage: false,
      canApprove: false,
      canManageTeam: false,
      canStopAll: false,
      canManageIntegrations: false,
      canAdminPlatform: false,
    },
  };

  async function refreshCapabilities() {
    try {
      const lobbySel = document.getElementById('header-lobby-select');
      const lobbyId = lobbySel?.value || '';
      const q = lobbyId ? `?lobbyId=${encodeURIComponent(lobbyId)}` : '';
      const headers = {};
      try {
        const storedTok = localStorage.getItem('agent_os_lobby_token');
        if (storedTok) headers.Authorization = `Bearer ${storedTok}`;
      } catch {
        // Ignore storage restrictions
      }
      const res = await fetch(`/api/v1/agent-lobby/session/capabilities${q}`, { headers });
      if (res.ok) {
        const data = await res.json();
        if (data && data.role) capabilities = data;
      }
    } catch {
      // Fail closed to read-only guest capabilities.
    }
    applyRoleShell();
  }

  function ensureShellBar() {
    let bar = document.getElementById('p39-hosted-role-shell');
    if (bar) return bar;
    bar = document.createElement('section');
    bar.id = 'p39-hosted-role-shell';
    bar.className = 'p39-hosted-shell';
    bar.setAttribute('aria-label', 'Hosted workspace navigation and role status');
    const tabBar = document.getElementById('main-tab-bar');
    if (tabBar && tabBar.parentNode) {
      tabBar.parentNode.insertBefore(bar, tabBar);
    } else {
      document.body.insertBefore(bar, document.body.firstChild);
    }
    return bar;
  }

  function applyRoleShell() {
    const role = capabilities.role || 'guest';
    const isGuestLike = role === 'visitor' || role === 'guest' || role === 'invited';
    const isMember = role === 'member';
    const isOwnerOrAdmin = role === 'owner' || role === 'admin';

    document.body.dataset.hostedRole = role;
    document.body.classList.toggle('p39-role-guest', isGuestLike);
    document.body.classList.toggle('p39-role-member', isMember);
    document.body.classList.toggle('p39-role-owner', isOwnerOrAdmin);

    // Hide unavailable operator / local controls for guests (UX affordance; server still enforces 401/403)
    const stopAllBtn = document.getElementById('stopAll');
    const startBtn = document.getElementById('startSelected');
    if (stopAllBtn) stopAllBtn.hidden = !capabilities.permissions?.canStopAll;
    if (startBtn) startBtn.hidden = isGuestLike;

    const tabs = getRoleTabs(role);
    const activeSection = tabs.some((t) => t.id === route.section) ? route.section : 'overview';
    const roleLabel =
      role === 'admin'
        ? 'Admin'
        : role === 'owner'
          ? 'Owner'
          : role === 'member'
            ? 'Member'
            : role === 'invited'
              ? 'Invited · Pending'
              : 'Guest · Read-only';

    const bar = ensureShellBar();
    bar.innerHTML = `
      <div class="p39-hosted-banner">
        <div class="p39-hosted-meta">
          <span class="p39-hosted-pill p39-hosted-status" id="p39-panel-connection-pill">Connected</span>
          <span class="p39-hosted-pill" id="p39-panel-role-pill">${escHtml(roleLabel)}</span>
          <span class="p39-hosted-pill">${escHtml(HOSTED_CAPABILITY_LABELS.guestSpendPill)}</span>
          <span class="p39-hosted-copy">${escHtml(isGuestLike ? HOSTED_CAPABILITY_LABELS.guestBanner : HOSTED_CAPABILITY_LABELS.hostedModeBanner)}</span>
        </div>
        <div class="p39-hosted-actions">
          ${capabilities.permissions?.canCreateTask ? '<button type="button" class="p39-btn-primary" id="btn-p39-new-task">New task</button>' : ''}
          <a href="${escHtml(route.returnTo)}" class="p39-btn-secondary">Back to Lobby</a>
        </div>
      </div>
      <nav class="p39-role-tablist" role="tablist" aria-label="Workspace sections">
        ${tabs
          .map(
            (t) => `
            <button type="button" role="tab" class="p39-role-tab" data-role-tab="${escHtml(t.id)}" data-panel-tab="${escHtml(t.panelTab)}" aria-selected="${t.id === activeSection ? 'true' : 'false'}" tabindex="${t.id === activeSection ? '0' : '-1'}">
              ${escHtml(t.label)}
            </button>`,
          )
          .join('')}
      </nav>
      <div id="p39-hosted-route-notice" class="p39-hosted-notice" role="status" aria-live="polite" hidden></div>
    `;

    // Wire keyboard arrow navigation & tab activation
    const tabButtons = [...bar.querySelectorAll('[role="tab"]')];
    tabButtons.forEach((btn, idx) => {
      btn.addEventListener('click', () => activateRoleTab(btn, tabButtons));
      btn.addEventListener('keydown', (ev) => {
        if (ev.key === 'ArrowRight') {
          ev.preventDefault();
          const next = tabButtons[(idx + 1) % tabButtons.length];
          next.focus();
          activateRoleTab(next, tabButtons);
        } else if (ev.key === 'ArrowLeft') {
          ev.preventDefault();
          const prev = tabButtons[(idx - 1 + tabButtons.length) % tabButtons.length];
          prev.focus();
          activateRoleTab(prev, tabButtons);
        }
      });
    });

    // Guard guest access to privileged deep-link sections cleanly (zero broken Retry loop)
    const noticeEl = document.getElementById('p39-hosted-route-notice');
    if (noticeEl) {
      if (isGuestLike && ['apps', 'requests', 'approvals', 'team', 'integrations', 'messages'].includes(route.section)) {
        const errInfo = describeRoleAccessError(403);
        noticeEl.hidden = false;
        noticeEl.innerHTML = `
          <strong>${escHtml(errInfo.headline)}</strong>
          <span>${escHtml(errInfo.detail)}</span>
          <a href="/panel/#overview" class="p39-btn-secondary">Continue as guest</a>
        `;
      } else if (route.entityId && route.section === 'tasks' && !/^[a-z0-9_-]{3,80}$/i.test(route.entityId)) {
        noticeEl.hidden = false;
        noticeEl.innerHTML = `
          <strong>Task could not be found.</strong>
          <span>The link does not match a valid task identifier.</span>
          <a href="/panel/#tasks" class="p39-btn-secondary">Back to Tasks</a>
          <a href="/" class="p39-btn-secondary">Back to Lobby</a>
        `;
      } else {
        noticeEl.hidden = true;
      }
    }
  }

  function activateRoleTab(btn, allButtons) {
    allButtons.forEach((b) => {
      const sel = b === btn;
      b.setAttribute('aria-selected', sel ? 'true' : 'false');
      b.tabIndex = sel ? 0 : -1;
    });
    const roleTab = btn.getAttribute('data-role-tab');
    const underlyingTab = btn.getAttribute('data-panel-tab');
    if (roleTab) {
      try {
        history.replaceState(null, '', `/panel/#${encodeURIComponent(roleTab)}`);
      } catch {
        // Ignore history restrictions
      }
    }
    if (underlyingTab) {
      const nativeBtn = document.querySelector(`#main-tab-bar button[data-tab="${underlyingTab}"]`);
      nativeBtn?.click?.();
    }
  }

  await refreshCapabilities();
  return { mode: 'hosted-role-shell', capabilities, route, refreshCapabilities };
}
