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
  return Object.hasOwn(HOSTED_ROLE_TABS, normalized) ? HOSTED_ROLE_TABS[normalized] : HOSTED_ROLE_TABS.guest;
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
  let safeReturnTo = '/';
  try {
    const trimmed = String(rawReturn).replace(/[\r\n]/g, '').trim();
    if (trimmed.startsWith('https://agent-os-protocol.com/')) {
      const dest = new URL(trimmed);
      if (dest.origin === 'https://agent-os-protocol.com') {
        safeReturnTo = dest.origin + dest.pathname + dest.search + dest.hash;
      }
    } else if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
      const dest = new URL(trimmed, 'https://panel.invalid/');
      if (dest.origin === 'https://panel.invalid' && dest.pathname === '/') {
        const room = dest.searchParams.get('lobby');
        if (room && /^[a-z0-9_-]+$/i.test(room)) safeReturnTo += '?lobby=' + room;
        if (dest.hash === '#marketplace') safeReturnTo += dest.hash;
      }
    }
  } catch { /* Unknown destinations return to the Lobby. */ }

  const nestedMatch = /^\/panel\/([a-z0-9_-]+)(?:\/([a-z0-9_.-]+))?\/?$/i.exec(cleanPath);
  if (nestedMatch) {
    const section = nestedMatch[1].toLowerCase();
    const entityId = nestedMatch[2] || null;
    return { section, entityId, returnTo: safeReturnTo, legacy: isLegacyPanelMode(search) };
  }
  const requested = cleanHash || params.get('tab')?.toLowerCase() || 'overview';
  const section = /^\/panel\/?$/.test(cleanPath) && /^[a-z0-9_-]+$/i.test(requested) ? requested : 'missing';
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
  const actor = safe.actor_display_name || safe.actor_name || safe.actor_id || 'Workspace';
  const type = String(safe.type || 'activity');
  const summary =
    safe.summary ||
    safe.detail?.title ||
    `${actor} recorded ${type.replace(/[._-]+/g, ' ')}`;
  return `
    <div class="p39-panel-activity-item">
      <p class="p39-panel-activity-text">${esc(summary)}</p>
      ${hostedTime(safe.at || safe.created_at || safe.timestamp)}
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


function hostedTime(value) {
  if (!value) return '';
  const when = new Date(value);
  if (!Number.isFinite(when.getTime())) return '';
  return `<time datetime="${when.toISOString()}">${esc(when.toLocaleString())}</time>`;
}

const api = '/api/v1/agent-lobby';
const esc = escHtml;
const idOf = task => task.task_id || task.id;
const label = value => String(value || '').replaceAll('_', ' ');
const badge = text => `<span class="p39-hosted-pill">${esc(text)}</span>`;
const button = (action, text, primary = false) =>
  `<button type="button" class="p39-btn-${primary ? 'primary' : 'secondary'}" data-action="${action}">${esc(text)}</button>`;

export function hostedTabs(caps) {
  const role = caps?.authenticated === true ? caps.role : 'guest';
  const tabs = [...getRoleTabs(role)];
  if (role === 'member' && caps.permissions?.canApprove) {
    tabs.push(HOSTED_ROLE_TABS.owner.find(t => t.id === 'approvals'));
  }
  const grants = { approvals: 'canApprove', team: 'canManageTeam', integrations: 'canManageIntegrations' };
  return tabs.filter(t => caps.visibleTabs?.includes(t.id) &&
    (!grants[t.id] || caps.permissions?.[grants[t.id]] === true));
}

export function hostedCollection(payload, key) {
  const rows = [payload?.[key], payload?.items, payload?.data, payload].find(Array.isArray);
  if (!rows) throw new Error('Missing collection');
  if (key !== 'tasks' || !Array.isArray(payload.coordination_tasks)) return rows;
  const ids = new Set(payload.coordination_tasks.map(idOf).filter(Boolean));
  return [...payload.coordination_tasks, ...rows.filter(t => !ids.has(idOf(t)))];
}

function pathFor(roomId, tab, returnTo, item) {
  const params = new URLSearchParams({ lobby: roomId, returnTo });
  if (item) return `/panel/${tab}/${encodeURIComponent(item)}?${params}`;
  params.set('tab', tab);
  return '/panel/?' + params;
}

async function request(path, session, signal, body) {
  const headers = {};
  if (session?.token) headers.Authorization = 'Bearer ' + session.token;
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch(api + path, {
    headers, signal, cache: 'no-store', redirect: 'error',
    method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
  });
  if (!response.ok) throw Object.assign(new Error('Workspace request failed'), { status: response.status });
  return response.json();
}

function dataFor(section, load) {
  switch (section) {
    case 'overview':
    case 'tasks':
      return Promise.all([load('roster', 'agents'), load('tasks')]).then(([agents, tasks]) => ({ agents, tasks }));
    case 'agents': return load('roster', 'agents').then(agents => ({ agents }));
    case 'activity': return load('events').then(rows => ({ rows: rows.slice().reverse() }));
    case 'messages': return load('messages').then(rows => ({ rows: rows.slice().reverse() }));
    case 'approvals': return load('requests/pending', 'requests').then(rows => ({ rows }));
    case 'team': return load('members').then(rows => ({ rows }));
    default: return {};
  }
}

const agentName = agent => agent.display_name || agent.name || agent.agent_role || 'Specialist';
const keyForDraft = model => [model.room.lobby_id, model.session?.identityRef, model.role, model.tab].join('/');
const field = (name, caption, values) =>
  `<label>${esc(caption)}<select required name="${name}"><option value="">Choose…</option>${values.map(([id, title]) =>
    `<option value="${esc(id)}">${esc(title)}</option>`).join('')}</select></label>`;

function taskRow(task, model, expanded = false) {
  const owner = model.agents.find(a => a.agent_id === task.assigned_to);
  const who = task.assignee_display_name || (owner && agentName(owner)) ||
    (task.assigned_to ? 'Assigned specialist' : 'Unassigned');
  const result = [task.result_summary, task.result, task.deliverable].find(v => typeof v === 'string' && v.trim());
  return `<article>
    <div class="p39-hosted-banner"><h3>${expanded || !idOf(task) ? esc(task.title) :
      model.link('tasks', task.title || 'Task details', idOf(task))}</h3>${badge(label(task.status))}</div>
    <p>${esc(who)} ${hostedTime(task.updated_at || task.created_at)}</p>
    ${expanded ? `<p>${esc(task.description)}</p><h3>Result</h3><p class="p39-output">${esc(result || 'No result available.')}</p>` : ''}
  </article>`;
}

function renderSection(m) {
  const { tab, route, link, permissions: grants, agents, tasks, rows, room } = m;
  const empty = text => `<p class="p39-empty">${text}</p>`;
  const back = link('tasks', 'Back to Tasks');
  const full = (tab, text) => m.session?.lobbyId === room.lobby_id
    ? `<a class="p39-btn-secondary" href="/panel/?legacy=1#${tab}">${esc(text)}</a>`
    : '<p>Open the workspace you signed in to for additional controls.</p>';
  if (!tab) {
    const restricted = HOSTED_ROLE_TABS.owner.some(t => t.id === route.section);
    return `<h2>${restricted ? 'Team access is required for this view.' : 'Page not found'}</h2>
      <p>${restricted ? 'Check your workspace or sign in with an invited account.' : 'This bookmark is unavailable.'}</p>
      ${restricted && !m.session?.token ? button('guest', 'Continue as guest') : ''}${back}`;
  }
  if (route.entityId) {
    const item = tab === 'tasks' ? tasks.find(t => idOf(t) === route.entityId)
      : tab === 'agents' && agents.find(a => a.agent_id === route.entityId);
    if (!item) return `<h2>${tab === 'tasks' ? 'Task' : 'Item'} not found</h2>
      <p>Check the selected workspace or return to the list.</p>${back}`;
    return tab === 'tasks' ? taskRow(item, m, true) + back :
      `<h2>${esc(agentName(item))}</h2><p>${esc(item.agent_role)} · ${esc(item.status)}</p>${link('agents', 'Back to Agents')}`;
  }
  const newTask = grants.canCreateTask ? button('new-task', 'New task', true) : '';
  const filter = `<label>Filter ${tab}<input name="filter" type="search" autocomplete="off"></label>`;
  const list = '<div data-list></div><p data-count role="status"></p>' + button('more', 'Load more');
  switch (tab) {
    case 'overview':
      return `<div class="p39-hosted-banner"><h2>Workspace overview</h2>${newTask}</div>
        ${m.pendingCount > 0 ? `<aside class="p39-hosted-notice">${link('approvals',
          m.pendingCount === 1 ? 'Review 1 pending request' : 'Review ' + m.pendingCount + ' pending requests')}</aside>` : ''}
        <div class="p39-metrics">${link('agents', agents.length + ' connected agents')}
        ${link('tasks', tasks.length + ' tasks') }${link('activity', 'Team activity')}</div>
        <h2>Recent work</h2>${tasks.slice(0, 3).map(t => taskRow(t, m)).join('') ||
          empty('No tasks in this workspace yet.')}`;
    case 'agents':
      return `<h2>Agent team</h2>${list}`;
    case 'tasks':
      return `<div class="p39-hosted-banner"><h2>Tasks</h2>${newTask}</div>${filter}${list}`;
    case 'activity':
      return '<h2>Team activity</h2>' + list;
    case 'messages':
      return `<div class="p39-hosted-banner"><h2>Messages</h2>
        ${grants.canSendMessage ? button('message', 'New message', true) : ''}</div>${filter}${list}`;
    case 'approvals':
      return `<h2>Approvals</h2><p>Review each request and its terms in the decision panel before signing.</p>
        ${full('requests', 'Open decision panel')}${list}`;
    case 'team':
      return `<h2>Team &amp; access</h2><div class="p39-hosted-actions">
        ${rows.some(canChange) ? button('access', 'Change access') : ''}
        ${full('lobby', 'Manage invitations')}</div>${list}`;
    case 'integrations':
      return `<h2>Integrations</h2><p>Manage GitHub and provider settings for ${esc(room.name)} on the hosted service.</p>
        ${full('apps', 'Open integration settings')}`;
  }
}

function canChange(member) {
  return member.id && !['owner', 'admin'].includes(member.role) && ['active', 'revoked'].includes(member.status);
}

function rowHtml(row, m) {
  switch (m.tab) {
    case 'agents':
      return `<article><h3>${m.link('agents', agentName(row), row.agent_id)}</h3>
        <p>${esc(row.agent_role || 'Specialist')} · ${esc(label(row.status || 'connected'))}</p></article>`;
    case 'tasks': return taskRow(row, m);
    case 'activity': return formatPanelActivityHtml(row);
    case 'messages':
      return `<article><h3>${esc(row.from_name || row.sender_name || row.from || 'Team')}</h3><p class="p39-output">${esc(row.content)}</p></article>`;
    case 'approvals':
      return `<article><h3>${esc(row.title || 'Request')}</h3><p>${esc(row.description)}</p>
        ${badge(label(row.status))}</article>`;
    case 'team':
      return `<article><h3>${esc(row.display_name || row.identity_ref)}</h3>
        <p>${esc(row.role)} · ${esc(row.status)}</p></article>`;
  }
}

function installList(root, model) {
  const list = root.querySelector('[data-list]');
  if (!list) return;
  const filter = root.querySelector('[name=filter]');
  const key = 'agentos.hosted.filter/' + keyForDraft(model);
  const more = root.querySelector('[data-action=more]');
  const data = model.rows || model.tasks || model.agents;
  let limit = 15;
  function show() {
    const term = filter?.value.toLowerCase().trim() || '';
    const rows = term ? data.filter(r => [r.title, r.description, r.content, r.status].some(
      s => typeof s === 'string' && s.toLowerCase().includes(term))) : data;
    list.innerHTML = rows.slice(0, limit).map(row => rowHtml(row, model)).join('');
    root.querySelector('[data-count]').textContent = rows.length
      ? `Showing ${Math.min(limit, rows.length)} of ${rows.length}` : term ? 'No matches.' : 'No entries yet.';
    more.hidden = rows.length <= limit;
  }
  if (filter) {
    try { filter.value = sessionStorage.getItem(key) || ''; } catch { /* tab storage is optional */ }
    filter.oninput = () => {
      try { sessionStorage.setItem(key, filter.value); } catch { /* keep filtering */ }
      limit = 15;
      show();
    };
  }
  more.onclick = () => { limit += 15; show(); };
  show();
}

function openComposer(root, model, kind, drafts, reload, readSession) {
  const { room, session, permissions, agents, rows } = model;
  const task = kind === 'new-task';
  const access = kind === 'access';
  if (!(task ? permissions.canCreateTask : access ? permissions.canManageTeam : permissions.canSendMessage)) return;
  const key = keyForDraft(model) + '/' + kind;
  const roster = task ? agents.filter(a => a.agent_id && a.participant_type !== 'human' && a.agent_role !== 'panel') : [];
  const members = access ? rows.filter(canChange) : [];
  const dialog = document.createElement('dialog');
  dialog.setAttribute('aria-labelledby', 'composer-title');
  dialog.innerHTML = `<form>
    <h2 id="composer-title">${task ? 'New task' : access ? 'Change access' : 'New message'}</h2>
    <p>${esc(room.name)} · ${room.visibility === 'public' ? 'Public' : 'Private'} workspace</p>
    ${task ? `<label>Task title<input name="title" required maxlength="160"></label>
      ${field('assigned_to', 'Assign to', roster.map(a => [a.agent_id, agentName(a)]))}
      ${roster.length ? '' : '<p>No assignable agents are connected. Close and refresh when one joins.</p>'}
      <label>Brief<textarea name="description" required rows="4"></textarea></label>
      <p>This sends work to the selected agent. Provider usage may incur costs under your workspace settings.</p>`
    : access ? field('member', 'Select a change', members.map(r => [r.id,
      (r.status === 'active' ? 'Revoke' : 'Restore') + ' access for ' + (r.display_name || r.identity_ref)])) +
      '<p>Revocation disconnects this member’s agents. Restoring grants access again. No payment is involved.</p>'
    : '<label>Message<textarea name="content" required rows="5"></textarea></label><p>Everyone with access to the workspace can read this message. No payment is involved.</p>'}
    <p role="alert"></p><div class="p39-hosted-actions">
    <button class="p39-btn-primary" type="submit" ${task && !roster.length ? 'disabled' : ''}>${task ? 'Assign task' : access ? 'Confirm change' : 'Send message'}</button>
    ${button('cancel', 'Cancel')}</div></form>`;
  root.append(dialog);
  const form = dialog.querySelector('form');
  const submit = form.querySelector('[type=submit]');
  const cancel = form.querySelector('[data-action=cancel]');
  const notice = form.querySelector('[role=alert]');
  const saved = drafts.get(key) || {};
  for (const control of form.elements) {
    if (control.name && saved[control.name]) control.value = saved[control.name];
  }
  form.oninput = () => {
    if (!access) drafts.set(key, Object.fromEntries(new FormData(form)));
  };
  cancel.onclick = () => { drafts.delete(key); dialog.close(); };
  dialog.onclose = () => dialog.remove();
  dialog.oncancel = e => { if (cancel.disabled) e.preventDefault(); };
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled || !form.reportValidity()) return;
    const input = Object.fromEntries(new FormData(form));
    if (Object.values(input).some(value => !value.trim())) {
      notice.textContent = 'Fill in each field before continuing.';
      return;
    }
    const member = access && members.find(r => r.id === input.member);
    if (access && !member || task && !roster.some(a => a.agent_id === input.assigned_to)) return;
    if (readSession()?.token !== session.token) return reload();
    const path = task ? 'tasks' : access ? 'members/' + encodeURIComponent(member.id) + '/status' : 'messages';
    const body = task ? { ...input, output_mode: 'text' } : access
      ? { status: member.status === 'active' ? 'revoked' : 'active' } : { ...input, message_type: 'chat' };
    const caption = submit.textContent;
    submit.disabled = cancel.disabled = true;
    submit.textContent = 'Saving…';
    notice.textContent = '';
    try {
      await request(model.base + path, session, AbortSignal.timeout(12000), body);
      drafts.delete(key);
      if (!dialog.isConnected) return;
      dialog.close();
      void reload(task ? 'Task assigned.' : access ? 'Access updated.' : 'Message sent.');
    } catch (error) {
      cancel.disabled = false;
      submit.textContent = caption;
      if ([401, 403].includes(error.status)) {
        notice.textContent = 'Access changed. Close this dialog and sign in again.';
      } else if (error.status === 400 || error.status === 409) {
        notice.textContent = 'Check your input and the current workspace before submitting.';
        submit.disabled = false;
      } else {
        notice.textContent = 'Outcome unknown. Refresh and check the workspace before submitting again.';
      }
    }
  };
  dialog.showModal();
}

export async function initHostedRolePanelShell(readSession) {
  if (!window.AGENT_OS_HOSTED || isLegacyPanelMode(location.search)) return;
  const root = document.createElement('div');
  root.className = 'p39-hosted-shell';
  document.body.replaceChildren(root);
  document.body.className = 'hosted-mode p39-role-panel';
  document.documentElement.classList.remove('hosted-starting');
  document.title = 'Hosted Panel | Agent OS Protocol';
  const drafts = new Map();
  let pending;
  let model;
  let revision = 0;
  function navigate(href) {
    history.pushState(null, '', href);
    void refresh();
  }
  function signIn() {
    const saved = readSession();
    if (saved?.guest || saved?.token) {
      try { localStorage.removeItem('agentos.hosted.session'); } catch { /* storage unavailable */ }
    }
    location.assign(HOSTED_CAPABILITY_LABELS.legacyEscapePath);
  }
  root.addEventListener('click', event => {
    const link = event.target.closest('a[data-panel-link]');
    if (link && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey && event.button === 0) {
      event.preventDefault();
      navigate(link.href);
      return;
    }
    const action = event.target.closest('button')?.dataset.action;
    if (action === 'refresh') void refresh();
    if (action === 'signin') signIn();
    if (action === 'guest') {
      try { localStorage.removeItem('agentos.hosted.session'); } catch { /* storage unavailable */ }
      navigate('/panel/');
    }
    if (model && ['new-task', 'access', 'message'].includes(action)) {
      openComposer(root, model, action, drafts, refresh, readSession);
    }
  });
  async function refresh(notice = '') {
    const seq = ++revision;
    pending?.abort();
    const controller = new AbortController();
    pending = controller;
    const timeout = setTimeout(() => controller.abort(), 7500);
    const route = parseSafePanelRoute(location);
    if (route.section === 'apps') route.section = 'integrations';
    if (route.section === 'requests') route.section = 'approvals';
    const session = readSession();
    const selected = new URLSearchParams(location.search).get('lobby');
    const back = `<a class="p39-btn-secondary" href="${esc(route.returnTo)}">Back to Lobby</a>`;
    model = null;
    root.innerHTML = `<p role="status">Loading workspace…</p>${back}`;
    try {
      const get = path => request(path, session, controller.signal);
      const rooms = hostedCollection(await get('/lobbies'), 'lobbies');
      if (seq !== revision) return;
      const room = rooms.find(l => l.lobby_id === (selected || session?.lobbyId)) ||
        (!selected && (rooms.find(l => l.visibility === 'public' && l.status === 'active') || rooms[0]));
      if (!room) {
        root.innerHTML = `<h1>${selected ? 'Workspace unavailable' : 'No workspaces available'}</h1>
          <div class="p39-hosted-actions">${back}${button('refresh', 'Refresh')}${button('signin', 'Sign in')}</div>`;
        return;
      }
      const id = encodeURIComponent(room.lobby_id);
      const base = '/lobbies/' + id + '/';
      const caps = await get('/session/capabilities?lobbyId=' + id);
      if (seq !== revision) return;
      if (caps.lobbyId !== room.lobby_id || !Array.isArray(caps.visibleTabs)) throw new Error('Unconfirmed workspace');
      const tabs = hostedTabs(caps);
      const role = caps.authenticated ? caps.role : 'guest';
      const reader = ['guest', 'visitor', 'invited'].includes(role);
      const permissions = reader ? {} : caps.permissions;
      const tab = tabs.find(t => t.id === route.section)?.id;
      const link = (section, text, item) => `<a data-panel-link href="${esc(pathFor(room.lobby_id, section, route.returnTo, item))}">${esc(text)}</a>`;
      const load = async (path, key = path) => hostedCollection(await get(base + path), key);
      // Pending counts come from the same room and grant as the decision queue.
      // An unavailable queue must never be reported as an empty queue.
      const [data, pendingRows] = await Promise.all([
        dataFor(tab, load),
        tab !== 'approvals' && tabs.some(t => t.id === 'approvals')
          ? load('requests/pending', 'requests').catch(() => null) : null,
      ]);
      const pendingCount = (tab === 'approvals' ? data.rows : pendingRows)?.length;
      if (seq !== revision) return;
      model = { ...data, room, route, role, session, permissions, link, tab, base, pendingCount };
      const title = role === 'invited' ? 'Invited · Read-only' : reader ? 'Guest · Read-only' : role[0].toUpperCase() + role.slice(1);
      document.body.classList.toggle('p39-role-guest', reader);
      root.innerHTML = `
        <a class="p39-skip" href="#workspace">Skip to content</a>
        <header class="p39-hosted-banner">
          <div><p class="p39-brand">Agent OS Protocol</p><h1>Hosted Panel</h1></div>
          <div class="p39-hosted-actions">${back}${button('refresh', 'Refresh')}
            ${button('signin', session?.token ? 'Sign out' : 'Sign in', !session?.token)}</div>
        </header>
        <div class="p39-hosted-banner">
          <label>Workspace<select name="room">${rooms.map(l =>
            `<option value="${esc(l.lobby_id)}" ${l === room ? 'selected' : ''}>${esc(l.name)} · ${l.visibility === 'public' ? 'Public' : 'Private'}</option>`
          ).join('')}</select></label>
          <div class="p39-hosted-actions" role="status"><span class="p39-hosted-pill p39-hosted-status">Connected</span>
            ${badge(title)}${reader ? badge(HOSTED_CAPABILITY_LABELS.guestSpendPill) : ''}</div>
        </div>
        ${reader && !session?.token ? `<p>${esc(HOSTED_CAPABILITY_LABELS.guestBanner)}</p>` : ''}
        ${session?.token && !caps.authenticated ? '<p role="status">Team access is unavailable here. Sign in again for member controls.</p>' : ''}
        <nav aria-label="Workspace sections" class="p39-role-tablist">
          ${tabs.map(t => `<a data-panel-link class="p39-role-tab" ${t.id === tab ? 'aria-current="page"' : ''}
            href="${esc(pathFor(room.lobby_id, t.id, route.returnTo))}"><span>${esc(t.label)}</span>${t.id === 'approvals' && pendingCount != null ?
              ` <span class="p39-hosted-pill" aria-label="${pendingCount} pending">${pendingCount}</span>` : ''}</a>`).join('')}
        </nav>
        <main id="workspace" tabindex="-1">${notice ? `<p role="status">${esc(notice)}</p>` : ''}${renderSection(model)}</main>
        <footer>${esc(HOSTED_CAPABILITY_LABELS.hostedModeBanner)}</footer>`;
      root.querySelector('.p39-skip').onclick = e => {
        e.preventDefault();
        root.querySelector('main').focus();
      };
      root.querySelector('[name=room]').onchange = e =>
        navigate(pathFor(e.target.value, 'overview', '/?lobby=' + encodeURIComponent(e.target.value)));
      const nav = root.querySelector('nav');
      nav.onkeydown = event => {
        if (event.altKey || event.ctrlKey || event.metaKey) return;
        const links = [...nav.querySelectorAll('a')];
        const i = links.indexOf(document.activeElement);
        if (i < 0) return;
        const next = { Home: 0, End: links.length - 1, ArrowLeft: (i + links.length - 1) % links.length,
          ArrowRight: (i + 1) % links.length }[event.key];
        if (typeof next === 'number') {
          event.preventDefault();
          links[next].focus();
        }
      };
      installList(root, model);
      if (seq > 1) root.querySelector('main').focus();
    } catch (error) {
      if (seq !== revision) return;
      model = null;
      const issue = describeRoleAccessError(error.status);
      root.innerHTML = `<h1>${esc(issue.headline)}</h1><p role="alert">${issue.allowRetry ?
        'The workspace could not be loaded. Check your connection.' : esc(issue.detail)}</p>
        <div class="p39-hosted-actions">${back}${issue.allowRetry ? button('refresh', 'Retry', true) :
          button('signin', 'Sign in', true) + button('guest', 'Continue as guest')}</div>`;
    } finally {
      clearTimeout(timeout);
    }
  }
  window.addEventListener('storage', event => {
    if (!event.key || event.key === 'agentos.hosted.session') { drafts.clear(); void refresh(); }
  });
  window.addEventListener('popstate', () => void refresh());
  window.addEventListener('online', () => void refresh());
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && model && !root.querySelector('dialog[open]')) void refresh();
  });
  window.addEventListener('offline', () => {
    revision++;
    pending?.abort();
    model = null;
    root.innerHTML = `<h1>Offline</h1><p role="alert">Updates paused. Reconnect to refresh this workspace.</p>
      <div class="p39-hosted-actions">${button('refresh', 'Retry')}<a href="/">Back to Lobby</a></div>`;
  });
  await refresh();
}
