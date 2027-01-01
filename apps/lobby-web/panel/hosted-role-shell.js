// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Modern Role-Aware Hosted Panel Shell (Full Interactive Cloud Agent OS Workspace).
 *
 * - Strictly zero classic `agent-os-panel/` UI or `?legacy=1` escape links (`DEL-07` / `DEL-08`).
 * - Legacy `?legacy=1` bookmarks render the modern Hosted Panel with an honest, dismissible
 *   migration notice without replaying writes.
 * - Full desktop workspace layout (`DESIGN.md`) with 4/5/8 server-enforced role destinations,
 *   direct Concordium Wallet & Passkey sign-in, silent cross-room session exchange,
 *   cloud agent start/stop/drafts/DIDs, encrypted Provider Keys, GitHub repo/files/CI,
 *   Knowledge Base, Gantt/Scheduled tasks, Messages + file upload, Approvals, and Team & Wallets.
 */

import {
  clearHostedSession,
  exchangeHostedSession,
  openHostedSignInDialog,
  saveHostedSession,
} from './hosted-auth.js';
import {
  exportThreadBoundedJson,
  openArchiveThreadConfirmDialog,
  openEditThreadTeamBossDialog,
  openHostedInlineMarkupDialog,
  openNewThreadDialog,
  renderThreadsWorkspace,
} from './hosted-threads-view.js';
import {
  exportProjectBoundedJson,
  openCreateProjectDatasetDialog,
  openDispatchProjectUnitDialog,
  handleHostedDraftAction,
  readHostedDraft,
  openHostedMachines,
  openHostedLearning,
  openNewProjectChildThreadDialog,
  openNewProjectDialog,
  openPublishProjectContextDialog,
  renderProjectsWorkspace,
} from './hosted-projects-view.js';
import {
  createHostedProcessFlowState,
  formatHostedProcessFlowError,
  openHostedProcessFlowPreflightDialog,
  openFlowArtifact,
  renderHostedProcessFlow,
  subscribeHostedProcessFlowStream,
  validateHostedProcessFlowSnapshot,
} from './hosted-process-flow.js';
import {
  openNewMemoryDialog,
  openNewPhaseDialog,
  previewBranchSync,
  openNewSkillDialog,
  renderFilesAndCodeWorkspace,
  renderIdentityDidSection,
  renderMemoryAndKbWorkspace,
  renderPlanAndSprintsWorkspace,
  renderSkillsStudioSection,
} from './hosted-plan-view.js';
import {
  installAgentsTable,
  openCreateLobbyDialog,
  openDraftDialog,
  openKbDialog,
  openProviderKeyDialog,
  openSetIdentityDialog,
  openStartAgentDialog,
  renderAgentsControlCenter,
  renderIntegrationsWorkspace,
  renderKnowledgeBaseSection,
  renderRepoBrowserInto,
  renderRepoChecksInto,
  renderRepoFileInto,
  renderTasksExtensions,
  renderTeamWalletsSection,
} from './hosted-views.js';

export const HOSTED_ROLE_TABS = Object.freeze({
  visitor: [
    { id: 'overview', label: 'Overview', group: 'Workspace', panelTab: 'agents' },
    { id: 'agents', label: 'Agents', group: 'Workspace', panelTab: 'agents' },
    { id: 'plan', label: 'Tasks & Sprints', group: 'Delivery', panelTab: 'tasks' },
    { id: 'activity', label: 'Activity', group: 'Governance', panelTab: 'lobby' },
  ],
  guest: [
    { id: 'overview', label: 'Overview', group: 'Workspace', panelTab: 'agents' },
    { id: 'agents', label: 'Agents', group: 'Workspace', panelTab: 'agents' },
    { id: 'plan', label: 'Tasks & Sprints', group: 'Delivery', panelTab: 'tasks' },
    { id: 'activity', label: 'Activity', group: 'Governance', panelTab: 'lobby' },
  ],
  invited: [
    { id: 'overview', label: 'Overview', group: 'Workspace', panelTab: 'agents' },
    { id: 'agents', label: 'Agents', group: 'Workspace', panelTab: 'agents' },
    { id: 'plan', label: 'Tasks & Sprints', group: 'Delivery', panelTab: 'tasks' },
    { id: 'activity', label: 'Activity', group: 'Governance', panelTab: 'lobby' },
  ],
  member: [
    { id: 'overview', label: 'Overview', group: 'Workspace', panelTab: 'agents' },
    { id: 'threads', label: 'Threads', group: 'Workspace', panelTab: 'messages' },
    { id: 'agents', label: 'Agents', group: 'Workspace', panelTab: 'agents' },
    { id: 'plan', label: 'Tasks & Sprints', group: 'Delivery', panelTab: 'tasks' },
    { id: 'files', label: 'Files & Code', group: 'Delivery', panelTab: 'files' },
    { id: 'activity', label: 'Activity', group: 'Governance', panelTab: 'lobby' },
  ],
  owner: [
    { id: 'overview', label: 'Overview', group: 'Workspace', panelTab: 'agents' },
    { id: 'threads', label: 'Threads', group: 'Workspace', panelTab: 'messages' },
    { id: 'agents', label: 'Agents', group: 'Workspace', panelTab: 'agents' },
    { id: 'plan', label: 'Tasks & Sprints', group: 'Delivery', panelTab: 'tasks' },
    { id: 'files', label: 'Files & Code', group: 'Delivery', panelTab: 'files' },
    { id: 'memory', label: 'Memory & KB', group: 'Delivery', panelTab: 'memory' },
    { id: 'approvals', label: 'Approvals', group: 'Governance', panelTab: 'requests' },
    { id: 'activity', label: 'Activity', group: 'Governance', panelTab: 'lobby' },
    { id: 'team', label: 'Team & access', group: 'Admin', panelTab: 'lobby' },
    { id: 'integrations', label: 'Integrations', group: 'Admin', panelTab: 'apps' },
  ],
  admin: [
    { id: 'overview', label: 'Overview', group: 'Workspace', panelTab: 'agents' },
    { id: 'threads', label: 'Threads', group: 'Workspace', panelTab: 'messages' },
    { id: 'agents', label: 'Agents', group: 'Workspace', panelTab: 'agents' },
    { id: 'plan', label: 'Tasks & Sprints', group: 'Delivery', panelTab: 'tasks' },
    { id: 'files', label: 'Files & Code', group: 'Delivery', panelTab: 'files' },
    { id: 'memory', label: 'Memory & KB', group: 'Delivery', panelTab: 'memory' },
    { id: 'approvals', label: 'Approvals', group: 'Governance', panelTab: 'requests' },
    { id: 'activity', label: 'Activity', group: 'Governance', panelTab: 'lobby' },
    { id: 'team', label: 'Team & access', group: 'Admin', panelTab: 'lobby' },
    { id: 'integrations', label: 'Integrations', group: 'Admin', panelTab: 'apps' },
  ],
});

/** Safe modern bookmark normalization (zero classic agent-os-panel fallback). */
export function normalizePanelSection(section) {
  const s = String(section || 'overview').toLowerCase();
  if (s === 'messages' || s === 'projects' || s === 'flow') return 'threads';
  if (s === 'tasks') return 'plan';
  if (s === 'requests') return 'approvals';
  if (s === 'apps') return 'integrations';
  return s;
}

export const HOSTED_CAPABILITY_LABELS = Object.freeze({
  hostedModeBanner: 'Hosted workspace · Local files, terminal PTY, and desktop sidecar controls require the Desktop app.',
  guestBanner: 'Guest view · Read public work. No wallet needed.',
  guestSpendPill: 'Browse only · $0',
  legacyRetired: true,
  legacyEscapePath: null,
  legacyMigrationNotice:
    'The classic Panel view has been retired. You are viewing the modern role-aware Hosted Panel — no settings or data were changed.',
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
 * (plus https://agent-os-protocol.com), rejecting protocol-relative & javascript: schemes.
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

  const legacyRequested = isLegacyPanelMode(search);
  const nestedMatch = /^\/panel\/([a-z0-9_-]+)(?:\/([a-z0-9_.-]+))?\/?$/i.exec(cleanPath);
  if (nestedMatch) {
    const section = nestedMatch[1].toLowerCase();
    const entityId = nestedMatch[2] || null;
    return { section, entityId, returnTo: safeReturnTo, legacy: legacyRequested, legacyRetiredNotice: legacyRequested };
  }
  const requested = cleanHash || params.get('tab')?.toLowerCase() || 'overview';
  const section = /^\/panel\/?$/.test(cleanPath) && /^[a-z0-9_-]+$/i.test(requested) ? requested : 'missing';
  return { section, entityId: null, returnTo: safeReturnTo, legacy: legacyRequested, legacyRetiredNotice: legacyRequested };
}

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

export function describeRoleAccessError(status, fallbackMessage = '') {
  if (status === 401 || status === 403) {
    return {
      code: status === 401 ? 'SIGN_IN_REQUIRED' : 'ROLE_FORBIDDEN',
      headline: 'Team access is required for this view.',
      detail: 'Sign in with an invited or owner session, or continue reading public work as a guest.',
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
const idOf = (task) => task.task_id || task.id;
const label = (value) => String(value || '').replaceAll('_', ' ');
const badge = (text, extra = '') => `<span class="p39-hosted-pill${extra ? ' ' + extra : ''}">${esc(text)}</span>`;
const button = (action, text, primary = false, extraAttr = '') =>
  `<button type="button" class="p39-btn-${primary ? 'primary' : 'secondary'}" data-action="${action}"${extraAttr ? ' ' + extraAttr : ''}>${esc(text)}</button>`;

export function hostedTabs(caps) {
  const role = caps?.authenticated === true ? caps.role : 'guest';
  const visible = Array.isArray(caps?.visibleTabs) ? caps.visibleTabs : [];
  // Backward compatibility when callers supply legacy Phase 39 visibleTabs IDs ('tasks'/'messages')
  const legacyMode = (visible.includes('tasks') || visible.includes('messages')) && !visible.includes('plan') && !visible.includes('threads');
  if (legacyMode) {
    const legacyDefs = [
      { id: 'overview', label: 'Overview', group: 'Workspace', panelTab: 'agents' },
      { id: 'agents', label: 'Agents', group: 'Workspace', panelTab: 'agents' },
      { id: 'tasks', label: 'Tasks', group: 'Delivery', panelTab: 'tasks' },
      { id: 'activity', label: 'Activity', group: 'Governance', panelTab: 'lobby' },
      ...(role === 'member' || role === 'owner' || role === 'admin'
        ? [{ id: 'messages', label: 'Messages', group: 'Workspace', panelTab: 'messages' }]
        : []),
      ...(role === 'owner' || role === 'admin' || (role === 'member' && caps?.permissions?.canApprove)
        ? [{ id: 'approvals', label: 'Approvals', group: 'Governance', panelTab: 'requests' }]
        : []),
      ...(role === 'owner' || role === 'admin'
        ? [
            { id: 'team', label: 'Team & access', group: 'Admin', panelTab: 'lobby' },
            { id: 'integrations', label: 'Integrations', group: 'Admin', panelTab: 'apps' },
          ]
        : []),
    ];
    const grants = { approvals: 'canApprove', team: 'canManageTeam', integrations: 'canManageIntegrations' };
    return legacyDefs.filter(
      (t) => visible.includes(t.id) && (!grants[t.id] || caps.permissions?.[grants[t.id]] === true),
    );
  }
  const tabs = [...getRoleTabs(role)];
  if (role === 'member' && caps.permissions?.canApprove && !tabs.some((t) => t.id === 'approvals')) {
    const idx = tabs.findIndex((t) => t.id === 'activity');
    const approvalsTab = HOSTED_ROLE_TABS.owner.find((t) => t.id === 'approvals');
    if (approvalsTab) tabs.splice(idx >= 0 ? idx : tabs.length, 0, approvalsTab);
  }
  const grants = {
    approvals: 'canApprove',
    team: 'canManageTeam',
    integrations: 'canManageIntegrations',
    memory: 'canManageMemory',
  };
  return tabs.filter(
    (t) => visible.includes(t.id) && (!grants[t.id] || caps.permissions?.[grants[t.id]] === true),
  );
}

export function hostedCollection(payload, key) {
  const rows = [payload?.[key], payload?.items, payload?.data, payload].find(Array.isArray);
  if (!rows) throw new Error('Missing collection');
  if (key !== 'tasks' || !Array.isArray(payload.coordination_tasks)) return rows;
  const ids = new Set(payload.coordination_tasks.map(idOf).filter(Boolean));
  return [...payload.coordination_tasks, ...rows.filter((t) => !ids.has(idOf(t)))];
}

function pathFor(roomId, tab, returnTo, item) {
  const params = new URLSearchParams({ lobby: roomId, returnTo });
  if (item) return `/panel/${tab}/${encodeURIComponent(item)}?${params}`;
  params.set('tab', tab);
  return '/panel/?' + params;
}

async function request(path, session, signal, body, methodOverride) {
  const headers = {};
  if (session?.token) headers.Authorization = 'Bearer ' + session.token;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const method = methodOverride || (body !== undefined ? 'POST' : 'GET');
  const response = await fetch(api + path, {
    headers,
    signal,
    cache: 'no-store',
    redirect: 'error',
    method,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) {
    const errPayload = await response.json().catch(() => null);
    throw Object.assign(new Error(errPayload?.error || 'Workspace request failed'), {
      status: response.status,
      code: errPayload?.code,
      serverError: errPayload?.error || '',
    });
  }
  return response.json();
}

async function softGet(get, path, fallback = null) {
  try {
    return await get(path);
  } catch (err) {
    if ([401, 403].includes(err?.status)) return fallback;
    return fallback;
  }
}

export function threadListQuery(threadCtx, cursor) {
  const params = new URLSearchParams({ limit: '50' });
  if (threadCtx.statusFilter && threadCtx.statusFilter !== 'all') params.set('status', threadCtx.statusFilter);
  if (threadCtx.search) params.set('q', threadCtx.search);
  if (cursor) params.set('cursor', cursor);
  return params.toString();
}

export async function loadThreadWorkspace(get, load, base, threadCtx, canReadAuth = true) {
  const [threadsRes, presetsRes, agents, catalogRes] = await Promise.all([
    softGet(get, base + 'threads?' + threadListQuery(threadCtx), { threads: [], next_cursor: null }),
    softGet(get, base + 'presets', { presets: [] }),
    load('roster', 'agents'),
    softGet(get, base + 'agent-definitions?summary=1', { agents: [] }),
  ]);
  const threads = Array.isArray(threadsRes?.threads) ? threadsRes.threads : [];
  // Resolve a selected later-page thread independently of the first page.
  const selected = threadCtx.activeThreadId;
  if (selected && threadsRes?.next_cursor && !threads.some(t => t.thread_id === selected)) {
    const detail = await softGet(get, base + 'threads/' + encodeURIComponent(selected));
    const t = detail?.thread;
    const term = (threadCtx.search || '').trim().toLowerCase();
    if (t?.thread_id === selected &&
        (!threadCtx.statusFilter || threadCtx.statusFilter === 'all' || t.status === threadCtx.statusFilter) &&
        (!term || [t.thread_id, t.title, t.description, t.goal].some(v => v?.toLowerCase().includes(term)))) {
      threads.push(t);
    }
  }
  const activeThreadId =
    (threadCtx.activeThreadId && threads.some((t) => t.thread_id === threadCtx.activeThreadId))
      ? threadCtx.activeThreadId
      : (threads[0]?.thread_id || 'general');
  const [msgRes, wcRes, bbRes, reactRes, attRes, savedRes, mentionsRes, notifRes] = await Promise.all([
    threads.length
      ? softGet(get, base + 'threads/' + encodeURIComponent(activeThreadId) + '/messages?limit=100', { messages: [], next_before_seq: null })
      : { messages: [], next_before_seq: null },
    threadCtx.subView === 'watercooler'
      ? softGet(get, base + 'watercooler?room_id=' + encodeURIComponent(activeThreadId) + '&limit=50', { data: [] })
      : { data: [] },
    threadCtx.subView === 'blackboard'
      ? softGet(get, base + 'blackboard?threadId=' + encodeURIComponent(activeThreadId), { blackboard: null, deadEndEvaluation: { active: [], historical: [] } })
      : { blackboard: null, deadEndEvaluation: { active: [], historical: [] } },
    canReadAuth && threads.length
      ? softGet(get, base + 'threads/' + encodeURIComponent(activeThreadId) + '/reactions', { by_message: {} })
      : { by_message: {} },
    canReadAuth && threads.length
      ? softGet(get, base + 'threads/' + encodeURIComponent(activeThreadId) + '/attachments', { attachments: [] })
      : { attachments: [] },
    canReadAuth ? softGet(get, base + 'collaboration/saved-threads', { saved_threads: [] }) : { saved_threads: [] },
    canReadAuth ? softGet(get, base + 'collaboration/mentions', { mentions: [] }) : { mentions: [] },
    canReadAuth ? softGet(get, base + 'collaboration/notifications', { preferences: [] }) : { preferences: [] },
  ]);
  return {
    threads,
    threadsNextCursor: threadsRes?.next_cursor ?? null,
    activeThreadId,
    threadMessages: Array.isArray(msgRes?.messages) ? msgRes.messages : [],
    threadNextBeforeSeq: msgRes?.next_before_seq ?? null,
    threadStatusFilter: threadCtx.statusFilter || 'all',
    threadSearch: threadCtx.search || '',
    threadSubView: threadCtx.subView || 'messages',
    watercoolerItems: Array.isArray(wcRes?.data) ? wcRes.data : Array.isArray(wcRes?.items) ? wcRes.items : [],
    threadBlackboard: bbRes?.blackboard || null,
    threadDeadEndEvaluation: bbRes?.deadEndEvaluation || { active: [], historical: [] },
    threadReactionsByMessage: reactRes?.by_message || {},
    threadAttachments: Array.isArray(attRes?.attachments) ? attRes.attachments : [],
    savedThreads: Array.isArray(savedRes?.saved_threads) ? savedRes.saved_threads : [],
    collabMentions: Array.isArray(mentionsRes?.mentions) ? mentionsRes.mentions : [],
    threadNotificationPrefs: Array.isArray(notifRes?.preferences) ? notifRes.preferences : [],
    presets: Array.isArray(presetsRes?.presets) ? presetsRes.presets : [],
    agents,
    catalog: Array.isArray(catalogRes?.agents) ? catalogRes.agents : [],
  };
}

async function dataFor(section, load, get, base, permissions, role, threadCtx = {}) {
  const canManage = Boolean(permissions?.canStopAll || permissions?.canManageIntegrations);
  const canReadAuth = !['guest', 'visitor', 'invited'].includes(role);
  switch (section) {
    case 'overview': {
      const [agents, tasks, catalogRes, hostedRes, pkRes, ghRes, threadsRes, projectsRes, decisionRes, mobileQuotaRes] = await Promise.all([
        load('roster', 'agents'),
        load('tasks'),
        softGet(get, base + 'agent-definitions?summary=1', { agents: [] }),
        canManage ? softGet(get, base + 'hosted-agents', { hosted_agents: [] }) : { hosted_agents: [] },
        canManage ? softGet(get, base + 'provider-keys', { provider_keys: [] }) : { provider_keys: [] },
        canManage ? softGet(get, base + 'integrations/github', {}) : {},
        softGet(get, base + 'threads?limit=20', { threads: [] }),
        canReadAuth ? softGet(get, base + 'projects?limit=20', { projects: [] }) : { projects: [] },
        softGet(get, base + 'decision-summary', null),
        softGet(get, base + 'mobile-quota-summary', null),
      ]);
      return {
        agents,
        tasks,
        threads: Array.isArray(threadsRes?.threads) ? threadsRes.threads : [],
        projects: Array.isArray(projectsRes?.projects) ? projectsRes.projects : [],
        catalog: Array.isArray(catalogRes?.agents) ? catalogRes.agents : [],
        hostedAgents: Array.isArray(hostedRes?.hosted_agents) ? hostedRes.hosted_agents : [],
        providerKeys: Array.isArray(pkRes?.provider_keys) ? pkRes.provider_keys : [],
        github: ghRes || {},
        decisionSummary: decisionRes?.summary || mobileQuotaRes?.summary || null,
        mobileQuotaParity: mobileQuotaRes || null,
      };
    }
    case 'threads':
    case 'messages': {
      const threadsMode = threadCtx.threadsMode || 'threads';
      if (threadsMode === 'flow') {
        const pfUiState = threadCtx.processFlowUiState || createHostedProcessFlowState();
        try {
          const snap = await get(base + 'process-flow');
          if (!validateHostedProcessFlowSnapshot(snap)) {
            throw new Error('Incompatible process flow snapshot received from Hosted server.');
          }
          pfUiState.error = null;
          pfUiState.accessLost = false;
          pfUiState.transportOffline = false;
          if (snap.observedAt) pfUiState.lastObservedAt = snap.observedAt;
          return {
            threadsMode: 'flow',
            processFlowSnapshot: snap,
            processFlowUiState: pfUiState,
          };
        } catch (err) {
          const formatted = formatHostedProcessFlowError(err);
          pfUiState.error = formatted.message;
          pfUiState.accessLost = formatted.accessLost;
          if (formatted.accessLost) {
            pfUiState.selectedNodeId = null;
            pfUiState.filter = 'all';
            pfUiState.expandedClusters = {};
          }
          return {
            threadsMode: 'flow',
            processFlowSnapshot: null,
            processFlowUiState: pfUiState,
          };
        }
      }
      if (threadsMode === 'projects') {
        const q = threadCtx.projectSearch ? `&q=${encodeURIComponent(threadCtx.projectSearch)}` : '';
        const [projRes, agents] = await Promise.all([
          get(base + 'projects?limit=50' + q),
          load('roster', 'agents'),
        ]);
        const projects = Array.isArray(projRes?.projects) ? projRes.projects : [];
        const activeProjectId =
          threadCtx.activeProjectId && projects.some((p) => p.project_id === threadCtx.activeProjectId)
            ? threadCtx.activeProjectId
            : (projects[0]?.project_id || null);
        const activeProject = projects.find((p) => p.project_id === activeProjectId) || null;
        const [boardRes, rootMsgRes, ctxRes, forgeRes] = await Promise.all([
          activeProjectId && !activeProject?.redacted
            ? get(base + 'projects/' + encodeURIComponent(activeProjectId) + '/board')
            : null,
          activeProject?.root_thread_id && !activeProject?.redacted
            ? get(base + 'threads/' + encodeURIComponent(activeProject.root_thread_id) + '/messages?limit=100')
            : { messages: [] },
          activeProjectId && !activeProject?.redacted
            ? get(base + 'projects/' + encodeURIComponent(activeProjectId) + '/context?catalog=1&limit=25&offset=0')
            : { items: [], snapshot: null },
          activeProjectId && !activeProject?.redacted
            ? get(base + 'projects/' + encodeURIComponent(activeProjectId) + '/forge/grants').catch((err) => {
                if (err?.status === 403) return null;
                throw err;
              })
            : { grants: [], manifests: [], default_capture_enabled: false },
        ]);
        return {
          threadsMode: 'projects',
          projects,
          activeProjectId,
          activeProjectBoard: boardRes || null,
          projectRootMessages: Array.isArray(rootMsgRes?.messages) ? rootMsgRes.messages : [],
          projectContextItems: Array.isArray(ctxRes?.items) ? ctxRes.items : [],
          projectContextSnapshot: ctxRes ? {
            next_offset: ctxRes.next_offset, total_accessible: ctxRes.total_accessible,
            residency_disclosure: ctxRes.residency_disclosure, catalog_revision: ctxRes.catalog_revision,
          } : null,
          projectForge: forgeRes || { grants: [], manifests: [], default_capture_enabled: false },
          projectSubView: threadCtx.projectSubView || 'root',
          projectSearch: threadCtx.projectSearch || '',
          agents,
        };
      }
      const ws = await loadThreadWorkspace(get, load, base, threadCtx, canReadAuth);
      return { ...ws, threadsMode: 'threads' };
    }
    case 'agents': {
      const [agents, catalogRes, hostedRes, pkRes, draftsRes, ghRes, skillsRes, ownershipRes] = await Promise.all([
        load('roster', 'agents'),
        softGet(get, base + 'agent-definitions?summary=1', { agents: [] }),
        canManage ? softGet(get, base + 'hosted-agents', { hosted_agents: [] }) : { hosted_agents: [] },
        canManage ? softGet(get, base + 'provider-keys', { provider_keys: [] }) : { provider_keys: [] },
        canManage ? softGet(get, base + 'roster-drafts', { drafts: [] }) : { drafts: [] },
        canManage ? softGet(get, base + 'integrations/github', {}) : {},
        canManage ? softGet(get, base + 'skills', { skills: [], bundled: [] }) : { skills: [], bundled: [] },
        canReadAuth ? softGet(get, base + 'agents/ownership', { agents: [] }) : { agents: [] },
      ]);
      return {
        agents,
        ownerships: Array.isArray(ownershipRes?.agents) ? ownershipRes.agents : [],
        catalog: Array.isArray(catalogRes?.agents) ? catalogRes.agents : [],
        hostedAgents: Array.isArray(hostedRes?.hosted_agents) ? hostedRes.hosted_agents : [],
        providerKeys: Array.isArray(pkRes?.provider_keys) ? pkRes.provider_keys : [],
        drafts: Array.isArray(draftsRes?.drafts) ? draftsRes.drafts : [],
        github: ghRes || {},
        skills: skillsRes || { skills: [], bundled: [] },
        agentsSubTab: threadCtx.agentsSubTab || 'roster',
      };
    }
    case 'plan':
    case 'tasks': {
      const [agents, tasks, gantt, workflowsRes, scheduled, threadsRes, runsRes, controlsRes, ghRes] = await Promise.all([
        load('roster', 'agents'),
        load('tasks'),
        softGet(get, base + 'gantt/phases', { phases: [], revision: 0 }),
        softGet(get, base + 'workflows', { tracks: [], workflows: [] }),
        canManage ? softGet(get, base + 'scheduled', null) : null,
        softGet(get, base + 'threads?limit=50', { threads: [] }),
        canManage ? softGet(get, base + 'hosted-runs?limit=25', { runs: [] }) : { runs: [] },
        canManage ? softGet(get, base + 'hosted-controls', null) : null,
        canManage ? softGet(get, base + 'integrations/github', {}) : {},
      ]);
      return {
        agents,
        tasks,
        gantt,
        workflows: workflowsRes || { tracks: [], workflows: [] },
        scheduled,
        threads: Array.isArray(threadsRes?.threads) ? threadsRes.threads : [],
        hostedRuns: runsRes || { runs: [] },
        hostedControls: controlsRes || null,
        github: ghRes || {},
        planSubTab: threadCtx.planSubTab || 'kanban',
        planFilter: threadCtx.planFilter || '',
        tasksLayout: threadCtx.tasksLayout || 'board',
        tasksStatusFilter: threadCtx.tasksStatusFilter || 'all',
      };
    }
    case 'files': {
      const ghRes = canReadAuth ? await softGet(get, base + 'integrations/github', {}) : {};
      return { github: ghRes || {} };
    }
    case 'memory': {
      const memParams = new URLSearchParams({ limit: '50' });
      if (threadCtx.memorySearch) memParams.set('q', threadCtx.memorySearch);
      const [memRes, kbRes, jobsRes, ghRes] = await Promise.all([
        canManage ? softGet(get, base + 'memory?' + memParams.toString(), { memories: [] }) : { memories: [] },
        canManage ? softGet(get, base + 'kb', { kb: null }) : { kb: null },
        canManage ? softGet(get, base + 'kb/jobs', { jobs: [] }) : { jobs: [] },
        canManage ? softGet(get, base + 'integrations/github', {}) : {},
      ]);
      return {
        memories: Array.isArray(memRes?.memories) ? memRes.memories : [],
        repoLessonsPreview: memRes?.repo_lessons_preview || null,
        kb: kbRes?.kb || null,
        kbJobs: Array.isArray(jobsRes?.jobs) ? jobsRes.jobs : [],
        github: ghRes || {},
        memorySubTab: threadCtx.memorySubTab || 'living',
        memorySearch: threadCtx.memorySearch || '',
        kbQuery: threadCtx.kbQuery || '',
        kbQueryResults: threadCtx.kbQueryResults ?? null,
      };
    }
    case 'activity': {
      const activitySubTab = threadCtx.activitySubTab || 'events';
      const [rows, secCatalog, secRuns, sreOverview, shootoutData, migrateStatus] = await Promise.all([
        load('events?limit=100', 'events').then((r) => r.slice().reverse()),
        activitySubTab === 'security-lab' ? softGet(get, base + 'security-lab/catalog', null) : null,
        activitySubTab === 'security-lab' && canReadAuth ? softGet(get, base + 'security-lab/runs', { runs: [] }) : { runs: [] },
        activitySubTab === 'agent-sre' && canReadAuth ? softGet(get, base + 'sre/overview', null) : null,
        activitySubTab === 'shootout-arena' && canReadAuth ? softGet(get, base + 'shootout/runs', null) : null,
        activitySubTab === 'harness-migrate' && canReadAuth ? softGet(get, base + 'migrate/status', null) : null,
      ]);
      return {
        rows,
        activitySubTab,
        securityLabCatalog: secCatalog,
        securityLabRuns: Array.isArray(secRuns?.runs) ? secRuns.runs : [],
        sreOverview,
        shootoutData,
        migrateStatus,
      };
    }
    case 'approvals': {
      const [rows, policyRes, budgetRes, decisionsRes] = await Promise.all([
        load('requests/pending', 'requests'),
        softGet(get, base + 'org/quorum-policy', null),
        softGet(get, base + 'org/budget', null),
        canReadAuth ? softGet(get, base + 'collaboration/decisions', { decisions: [] }) : { decisions: [] },
      ]);
      return {
        rows,
        orgPolicy: policyRes?.policy || null,
        orgBudget: budgetRes?.budget || null,
        clarificationDecisions: Array.isArray(decisionsRes?.decisions) ? decisionsRes.decisions : [],
      };
    }
    case 'team': {
      const [rows, lwRes, locksRes] = await Promise.all([
        load('members'),
        canManage ? softGet(get, base + 'linked-wallets', { wallets: [] }) : { wallets: [] },
        canManage ? softGet(get, base + 'agent-wallet-locks', { sessions: [] }) : { sessions: [] },
      ]);
      return {
        rows,
        linkedWallets: Array.isArray(lwRes?.wallets) ? lwRes.wallets : [],
        walletLocks: Array.isArray(locksRes?.sessions) ? locksRes.sessions : [],
      };
    }
    case 'integrations': {
      const [ghRes, pkRes, controlsRes, snapRes] = await Promise.all([
        softGet(get, base + 'integrations/github', {}),
        canManage ? softGet(get, base + 'provider-keys', { provider_keys: [] }) : { provider_keys: [] },
        canManage ? softGet(get, base + 'hosted-controls', null) : null,
        canManage ? softGet(get, base + 'snapshots/status', null) : null,
      ]);
      return {
        github: ghRes || {},
        providerKeys: Array.isArray(pkRes?.provider_keys) ? pkRes.provider_keys : [],
        hostedControls: controlsRes || null,
        snapshotStatus: snapRes || null,
      };
    }
    default:
      return {};
  }
}

const agentName = (agent) => agent.display_name || agent.name || agent.agent_role || 'Specialist';
const keyForDraft = (model) => [model.room.lobby_id, model.session?.identityRef, model.role, model.tab].join('/');
const field = (name, caption, values) =>
  `<label>${esc(caption)}<select required name="${name}"><option value="">Choose…</option>${values
    .map(([id, title]) => `<option value="${esc(id)}">${esc(title)}</option>`)
    .join('')}</select></label>`;

function taskRow(task, model, expanded = false) {
  const owner = (model.agents || []).find((a) => a.agent_id === task.assigned_to);
  const who =
    task.assignee_display_name ||
    (owner && agentName(owner)) ||
    (task.assigned_to ? 'Assigned specialist' : 'Unassigned');
  const result = [task.result_summary, task.result, task.deliverable].find((v) => typeof v === 'string' && v.trim());
  const tone = task.status === 'completed' ? 'p39-pill-ok' : task.status === 'failed' ? 'p39-pill-danger' : 'p39-pill-info';
  return `<article class="${expanded ? 'p39-card' : ''}">
    <div class="p39-hosted-banner"><h3>${
      expanded || !idOf(task) ? esc(task.title) : model.link('plan', task.title || 'Task details', idOf(task))
    }</h3><div class="p39-hosted-actions">${task.thread_id ? badge(`Thread: ${task.thread_id}`, 'p39-hosted-status') : ''}${badge(label(task.status), tone)}</div></div>
    <p>${esc(who)} ${hostedTime(task.updated_at || task.created_at)}</p>
    ${expanded ? `<p>${esc(task.description || 'No description provided.')}</p><h3>Deliverable / Result</h3><pre class="p39-output p39-code-view">${esc(result || 'No result recorded yet.')}</pre>` : ''}
  </article>`;
}

function canChange(member) {
  return member.id && !['owner', 'admin'].includes(member.role) && ['active', 'revoked'].includes(member.status);
}

function mobileQuotaText(summary, guest) {
  const sq = summary?.spend_and_quota;
  const metric = (v, money = false) => {
    if (v?.value == null) return 'unavailable';
    const age = Number.isFinite(v.age_ms) ? Math.round(v.age_ms / 1000) + 's ago' : 'age unknown';
    return (money ? '$' + Number(v.value).toFixed(2) : v.value) + ' (' + v.freshness + ' · ' + v.source + ' · ' + age + ')';
  };
  const rows = (sq?.provider_quotas ?? []).map(p => (p.label || p.provider_id) + ' · ' + metric(p.limit_status)
    + ' · remaining ' + metric(p.remaining) + ' · reset ' + metric(p.reset_at));
  return ['Confirmed ' + metric(sq?.confirmed_spend_usd, true), 'Reserved ' + metric(sq?.reserved_spend_usd, true),
    ...(rows.length ? rows : [guest ? 'Guest view · provider details unavailable' : 'Provider quota and reset unavailable'])].join(' | ');
}

function renderSection(m) {
  const { tab, route, link, permissions: grants, agents = [], tasks = [], rows = [], room } = m;
  const empty = (text) => `<p class="p39-empty">${text}</p>`;
  const back = link('plan', '← Back to Tasks & Sprints');
  if (!tab) {
    const normalized = normalizePanelSection(route.section);
    const restricted = HOSTED_ROLE_TABS.owner.some((t) => t.id === normalized);
    return `<h2>${restricted ? 'Team access is required for this view.' : 'Page not found'}</h2>
      <p>${restricted ? 'Check your workspace or sign in with an invited account.' : 'This bookmark is unavailable.'}</p>
      ${restricted && !m.session?.token ? button('signin', 'Sign in', true) + button('guest', 'Continue as guest') : ''}${back}`;
  }
  if (route.entityId) {
    const item =
      (tab === 'plan' || tab === 'tasks')
        ? tasks.find((t) => idOf(t) === route.entityId)
        : tab === 'agents' && agents.find((a) => a.agent_id === route.entityId);
    if (!item) {
      return `<h2>${(tab === 'plan' || tab === 'tasks') ? 'Task' : 'Item'} not found</h2>
      <p>Check the selected workspace or return to the list.</p>${back}`;
    }
    return (tab === 'plan' || tab === 'tasks')
      ? taskRow(item, m, true) + back
      : `<article><h2>${esc(agentName(item))}</h2><p>${esc(item.agent_role || 'Specialist')} · ${esc(label(item.status || 'online'))}</p><p class="p39-mono">Runtime: ${esc(item.runtime || '—')} · Model: ${esc(item.model || '—')}</p>${item.identity_ref ? `<p class="p39-mono">Identity: ${esc(item.identity_ref)}</p>` : ''}</article>${link('agents', 'Back to Agents')}`;
  }
  const newTask = grants.canCreateTask ? button('new-task', 'New task', true) : '';
  const filter = `<label>Filter ${tab}<input name="filter" type="search" autocomplete="off" placeholder="Search ${tab}…"></label>`;
  const list = '<div data-list></div><p data-count role="status"></p>' + button('more', 'Load more');
  const canManage = Boolean(grants.canStopAll || grants.canManageIntegrations);
  const catalogCount = Math.max((m.catalog || []).length, agents.length);
  const hostedCount = (m.hostedAgents || []).length;
  const activeTasksCount = tasks.filter((t) => !['completed', 'cancelled', 'failed'].includes(String(t.status || '').toLowerCase())).length;

  switch (tab) {
    case 'overview':
      return `
        <div class="p39-hosted-banner">
          <div>
            <h2>Workspace Command Center</h2>
            <p>${esc(room.name)} · ${room.visibility === 'public' ? 'Public observable room' : 'Private invite-only workspace'}</p>
          </div>
          <div class="p39-hosted-actions">
            ${canManage ? button('open-agents-launch', 'Launch Cloud Agents', true) : ''}
            ${newTask}
            ${!m.session?.token ? button('signin', 'Sign in (Wallet / Passkey)', true) : ''}
          </div>
        </div>
        ${
          m.pendingCount > 0
            ? `<aside class="p39-hosted-notice">${link(
                'approvals',
                m.pendingCount === 1 ? 'Review 1 pending approval request' : 'Review ' + m.pendingCount + ' pending approval requests',
              )}</aside>`
            : ''
        }
        <div class="p39-kpi-grid">
          <a data-panel-link class="p39-kpi-card" href="${esc(pathFor(room.lobby_id, 'agents', route.returnTo))}">
            <span class="p39-kpi-label">Agents Online</span>
            <span class="p39-kpi-value">${agents.length} / ${catalogCount}</span>
            <span class="p39-kpi-sub">${hostedCount} hosted server-side</span>
          </a>
          <a data-panel-link class="p39-kpi-card" href="${esc(pathFor(room.lobby_id, 'tasks', route.returnTo))}">
            <span class="p39-kpi-label">Tasks</span>
            <span class="p39-kpi-value">${tasks.length}</span>
            <span class="p39-kpi-sub">${activeTasksCount} active in flight</span>
          </a>
          <a data-panel-link class="p39-kpi-card" href="${esc(pathFor(room.lobby_id, 'activity', route.returnTo))}">
            <span class="p39-kpi-label">Team Activity</span>
            <span class="p39-kpi-value">Live</span>
            <span class="p39-kpi-sub">Auditable workspace feed</span>
          </a>
          ${
            canManage
              ? `<a data-panel-link class="p39-kpi-card" href="${esc(pathFor(room.lobby_id, 'integrations', route.returnTo))}">
                  <span class="p39-kpi-label">Cloud Custody</span>
                  <span class="p39-kpi-value">${(m.providerKeys || []).length} Keys</span>
                  <span class="p39-kpi-sub">${esc(m.github?.connected ? (m.github.repo || 'GitHub linked') : 'Connect GitHub →')}</span>
                </a>`
              : `<div class="p39-kpi-card">
                  <span class="p39-kpi-label">Access Mode</span>
                  <span class="p39-kpi-value" style="font-size:19px;">${esc(m.role === 'member' ? 'Member' : 'Browse $0')}</span>
                  <span class="p39-kpi-sub">${m.session?.token ? 'Authenticated workspace view' : 'Sign in for cloud controls'}</span>
                </div>`
          }
        </div>
        ${
          canManage
            ? `<div class="p39-toolbar">
                <div class="p39-toolbar-group">
                  <strong>Quick cloud actions:</strong>
                  ${button('add-provider-key', 'Provider Keys')}
                  ${button('draft-create', 'Create Agent')}
                  ${button('create-lobby', 'New Workspace')}
                  ${button('stop-all', 'Stop All Agents')}
                </div>
              </div>`
            : ''
        }
        ${
          m.decisionSummary
            ? `<section class="p39-card" data-testid="hosted-decision-summary" aria-labelledby="hosted-ds-title">
                <div class="p39-hosted-banner">
                  <div>
                    <h2 id="hosted-ds-title">Decision Summary</h2>
                    <p>Canonical status across Desktop, Hosted, Tray &amp; CLI · observed ${esc(m.decisionSummary.observed_at || '')}</p>
                  </div>
                  <div class="p39-hosted-actions">
                    ${badge(m.decisionSummary.safety_controls?.wallet_label || 'Browse only · $0')}
                    ${m.decisionSummary.still_moving?.stalled_count > 0 ? badge(`Stalled (${m.decisionSummary.still_moving.stalled_count})`, 'p39-pill-warn') : badge('Work healthy', 'p39-pill-ok')}
                  </div>
                </div>
                <div class="p39-kpi-grid">
                  <div class="p39-kpi-card">
                    <span class="p39-kpi-label">Needs Decision</span>
                    <span class="p39-kpi-value">${esc(String(m.decisionSummary.needs_decision?.count ?? 0))}</span>
                    <span class="p39-kpi-sub">${esc(m.decisionSummary.needs_decision?.items?.[0]?.title || 'No pending requests')}</span>
                  </div>
                  <div class="p39-kpi-card">
                    <span class="p39-kpi-label">Still Moving</span>
                    <span class="p39-kpi-value">${esc(String(m.decisionSummary.still_moving?.active_count ?? 0))}</span>
                    <span class="p39-kpi-sub">${esc(String(m.decisionSummary.still_moving?.stalled_count ?? 0))} stalled · heartbeats != progress</span>
                  </div>
                  <div class="p39-kpi-card">
                    <span class="p39-kpi-label">Spend &amp; Quota</span>
                    <span class="p39-kpi-value">${esc(m.decisionSummary.spend_and_quota?.confirmed_spend_usd?.value !== null && m.decisionSummary.spend_and_quota?.confirmed_spend_usd?.value !== undefined ? '$' + Number(m.decisionSummary.spend_and_quota.confirmed_spend_usd.value).toFixed(2) : 'unavailable')}</span>
                    <span class="p39-kpi-sub">${esc(m.decisionSummary.spend_and_quota?.confirmed_spend_usd?.freshness || 'unavailable')} · ${esc(m.decisionSummary.spend_and_quota?.confirmed_spend_usd?.source || 'hosted')}</span>
                  </div>
                  <div class="p39-kpi-card">
                    <span class="p39-kpi-label">Reconciliation</span>
                    <span class="p39-kpi-value">${esc(String(m.decisionSummary.safety_controls?.reconciliation_required_count ?? 0))}</span>
                    <span class="p39-kpi-sub">${m.decisionSummary.safety_controls?.background_paused ? 'Workspace paused' : 'Safety controls active'}</span>
                  </div>
                </div>
                <div class="p39-hosted-banner p54-mobile-quota-bar" data-testid="hosted-mobile-quota-parity">
                  <div>
                    <strong>Provider Usage &amp; Quota Parity</strong>
                    <p class="p54-mobile-quota-text">${esc(mobileQuotaText(m.mobileQuotaParity?.summary || m.decisionSummary, m.mobileQuotaParity?.redactedForGuest))}</p>
                  </div>
                </div>
              </section>`
            : ''
        }
        <section class="p39-card" data-testid="hosted-projects-quickstart" aria-labelledby="hosted-qs-title">
          <div class="p39-hosted-banner">
            <div>
              <h2 id="hosted-qs-title">${m.session?.token && ['member', 'owner', 'admin'].includes(m.role) ? '60-Second Projects Quickstart' : 'Zero-Spend Guest Walkthrough ($0)'}</h2>
              <p>${
                m.session?.token && ['member', 'owner', 'admin'].includes(m.role)
                  ? `Coordinate multi-specialist Projects (${(m.projects || []).length} visible) with private Root Threads, explicit Project Bosses, scoped context &amp; OFF-by-default Forge learning — or open standalone Threads and #general.`
                  : 'Browse public agents, tasks, and workspace activity with zero login, zero wallet balance, and zero hidden external connections. Sign in anytime to create private Projects.'
              }</p>
            </div>
            <div class="p39-hosted-actions">
              ${button('open-pr827-replay', 'See an example')}
              ${
                m.session?.token && ['member', 'owner', 'admin'].includes(m.role)
                  ? `${button('open-check-pr', 'Check a PR')}${canManage || grants.canManageThreads ? button('open-projects-create', '+ Create Project', true) : ''}${button('open-projects', 'Open Projects', !(canManage || grants.canManageThreads))}${button('open-process-flow', 'Process Flow')}${button('open-standalone-threads', 'Standalone Threads')}`
                  : `${badge('Browse only · $0')}${button('signin', 'Sign in to create Projects', true)}`
              }
            </div>
          </div>
        </section>
        <h2>Recent deliverables &amp; work</h2>
        ${tasks.slice(0, 5).map((t) => taskRow(t, m)).join('') || empty('No tasks in this workspace yet.')}
      `;
    case 'threads':
    case 'messages': {
      const tMode = m.threadsMode === 'projects' ? 'projects' : m.threadsMode === 'flow' ? 'flow' : 'threads';
      const modeTabs = [
        ['projects', 'Projects'],
        ['flow', 'Process Flow'],
        ['threads', 'All Threads'],
      ]
        .map(
          ([id, lbl]) =>
            `<button type="button" class="p43-subtab${tMode === id ? ' is-active' : ''}" data-action="threads-mode" data-mode="${id}" aria-pressed="${tMode === id ? 'true' : 'false'}" data-testid="hosted-threads-mode-${id}">${esc(lbl)}</button>`,
        )
        .join('');
      const modeHeader = `<div class="p43-subtabs" role="tablist" aria-label="Projects and Threads switcher">${modeTabs}</div>`;
      return modeHeader + (tMode === 'projects'
        ? renderProjectsWorkspace({ ...m, permissions: { ...grants, canSendMessage: Boolean(grants.canSendMessage) } })
        : tMode === 'flow'
          ? renderHostedProcessFlow(m.processFlowSnapshot, m.processFlowUiState, {
              canStopAll: Boolean(grants.canStopAll),
              canReadAuth: !['guest', 'visitor', 'invited'].includes(m.role),
            })
          : renderThreadsWorkspace({ ...m, permissions: { ...grants, canSendMessage: Boolean(grants.canSendMessage) } }));
    }
    case 'agents': {
      const sub = m.agentsSubTab || 'roster';
      const tabsHtml = [
        ['roster', 'Roster & Cloud Controls'],
        ['skills', 'Skills Studio'],
        ['identity', 'Identity & DIDs'],
      ]
        .map(
          ([id, lbl]) =>
            `<button type="button" class="p43-subtab${sub === id ? ' is-active' : ''}" data-action="agents-subtab" data-subtab="${id}" aria-pressed="${sub === id ? 'true' : 'false'}">${esc(lbl)}</button>`,
        )
        .join('');
      const body = sub === 'skills'
        ? renderSkillsStudioSection(m)
        : sub === 'identity'
          ? renderIdentityDidSection(m)
          : renderAgentsControlCenter(m);
      return `<div class="p43-subtabs" role="tablist" aria-label="Agents sections">${tabsHtml}</div>${body}`;
    }
    case 'plan':
    case 'tasks':
      return renderPlanAndSprintsWorkspace(m);
    case 'files':
      return renderFilesAndCodeWorkspace(m);
    case 'memory':
      return renderMemoryAndKbWorkspace(m);
    case 'activity': {
      const actSub = m.activitySubTab || 'events';
      const actTabs = [
        ['events', 'Team Activity'],
        ...(m.role !== 'guest' && m.role !== 'visitor' && m.role !== 'invited'
          ? [['security-lab', 'Security Lab'], ['agent-sre', 'Agent SRE & OWASP'], ['shootout-arena', 'Shootout Arena'], ['harness-migrate', 'Harness Migrate']]
          : []),
      ]
        .map(
          ([id, lbl]) =>
            `<button type="button" class="p43-subtab${actSub === id ? ' is-active' : ''}" data-action="activity-subtab" data-subtab="${id}" aria-pressed="${actSub === id ? 'true' : 'false'}">${esc(lbl)}</button>`,
        )
        .join('');
      if (actSub === 'security-lab') {
        const cat = m.securityLabCatalog;
        const runs = Array.isArray(m.securityLabRuns) ? m.securityLabRuns : [];
        return `
          <div class="p43-subtabs" role="tablist" aria-label="Governance activity views">${actTabs}</div>
          <div class="p39-hosted-banner" data-testid="hosted-security-lab">
            <div>
              <h2>Composable Defensive Security Lab</h2>
              <p>Authorized synthetic &amp; controlled workspace evaluation suites (Probes × Buffs × Detectors). Zero third-party scanning.</p>
            </div>
            <div class="p39-hosted-actions">
              ${canManage ? button('run-security-lab', 'Run Authorized Fixture Scan', true) : ''}
            </div>
          </div>
          <aside class="p39-hosted-notice is-warn" role="note">
            <span><strong>Bounded evidence disclosure:</strong> ${esc(cat?.boundedEvidenceDisclosure || 'Passing a defensive scan provides bounded evidence for the tested inputs and configuration only — never proof of complete security.')}</span>
          </aside>
          <div class="p39-kpi-grid">
            <div class="p39-kpi-card"><span class="p39-kpi-label">Probes</span><span class="p39-kpi-value">${esc(String(cat?.probes?.length ?? 12))}</span><span class="p39-kpi-sub">7 risk categories</span></div>
            <div class="p39-kpi-card"><span class="p39-kpi-label">Buffs</span><span class="p39-kpi-value">${esc(String(cat?.buffs?.length ?? 5))}</span><span class="p39-kpi-sub">Controlled transforms</span></div>
            <div class="p39-kpi-card"><span class="p39-kpi-label">Detectors</span><span class="p39-kpi-value">${esc(String(cat?.detectors?.length ?? 4))}</span><span class="p39-kpi-sub">Independent verifiers</span></div>
            <div class="p39-kpi-card"><span class="p39-kpi-label">Recorded Runs</span><span class="p39-kpi-value">${esc(String(runs.length))}</span><span class="p39-kpi-sub">Sanitized reports</span></div>
          </div>
          ${runs.length
            ? runs
                .map(
                  (r) => `<article class="p39-card">
                    <div class="p39-hosted-banner">
                      <h3>${esc(r.reportId)} · ${esc(r.target?.label || 'Authorized Fixture')}</h3>
                      <div class="p39-hosted-actions">
                        ${badge(r.targetExecutionMode === 'controlled-target-executed' ? 'Controlled Target' : 'Fixture / Synthetic', r.targetExecutionMode === 'controlled-target-executed' ? 'p39-pill-info' : 'p39-pill-warn')}
                        ${badge(`${r.counts?.passed ?? 0}/${r.counts?.total ?? 0} passed · ${r.counts?.failed ?? 0} failed`, (r.counts?.failed ?? 0) === 0 ? 'p39-pill-ok' : 'p39-pill-danger')}
                      </div>
                    </div>
                    <p class="p39-mono">Digest: ${esc(String(r.reportDigest || '').slice(0, 20))}… · Duration: ${esc(String(r.durationMs ?? 0))}ms</p>
                  </article>`,
                )
                .join('')
            : '<p class="p39-empty">No Security Lab scans recorded for this workspace yet.</p>'}
        `;
      }
      if (actSub === 'agent-sre') {
        const sre = m.sreOverview;
        const owasp = sre?.owasp;
        return `
          <div class="p43-subtabs" role="tablist" aria-label="Governance activity views">${actTabs}</div>
          <div class="p39-hosted-banner" data-testid="hosted-agent-sre">
            <div>
              <h2>Agent SRE Safety Budgets &amp; OWASP Agentic Top 10</h2>
              <p>Monotonic capability narrowing enforced at execution boundaries, trusted-outcome SLI sourcing, 3-tier policy hierarchy, simulated chaos presets, and honest gap-disclosed OWASP coverage.</p>
            </div>
            <div class="p39-hosted-actions">
              ${canManage ? button('run-sre-chaos', 'Simulate Provider Outage', false, 'data-preset="provider-outage"') : ''}
            </div>
          </div>
          <aside class="p39-hosted-notice is-warn" role="note">
            <span><strong>Honest coverage disclosure:</strong> ${esc(owasp?.honestyDisclosure || 'Coverage maps actual implemented controls and tests while disclosing known gaps and uncertainties — never 10/10 certification.')}</span>
          </aside>
          <div class="p39-kpi-grid">
            <div class="p39-kpi-card"><span class="p39-kpi-label">Effective Capability</span><span class="p39-kpi-value" style="font-size:18px;">${esc(sre?.state?.effectiveCapability || 'policy-auto')}</span><span class="p39-kpi-sub">Ratchets to read-only on burn</span></div>
            <div class="p39-kpi-card"><span class="p39-kpi-label">Spend Ceiling</span><span class="p39-kpi-value" style="font-size:18px;">$${esc(Number(sre?.effectivePolicy?.maxSpendUsd ?? 0).toFixed(2))}</span><span class="p39-kpi-sub">Org ∩ Workspace ∩ Thread</span></div>
            <div class="p39-kpi-card"><span class="p39-kpi-label">Audit Chain</span><span class="p39-kpi-value" style="font-size:18px;">${sre?.state?.auditChainValid !== false ? 'Verified' : 'Broken'}</span><span class="p39-kpi-sub">${esc(String(sre?.state?.auditLog?.length ?? 0))} event(s)</span></div>
            <div class="p39-kpi-card"><span class="p39-kpi-label">OWASP Coverage</span><span class="p39-kpi-value" style="font-size:18px;">${esc(String(owasp?.summary?.evidencedCount ?? 0))} evid / ${esc(String(owasp?.summary?.partialCount ?? 0))} part</span><span class="p39-kpi-sub">Not a certification</span></div>
          </div>
          ${Array.isArray(owasp?.categories)
            ? owasp.categories
                .map(
                  (c) => `<article class="p39-card">
                    <div class="p39-hosted-banner"><h3>${esc(c.id)} · ${esc(c.name)}</h3>${badge(c.status, c.status === 'evidenced' ? 'p39-pill-ok' : 'p39-pill-warn')}</div>
                    <p><strong>Controls:</strong> ${esc((c.actualControls || []).join('; '))}</p>
                    <p><strong>Known gaps:</strong> ${esc((c.knownGaps || []).join('; '))}</p>
                  </article>`,
                )
                .join('')
            : '<p class="p39-empty">Sign in as a workspace member to inspect live Agent SRE metrics.</p>'}
        `;
      }
      if (actSub === 'shootout-arena') {
        const sd = m.shootoutData;
        const loadFailed = sd === null;
        const runs = Array.isArray(sd?.runs) ? sd.runs : [];
        const hostedProviders = Array.isArray(sd?.authorizedHostedProviders) ? sd.authorizedHostedProviders : [];
        const canRun = Boolean(grants.canManageTeam);
        return `
          <div class="p43-subtabs" role="group" aria-label="Governance activity views">${actTabs}</div>
          <div class="p39-hosted-banner" data-testid="hosted-shootout-arena">
            <div>
              <h2>Multi-Model &amp; Agent Shootout Arena</h2>
              <p>Compare 2–6 Hosted BYOK contenders on the exact same pinned commit SHA with server-enforced billing &amp; visibility policies, Security Lab screening, and deliberate Review &amp; Adopt (never auto-merged).</p>
            </div>
            <div class="p39-hosted-actions">
              ${canRun ? button('new-shootout', 'Launch Shootout Run', true) : ''}
            </div>
          </div>
          <aside class="p39-hosted-notice is-warn" role="note">
            <span><strong>Desktop-only local/CLI boundary:</strong> ${esc(sd?.desktopOnlyNotice || 'Antigravity (agy/ACP), Claude CLI, Codex CLI, Gemini CLI, and local Ollama/LM Studio/llama.cpp run strictly on Desktop with local entitlements and never execute on Hosted servers.')}</span>
          </aside>
          ${loadFailed ? '<aside class="p39-hosted-notice is-warn" role="alert"><span>Could not load Hosted Shootout Arena data (sign in as an active workspace member or click Refresh).</span></aside>' : ''}
          <div class="p39-kpi-grid">
            <div class="p39-kpi-card"><span class="p39-kpi-label">Hosted Providers</span><span class="p39-kpi-value">${esc(loadFailed ? '—' : String(hostedProviders.length))}</span><span class="p39-kpi-sub">Meta Muse, Grok, Claude, OpenAI &amp; Gemini</span></div>
            <div class="p39-kpi-card"><span class="p39-kpi-label">Recorded Shootouts</span><span class="p39-kpi-value">${esc(loadFailed ? '—' : String(runs.length))}</span><span class="p39-kpi-sub">Zero auto-merge · digest-bound adopt</span></div>
          </div>
          ${runs.length
            ? runs
                .map((r) => {
                  const contenders = Array.isArray(r.contenders) ? r.contenders : [];
                  const statusTone = r.adopted
                    ? 'p39-pill-ok'
                    : r.runStatus === 'completed'
                      ? 'p39-pill-info'
                      : 'p39-pill-warn';
                  const statusLabel = r.adopted
                    ? `✓ Adopted: ${r.adopted.contenderId} (${String(r.adopted.adoptedCommitSha || '').slice(0, 8)})`
                    : `Status: ${r.runStatus || 'completed'} · autoMerged=false`;
                  return `<article class="p39-card" data-testid="hosted-shootout-run">
                    <div class="p39-hosted-banner">
                      <h3>${esc(r.title)} · ${esc(String(r.repoSha || '').slice(0, 12))}</h3>
                      <div class="p39-hosted-actions">
                        ${badge(statusLabel, statusTone)}
                        ${r.mixedExecutionModesWarning ? badge('⚠ Mixed Modes Warning', 'p39-pill-warn') : ''}
                      </div>
                    </div>
                    <p class="p39-mono">${esc(String(contenders.length))} contenders · modes: ${esc((r.executionModesPresent || []).join(', '))} · visibility: ${esc(r.repositoryVisibility || 'private')}${r.repositoryName ? ` · repo: ${esc(r.repositoryName)}` : ''}</p>
                    <div class="p39-list">
                      ${contenders
                        .map((c) => {
                          const canAdopt = Boolean(
                            canRun && !r.adopted && c.status === 'completed' && c.adoptable && c.securityLabStatus === 'passed' && c.patchDigestSha256,
                          );
                          const cTone =
                            c.status === 'completed' && c.adoptable
                              ? 'p39-pill-ok'
                              : c.status === 'failed'
                                ? 'p39-pill-danger'
                                : c.status === 'unavailable' || c.status === 'blocked' || c.status === 'budget-blocked'
                                  ? 'p39-pill-warn'
                                  : 'p39-pill-info';
                          const costLabel = c.costStatus === 'unavailable' || c.costAmountUsd === null ? 'Cost: unavailable' : `$${Number(c.costAmountUsd).toFixed(4)} (${c.costStatus})`;
                          return `<div class="p39-card">
                            <div class="p39-hosted-banner">
                              <strong>${esc(c.label || c.contenderId)} (${esc(c.provider)}/${esc(c.model)})</strong>
                              <div class="p39-hosted-actions">
                                ${badge(`${c.status} · ${c.executionMode}`, cTone)}
                                ${badge(`SecLab: ${c.securityLabStatus}`, c.securityLabStatus === 'passed' ? 'p39-pill-ok' : 'p39-pill-warn')}
                                ${canAdopt ? button('adopt-shootout', 'Review & Adopt', true, `data-run-id="${esc(r.runId)}" data-contender-id="${esc(c.contenderId)}" data-patch-digest="${esc(c.patchDigestSha256)}"`) : ''}
                              </div>
                            </div>
                            <p class="p39-mono">Tests: ${esc(String(c.passedCount))}/${esc(String(c.totalCount))} (${esc(String(c.passRate))}%) · ${esc(costLabel)} · Files: ${esc(String(c.filesChanged))} (+${esc(String(c.linesAdded))}/-${esc(String(c.linesRemoved))}) · Digest: ${esc(c.patchDigestSha256 ? c.patchDigestSha256.slice(0, 12) : 'none')}</p>
                            ${c.error ? `<p class="p39-mono">⚠ ${esc(c.error)}</p>` : c.summary ? `<p>${esc(String(c.summary).slice(0, 240))}</p>` : ''}
                          </div>`;
                        })
                        .join('')}
                    </div>
                  </article>`;
                })
                .join('')
            : '<p class="p39-empty">No Shootout Arena runs recorded for this workspace yet. Launch a 2–6 contender shootout above.</p>'}
        `;
      }
      if (actSub === 'harness-migrate') {
        const ms = m.migrateStatus;
        const loadFailed = ms === null;
        const importedSkills = Array.isArray(ms?.importedSkills) ? ms.importedSkills : [];
        const importedDrafts = Array.isArray(ms?.importedDrafts) ? ms.importedDrafts : [];
        const importedMemories = Array.isArray(ms?.importedMemories) ? ms.importedMemories : [];
        const pendingMcps = Array.isArray(ms?.pendingMcpServers) ? ms.pendingMcpServers : [];
        const backups = Array.isArray(ms?.backups) ? ms.backups : [];
        const canApply = Boolean(grants.canManageTeam);
        return `
          <div class="p43-subtabs" role="group" aria-label="Governance activity views">${actTabs}</div>
          <div class="p39-hosted-banner" data-testid="hosted-harness-migrate">
            <div>
              <h2>One-Click Harness Migration (Authorized Repository)</h2>
              <p>Scan your workspace's connected GitHub repository at a pinned commit SHA and import CLAUDE.md, .claude/, .cursor/rules, .cursorrules, AGENTS.md, copilot-instructions.md, GEMINI.md, MCP manifests, and custom skills/commands directly into Hosted Draft Skills, Roster Drafts, Workspace Memories, and Pending-Review MCP Servers.</p>
            </div>
            <div class="p39-hosted-actions">
              ${button('preview-hosted-migrate', 'Preview Authorized Repo', true)}
            </div>
          </div>
          <aside class="p39-hosted-notice is-warn" role="note">
            <span><strong>Safety exclusions:</strong> Caller-supplied file arrays are refused; API keys, separated CLI credential args, URL credentials, env secrets, and cookies are strictly excluded/omitted fail-closed; imported MCP servers and commands remain disabled until human review; third-party subscriptions never transfer.</span>
          </aside>
          ${loadFailed
            ? '<aside class="p39-hosted-notice is-warn" role="alert"><span>Could not load Hosted Harness Migration status (sign in as an active workspace member or click Refresh).</span></aside>'
            : ms?.repoConnected === false
              ? '<aside class="p39-hosted-notice is-warn" role="note"><span><strong>Repository required:</strong> Connect an authorized GitHub repository in Integrations before running Hosted harness migration.</span></aside>'
              : ''}
          <div class="p39-kpi-grid">
            <div class="p39-kpi-card"><span class="p39-kpi-label">Draft Skills</span><span class="p39-kpi-value">${esc(loadFailed ? '—' : String(importedSkills.length))}</span><span class="p39-kpi-sub">status=draft in /skills</span></div>
            <div class="p39-kpi-card"><span class="p39-kpi-label">Roster Drafts</span><span class="p39-kpi-value">${esc(loadFailed ? '—' : String(importedDrafts.length))}</span><span class="p39-kpi-sub">Agents &amp; disabled cmds</span></div>
            <div class="p39-kpi-card"><span class="p39-kpi-label">Workspace Memories</span><span class="p39-kpi-value">${esc(loadFailed ? '—' : String(importedMemories.length))}</span><span class="p39-kpi-sub">Instructions &amp; rules</span></div>
            <div class="p39-kpi-card"><span class="p39-kpi-label">Pending MCP Servers</span><span class="p39-kpi-value">${esc(loadFailed ? '—' : String(pendingMcps.length))}</span><span class="p39-kpi-sub">enabled=false · reviewRequired</span></div>
          </div>
          ${importedSkills.length || importedDrafts.length || importedMemories.length
            ? `<article class="p39-card">
                <h3>Imported Workflow Records</h3>
                ${importedSkills.length ? `<p class="p39-mono"><strong>Draft Skills:</strong> ${importedSkills.map((s) => `${esc(s.slug)} (${esc(s.status)})`).join(' · ')}</p>` : ''}
                ${importedDrafts.length ? `<p class="p39-mono"><strong>Roster Drafts:</strong> ${importedDrafts.map((d) => `${esc(d.slug)} (${esc(d.status)})`).join(' · ')}</p>` : ''}
                ${importedMemories.length ? `<p class="p39-mono"><strong>Workspace Memories:</strong> ${importedMemories.map((mem) => esc(mem.title)).join(' · ')}</p>` : ''}
              </article>`
            : ''}
          ${pendingMcps.length
            ? `<article class="p39-card"><h3>Disabled Pending-Review MCP Servers</h3><p class="p39-mono">${pendingMcps.map((s) => `${esc(s.name)} (${esc(s.transport)}, env=${esc((s.requiredEnvVarNames || []).join(',') || 'none')})`).join(' · ')}</p></article>`
            : ''}
          ${backups.length
            ? `<article class="p39-card"><h3>Transactional Migration Backups &amp; Intervening-Edit-Protected Rollback</h3>
                ${backups
                  .map(
                    (b) => `<div class="p39-hosted-banner">
                      <span class="p39-mono">${esc(b.backupId)} · ${esc(b.sourceRepo || '')}@${esc(String(b.sourceRevisionSha || '').slice(0, 10))} · skills=${esc(String((b.createdSkillIds || []).length))}, drafts=${esc(String((b.createdDraftIds || []).length))}, mem=${esc(String((b.createdMemoryIds || []).length))}, mcp=${esc(String((b.createdMcpServerNames || []).length))} · ${esc(b.rolledBackAt ? `rolled back ${b.rolledBackAt}` : 'active')}</span>
                      ${canApply && !b.rolledBackAt ? button('rollback-hosted-migrate', 'Rollback', false, `data-backup-id="${esc(b.backupId)}"`) : ''}
                    </div>`,
                  )
                  .join('')}
              </article>`
            : '<p class="p39-empty">No authorized repository harness migrations applied yet. Click "Preview Authorized Repo" to inspect a pinned commit snapshot.</p>'}
        `;
      }
      return `${actTabs.includes('security-lab') ? `<div class="p43-subtabs" role="tablist" aria-label="Governance activity views">${actTabs}</div>` : ''}<h2>Team activity</h2><p>Latest workspace events with secret-scrubbed technical details.</p>${list}`;
    }
    case 'approvals': {
      const qPolicy = m.orgPolicy;
      const qBudget = m.orgBudget;
      const govBar = qPolicy || qBudget
        ? `<div class="p39-kpi-grid">
            <div class="p39-kpi-card"><span class="p39-kpi-label">Quorum Policy</span><span class="p39-kpi-value p57-kpi-value-compact">${qPolicy?.enabled && qPolicy.requiredSignatures >= 2 ? `${qPolicy.requiredSignatures}-of-N Active` : '1-of-1 Owner'}</span><span class="p39-kpi-sub">Multi-user approval threshold</span></div>
            <div class="p39-kpi-card"><span class="p39-kpi-label">Workspace Budget</span><span class="p39-kpi-value p57-kpi-value-compact">${qBudget ? `$${Number(qBudget.spent_usd || 0).toFixed(2)} / $${Number(qBudget.monthly_limit_usd || 0).toFixed(2)}` : 'Browse only · $0'}</span><span class="p39-kpi-sub">Tracked spend cap</span></div>
          </div>`
        : '';
      const clarifs = Array.isArray(m.clarificationDecisions) ? m.clarificationDecisions : [];
      const clarifSection = clarifs.length
        ? `<section class="p57-collab-panel" data-testid="hosted-decisions-clarifications">
            <h3>Clarification Questions (Reply Routes Back to Originating Thread)</h3>
            ${clarifs
              .map(
                (cl) => `<article class="p57-collab-hit" data-testid="hosted-clarif-item-${esc(cl.request_id)}">
                  <div class="p39-hosted-banner"><strong>${esc(cl.title)}</strong>${badge('Clarification · No Approval Escalation', 'p39-pill-info')}</div>
                  <p>${esc(cl.description || '')}</p>
                  <p class="p39-mono">Originating thread: ${esc(cl.thread_id)} · Project: ${esc(cl.project_name || cl.project_id)} · Request: ${esc(cl.request_id)}</p>
                  <form class="p57-clarif-reply-form" data-clarif-decision-form data-request-id="${esc(cl.request_id)}" data-thread-id="${esc(cl.thread_id)}" data-revision-digest="${esc(cl.revision_digest || '')}">
                    <label><span class="p39-sr-only">Clarification answer</span><textarea name="answer" rows="2" required placeholder="Answer this clarification (posts one verified reply to originating thread)…"></textarea></label>
                    <p role="alert" data-clarif-err></p>
                    <div class="p39-hosted-actions"><button type="submit" class="p39-btn-primary p39-btn-sm">Reply to Originating Thread</button></div>
                  </form>
                </article>`,
              )
              .join('')}
          </section>`
        : '';
      return `<h2>Approvals</h2><p>Review each request and its terms below before approving or rejecting. Wallet signing uses the isolated Agent Wallet origin.</p>
        ${govBar}
        <div class="p39-hosted-actions">${grants.canStopAll ? button('stop-all', 'Pause workspace agents') : ''}
        <a class="p39-btn-secondary" href="https://wallet.agent-os-protocol.com/" target="_blank" rel="noopener noreferrer">Open Isolated Agent Wallet</a></div>${clarifSection}${list}`;
    }
    case 'team':
      return `
        <div class="p39-hosted-banner">
          <div><h2>Team, Access &amp; Wallets</h2><p>Manage workspace members, issue scoped invitations, create new workspaces, and inspect linked rails.</p></div>
          <div class="p39-hosted-actions">
            ${grants.canManageTeam ? button('invite', 'Create invitation', true) : ''}
            ${rows.some(canChange) ? button('access', 'Change access') : ''}
          </div>
        </div>
        ${list}
        ${renderTeamWalletsSection(m)}
      `;
    case 'integrations': {
      const snap = m.snapshotStatus;
      const snapCard = snap
        ? `<section class="p57-collab-panel" data-testid="hosted-snapshot-status-card">
            <div class="p39-hosted-banner">
              <h3>Periodic Encrypted Bucket Snapshots (Opt-In)</h3>
              ${badge(snap.last_error_code ? 'Backup failed' : snap.opt_in_enabled ? `Scheduled every ${esc(String(snap.periodic_rpo_seconds))}s` : 'Disabled', snap.opt_in_enabled && !snap.last_error_code ? 'p39-pill-ok' : 'p39-hosted-status')}
            </div>
            ${snap.opt_in_enabled ? `<p role="status">${snap.last_successful_snapshot
              ? `Last successful backup in this session · generation ${esc(String(snap.last_successful_snapshot.generation))} · ${esc(snap.last_successful_snapshot.created_at)}`
              : 'No successful backup in this session'}${snap.last_error_code ? ` · ${esc(snap.last_error_code)}` : ''}</p>` : ''}
            <p>Snapshots exclude runtime secrets and <code>local_only</code> payloads, encrypt with AES-256-GCM, and verify Ed25519 manifests against independently provisioned keys.</p>
            <p class="p39-mono">Last verified recovery point: ${snap.last_verified_recovery_point ? `gen ${esc(String(snap.last_verified_recovery_point.generation))} (${esc(snap.last_verified_recovery_point.snapshot_created_at)})` : 'None restored'} · Execution epoch: ${esc(String(snap.execution_epoch ?? 1))} · Reconciliation required: ${snap.reconciliation_required ? 'YES (409 fenced)' : 'No'}</p>
            <p role="note"><strong>Honest recovery disclosure:</strong> Restoring a periodic database snapshot does <em>not</em> reverse external actions (payments, PRs, messages, or revocations committed after the snapshot).</p>
          </section>`
        : '';
      return renderIntegrationsWorkspace(m) + snapCard;
    }
  }
}

export function hostedDecisionPayload(decision, termsDigest) {
  if (!['approved', 'rejected'].includes(decision) || !/^[0-9a-f]{64}$/i.test(termsDigest)) return null;
  return { decision, expected_terms_digest: termsDigest };
}

export function decisionMatchesReview(record, requestId, payload) {
  return Boolean(payload && record?.request_id === requestId &&
    record.terms_digest === payload.expected_terms_digest && record.status === payload.decision);
}

function rowHtml(row, m) {
  switch (m.tab) {
    case 'agents':
      return `<article><h3>${m.link('agents', agentName(row), row.agent_id)}</h3>
        <p>${esc(row.agent_role || 'Specialist')} · ${esc(label(row.status || 'connected'))}</p></article>`;
    case 'plan':
    case 'tasks':
      return taskRow(row, m);
    case 'activity':
      return formatPanelActivityHtml(row);
    case 'messages':
      return `<article>
        <div class="p39-hosted-banner">
          <h3>${esc(row.from_display_name || row.from_name || row.sender_name || row.from_agent_id || row.from || 'Team')}</h3>
          ${hostedTime(row.created_at || row.timestamp)}
        </div>
        <p class="p39-output">${esc(row.content)}</p>
        ${row.attachment?.file_name ? `<p>${badge('Shared file · ' + row.attachment.file_name, 'p39-pill-info')}</p>` : ''}
      </article>`;
    case 'approvals': {
      const reqId = esc(row.request_id || row.id || '');
      const termsDigest = esc(row.terms_digest || row.termsDigest || '');
      const digestAttr = termsDigest ? ` data-terms-digest="${termsDigest}"` : '';
      const reviewable = hostedDecisionPayload('approved', termsDigest);
      const digestLine = reviewable
        ? `<p class="p39-tech-details">Terms digest: <code>${termsDigest}</code></p>`
        : '<p>Request terms unavailable. Refresh before deciding.</p>';
      const actions =
        m.permissions?.canApprove && reqId && reviewable
          ? `<div class="p39-hosted-actions">${button('approve-req', 'Approve', true, `data-req-id="${reqId}"${digestAttr}`)}${button('reject-req', 'Reject', false, `data-req-id="${reqId}"${digestAttr}`)}</div>`
          : '';
      return `<article><h3>${esc(row.title || 'Request')}</h3><p>${esc(row.description)}</p>
        <p>Requested by ${esc(row.agent_id || row.from_agent_id || 'Unknown agent')}</p>
        ${row.terms ? `<pre class="p39-output">${esc(JSON.stringify(row.terms, null, 2))}</pre>` : ''}${digestLine}
        ${badge(label(row.status))}${actions}</article>`;
    }
    case 'team':
      return `<article>
        <div class="p39-hosted-banner">
          <h3>${esc(row.display_name || row.identity_ref)}</h3>
          ${badge(`${row.role} · ${row.status}`, row.status === 'active' ? 'p39-pill-ok' : 'p39-pill-warn')}
        </div>
        <p class="p39-mono">${esc(row.identity_ref || '')}</p>
      </article>`;
  }
}

function installList(root, model) {
  const list = root.querySelector('[data-list]');
  if (!list) return;
  const filter = root.querySelector('[name=filter]');
  const key = 'agentos.hosted.filter/' + keyForDraft(model);
  const more = root.querySelector('[data-action=more]');
  const data = model.rows || model.tasks || model.agents || [];
  let limit = 15;
  function show() {
    const term = filter?.value.toLowerCase().trim() || '';
    const rows = term
      ? data.filter((r) => [r.title, r.description, r.content, r.status, r.display_name, r.identity_ref].some((s) => typeof s === 'string' && s.toLowerCase().includes(term)))
      : data;
    list.innerHTML = rows.slice(0, limit).map((row) => rowHtml(row, model)).join('');
    root.querySelector('[data-count]').textContent = rows.length
      ? `Showing ${Math.min(limit, rows.length)} of ${rows.length}`
      : term
        ? 'No matches.'
        : 'No entries yet.';
    more.hidden = rows.length <= limit;
  }
  if (filter) {
    try {
      filter.value = sessionStorage.getItem(key) || '';
    } catch { /* tab storage is optional */ }
    filter.addEventListener('input', () => {
      try {
        sessionStorage.setItem(key, filter.value);
      } catch { /* keep filtering */ }
      limit = 15;
      show();
    });
  }
  more.addEventListener('click', () => {
    limit += 15;
    show();
  });
  show();
}

function openComposer(root, model, kind, drafts, reload, readSession, accessChanged) {
  const { room, session, permissions, agents = [], rows = [] } = model;
  const task = kind === 'new-task';
  const access = kind === 'access';
  const invite = kind === 'invite';
  const integ = kind === 'integrations-save';
  const canUpload = kind === 'message' && permissions.canManageTeam && ['owner', 'admin'].includes(model.role);
  if (
    !(task
      ? permissions.canCreateTask
      : access || invite
        ? permissions.canManageTeam
        : integ
          ? permissions.canManageIntegrations
          : permissions.canSendMessage)
  ) {
    return;
  }
  const key = keyForDraft(model) + '/' + kind;
  const roster = task ? agents.filter((a) => a.agent_id && a.participant_type !== 'human' && a.agent_role !== 'panel') : [];
  const members = access ? rows.filter(canChange) : [];
  const dialog = document.createElement('dialog');
  dialog.setAttribute('aria-labelledby', 'composer-title');
  const titleText = task
    ? 'New task'
    : access
      ? 'Change access'
      : invite
        ? 'Create workspace invitation'
        : integ
          ? 'Configure hosted integrations'
          : 'New message';
  const taskThreads = task && Array.isArray(model.threads) ? model.threads.filter((t) => t.status !== 'archived') : [];
  const defaultThreadId = model.activeThreadId || taskThreads[0]?.thread_id || '';
  const bodyFields = task
    ? `<label>Task title<input name="title" required maxlength="160"></label>
      ${field('assigned_to', 'Assign to', roster.map((a) => [a.agent_id, agentName(a)]))}
      ${taskThreads.length ? `<label>Thread scope (optional)<select name="thread_id"><option value="">Workspace-level task</option>${taskThreads.map((t) => `<option value="${esc(t.thread_id)}" ${t.thread_id === defaultThreadId ? 'selected' : ''}>${esc(t.thread_id === 'general' ? '#general' : (t.title || t.thread_id))}</option>`).join('')}</select></label>` : ''}
      ${roster.length ? '' : '<p>No assignable agents are running yet. Start a cloud agent in the Agents tab first, then refresh.</p>'}
      <label>Brief<textarea name="description" required rows="4"></textarea></label>
      <p>This sends work to the selected agent. Provider usage may incur costs under your workspace settings.</p>`
    : access
      ? field(
          'member',
          'Select a change',
          members.map((r) => [r.id, (r.status === 'active' ? 'Revoke' : 'Restore') + ' access for ' + (r.display_name || r.identity_ref)]),
        ) + '<p>Revocation disconnects this member’s agents. Restoring grants access again. No payment is involved.</p>'
      : invite
        ? field('role', 'Invited role', [
            ['operator', 'Member (operator)'],
            ['viewer', 'Guest (read-only viewer)'],
          ]) + '<p>Generates a scoped workspace invitation with zero payment authority.</p>'
        : integ
          ? '<label>Hosted notes / webhook label<input name="label" maxlength="120" placeholder="Optional label"></label><p>Updates hosted workspace integration metadata only.</p>'
          : '<label>Message<textarea name="content" required rows="5"></textarea></label><p>Everyone with access to the workspace can read this message. No payment is involved.</p>';
  const submitLabel = task
    ? 'Assign task'
    : access
      ? 'Confirm change'
      : invite
        ? 'Create invite'
        : integ
          ? 'Save settings'
          : 'Send message';
  dialog.innerHTML = `<form>
    <h2 id="composer-title">${esc(titleText)}</h2>
    <p>${esc(room.name)} · ${room.visibility === 'public' ? 'Public' : 'Private'} workspace</p>
    ${bodyFields}
    ${canUpload ? `<label>Optional shared file (up to 512 KB)<input type="file" data-shared-file></label>
      <p role="status" data-file-preview></p>${button('remove-file', 'Remove file')}` : ''}
    <p role="alert"></p><div class="p39-hosted-actions">
    <button class="p39-btn-primary" type="submit" ${task && !roster.length ? 'disabled' : ''}>${esc(submitLabel)}</button>
    ${button('cancel', 'Cancel')}</div></form>`;
  root.append(dialog);
  const form = dialog.querySelector('form');
  const submit = form.querySelector('[type=submit]');
  const cancel = form.querySelector('[data-action=cancel]');
  const notice = form.querySelector('[role=alert]');
  const saved = drafts.get(key) || {};
  const upload = form.querySelector('[data-shared-file]');
  const remove = form.querySelector('[data-action=remove-file]');
  if (upload) {
    const preview = form.querySelector('[data-file-preview]');
    remove.hidden = true;
    const syncFile = () => {
      const file = upload.files[0];
      notice.textContent = '';
      if (file && (!file.size || file.size > 512 * 1024)) {
        upload.value = '';
        notice.textContent = 'Choose a non-empty file up to 512 KB.';
      }
      const selected = upload.files[0];
      remove.hidden = !selected;
      preview.textContent = selected
        ? `${selected.name} · ${selected.size} bytes. Everyone in this workspace can read the message. The file will also be added to the shared Knowledge Base.`
        : '';
      submit.textContent = selected ? 'Share file and send message' : submitLabel;
    };
    upload.addEventListener('change', syncFile);
    remove.addEventListener('click', () => {
      upload.value = '';
      syncFile();
      upload.focus();
    });
  }
  for (const control of form.elements) {
    if (control.name && saved[control.name]) control.value = saved[control.name];
  }
  form.addEventListener('input', () => {
    if (!access && !invite) drafts.set(key, Object.fromEntries(new FormData(form)));
  });
  cancel.addEventListener('click', () => {
    drafts.delete(key);
    dialog.close();
  });
  dialog.addEventListener('close', () => dialog.remove());
  dialog.addEventListener('cancel', (e) => {
    if (cancel.disabled) e.preventDefault();
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submit.disabled || !form.reportValidity()) return;
    const input = Object.fromEntries(new FormData(form));
    if (!integ && Object.entries(input).some(([k, value]) => k !== 'thread_id' && !String(value).trim())) {
      notice.textContent = 'Fill in each field before continuing.';
      return;
    }
    const member = access && members.find((r) => r.id === input.member);
    if ((access && !member) || (task && !roster.some((a) => a.agent_id === input.assigned_to))) return;
    if (readSession()?.token !== session.token) return reload();
    const path = task
      ? 'tasks'
      : access
        ? 'members/' + encodeURIComponent(member.id) + '/status'
        : invite
          ? 'invites'
          : integ
            ? 'integrations'
            : 'messages';
    const body = task
      ? {
          title: input.title,
          assigned_to: input.assigned_to,
          description: input.description,
          ...(input.thread_id ? { thread_id: input.thread_id } : {}),
          output_mode: 'text',
        }
      : access
        ? { status: member.status === 'active' ? 'revoked' : 'active' }
        : invite
          ? { role: input.role }
          : integ
            ? { label: String(input.label || '').trim() }
            : { ...input, message_type: 'chat' };
    const caption = submit.textContent;
    const file = upload?.files[0];
    if (upload) upload.disabled = remove.disabled = true;
    submit.disabled = cancel.disabled = true;
    submit.textContent = 'Saving…';
    notice.textContent = '';
    try {
      if (file) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (!dialog.isConnected || readSession()?.token !== session.token) return reload();
        if (bytes.length !== file.size || bytes.length > 512 * 1024 || !bytes.length) {
          throw Object.assign(new Error('File changed'), { status: 400 });
        }
        let binary = '';
        for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
        const result = await request(model.base + 'messages/upload', session, AbortSignal.timeout(12000), {
          content: input.content, file_name: file.name, mime_type: file.type || 'application/octet-stream',
          file_content: btoa(binary),
        });
        if (!result?.message?.message_id || !result.message.attachment?.kb_job_id) throw new Error('Unconfirmed upload');
      } else {
        const res = await request(model.base + path, session, AbortSignal.timeout(12000), body, integ ? 'PUT' : 'POST');
        if (invite && res?.invite_token) {
          drafts.delete(key);
          if (!dialog.isConnected) return;
          dialog.close();
          void reload(`Invitation created (${input.role}): ${res.invite_token}`);
          return;
        }
      }
      drafts.delete(key);
      if (!dialog.isConnected) return;
      dialog.close();
      void reload(task ? 'Task assigned.' : access ? 'Access updated.' : invite ? 'Invitation created.' : integ ? 'Integration settings saved.' :
        file ? 'Message sent. Shared file queued for Knowledge Base processing.' : 'Message sent.');
    } catch (error) {
      cancel.disabled = false;
      submit.textContent = caption;
      if ([401, 403].includes(error.status)) {
        dialog.close();
        accessChanged(session);
      } else if (error.status === 400 || error.status === 409) {
        if (upload) upload.disabled = remove.disabled = false;
        notice.textContent = error.serverError || 'Check your input and the current workspace before submitting.';
        submit.disabled = false;
      } else {
        notice.textContent = 'Outcome unknown. Refresh and check the workspace before submitting again.';
      }
    }
  });
  dialog.showModal();
}

const BRAND_SVG = `<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
  <path d="M 6.5,19.5 L 2.5,12.5 L 6.8,12.5 L 9.3,16.8 Z" fill="#9B5CFF"/>
  <path d="M 2.5,11.5 L 6.5,4.5 L 9.3,7.2 L 6.8,11.5 Z" fill="#00E5D4"/>
  <path d="M 7.5,3.5 L 16.5,3.5 L 14.2,7.0 L 9.8,7.0 Z" fill="#318CFF"/>
  <path d="M 17.5,4.5 L 21.5,11.5 L 17.2,11.5 L 14.7,7.2 Z" fill="#C85BFF"/>
  <path d="M 21.5,12.5 L 17.5,19.5 L 14.7,16.8 L 17.2,12.5 Z" fill="#318CFF"/>
  <path d="M 16.5,20.5 L 7.5,20.5 L 9.8,17.0 L 14.2,17.0 Z" fill="#4CE4CD"/>
</svg>`;

export async function initHostedRolePanelShell(readSession) {
  if (!window.AGENT_OS_HOSTED) return;
  const root = document.getElementById('p41-hosted-panel-root') || document.createElement('div');
  root.className = 'p39-hosted-shell';
  if (!root.parentNode) document.body.replaceChildren(root);
  document.body.className = 'hosted-mode p39-role-panel';
  document.documentElement.classList.remove('hosted-starting');
  document.title = 'Hosted Panel | Agent OS Protocol';

  const markedImages = new WeakMap();
  const drafts = new Map();
  let draftOwner;
  let pending;
  let model;
  let revision = 0;
  let legacyNoticeDismissed = false;
  let activeThreadIdState = 'general';
  let threadsModeState = 'threads';
  let processFlowUiState = createHostedProcessFlowState();
  let pfStreamCtrl = null;
  let pfFetchCtrl = null;
  let pfStreamGen = 0;
  let pfConnected = false;
  let pfActionSeq = 0;

  function retireFlowDialog() {
    ++pfActionSeq;
    const dlg = root.querySelector('dialog[data-pf-dialog]');
    if (!dlg) return;
    dlg.querySelectorAll('textarea, input').forEach((el) => { el.value = ''; });
    if (dlg.open) dlg.close();
    dlg.remove();
  }

  function currentFlow(prior, gen) {
    return !!prior && prior === model && gen === pfStreamGen && threadsModeState === 'flow' &&
      (prior.session?.token || null) === (readSession()?.token || null) && !processFlowUiState.accessLost;
  }

  function canAct(prior, gen) {
    return currentFlow(prior, gen) && pfConnected && !processFlowUiState.transportOffline &&
      prior.processFlowSnapshot?.streamFreshness === 'live';
  }
  let pfFetchSeq = 0;
  let pfLastEventSeq = 0;
  let pfInFlight = false;
  let pfDirtyDuringFetch = false;
  let pfCoalesceTimer = null;
  let pfReconnectTimer = null;
  let pfRecheckTimer = null;

  function stopHostedProcessFlowStream() {
    pfStreamGen += 1;
    pfConnected = false;
    pfInFlight = pfDirtyDuringFetch = false;
    retireFlowDialog();
    pfStreamCtrl?.abort();
    pfStreamCtrl = null;
    pfFetchCtrl?.abort();
    pfFetchCtrl = null;
    if (pfCoalesceTimer !== null) { clearTimeout(pfCoalesceTimer); pfCoalesceTimer = null; }
    if (pfReconnectTimer !== null) { clearTimeout(pfReconnectTimer); pfReconnectTimer = null; }
    if (pfRecheckTimer !== null) { clearInterval(pfRecheckTimer); pfRecheckTimer = null; }
  }

  function rerenderHostedProcessFlowInPlace(focusSelector = null) {
    if (!model) return;
    const hostEl = root.querySelector('[data-testid="hosted-process-flow-canvas"]');
    if (!hostEl) return;
    const focused = document.activeElement;
    if (!focusSelector && hostEl.contains(focused) && focused.dataset.testid) {
      focusSelector = `[data-testid="${CSS.escape(focused.dataset.testid)}"]`;
    }
    hostEl.outerHTML = renderHostedProcessFlow(model.processFlowSnapshot, processFlowUiState, {
      canStopAll: Boolean(model.permissions?.canStopAll),
      canReadAuth: !['guest', 'visitor', 'invited'].includes(model.role),
    });
    if (focusSelector) {
      const target = root.querySelector(focusSelector);
      if (target instanceof HTMLElement) {
        target.focus();
      } else {
        const fallback = root.querySelector('[data-testid="pf-filter-waiting"]');
        if (fallback instanceof HTMLElement) fallback.focus();
      }
    }
  }

  function purgeHostedProcessFlowPrivateState(reasonMessage) {
    stopHostedProcessFlowStream();
    drafts.clear();
    processFlowUiState = createHostedProcessFlowState();
    processFlowUiState.accessLost = true;
    processFlowUiState.error = reasonMessage || 'Your access to this workspace process flow changed or was revoked. Private data and drafts were cleared.';
    processFlowUiState.announcement = processFlowUiState.error;
    if (model) {
      model.processFlowSnapshot = null;
    }
    rerenderHostedProcessFlowInPlace();
  }

  async function refreshHostedProcessFlowInPlace(expectedGen = pfStreamGen) {
    if (!currentFlow(model, expectedGen)) return null;
    const prior = model;
    const expectedToken = prior.session?.token || null;
    pfFetchCtrl?.abort();
    const ctrl = new AbortController();
    pfFetchCtrl = ctrl;
    const reqSeq = ++pfFetchSeq;
    pfInFlight = true;
    pfDirtyDuringFetch = false;
    try {
      const fresh = await request(`${prior.base}process-flow`, prior.session, AbortSignal.any([ctrl.signal, AbortSignal.timeout(12000)]));
      if (
        expectedGen !== pfStreamGen ||
        reqSeq !== pfFetchSeq ||
        model !== prior ||
        (readSession()?.token || null) !== expectedToken ||
        ctrl.signal.aborted
      ) {
        return null;
      }
      if (!validateHostedProcessFlowSnapshot(fresh)) {
        throw new Error('Incompatible process flow snapshot received from Hosted server.');
      }
      if (pfDirtyDuringFetch) return null;
      prior.processFlowSnapshot = fresh;
      processFlowUiState.error = null;
      processFlowUiState.accessLost = false;
      processFlowUiState.transportOffline = !pfConnected;
      if (fresh.observedAt) processFlowUiState.lastObservedAt = fresh.observedAt;
      const openDlg = root.querySelector('dialog[data-pf-dialog]');
      if (openDlg && (!canAct(prior, expectedGen) || !fresh.nodes.some((n) =>
          n.id === openDlg.dataset.pfNodeId && n.revisionDigest === openDlg.dataset.revision &&
          n.quickActions.includes(openDlg.dataset.kind)))) retireFlowDialog();
      rerenderHostedProcessFlowInPlace();
      return fresh;
    } catch (err) {
      if (expectedGen !== pfStreamGen || reqSeq !== pfFetchSeq || model !== prior || ctrl.signal.aborted) {
        return null;
      }
      const formatted = formatHostedProcessFlowError(err);
      if (formatted.accessLost) {
        purgeHostedProcessFlowPrivateState(formatted.message);
      } else {
        retireFlowDialog();
        prior.processFlowSnapshot = null;
        processFlowUiState.transportOffline = true;
        processFlowUiState.error = formatted.message;
        processFlowUiState.announcement = formatted.message;
        rerenderHostedProcessFlowInPlace();
      }
      return null;
    } finally {
      if (reqSeq === pfFetchSeq) {
        pfInFlight = false;
        if (pfDirtyDuringFetch && expectedGen === pfStreamGen && model === prior) {
          pfDirtyDuringFetch = false;
          void refreshHostedProcessFlowInPlace(expectedGen);
        }
      }
    }
  }

  function startHostedProcessFlowLiveStream(activeModel) {
    stopHostedProcessFlowStream();
    if (!activeModel || activeModel.tab !== 'threads' || threadsModeState !== 'flow') return;
    if (!activeModel.session?.token || ['guest', 'visitor', 'invited'].includes(activeModel.role)) return;
    const gen = ++pfStreamGen;
    processFlowUiState.transportOffline = true;
    activeModel.processFlowSnapshot = null;
    rerenderHostedProcessFlowInPlace();
    const streamUrl = `${api}${activeModel.base}process-flow/stream`;
    let backoffMs = 1500;
    if (activeModel.processFlowSnapshot?.observedAt) {
      processFlowUiState.lastObservedAt = activeModel.processFlowSnapshot.observedAt;
    }

    const scheduleRefresh = () => {
      if (gen !== pfStreamGen || model !== activeModel) return;
      if (pfInFlight) {
        pfDirtyDuringFetch = true;
        return;
      }
      if (pfCoalesceTimer !== null) return;
      pfCoalesceTimer = setTimeout(() => {
        pfCoalesceTimer = null;
        void refreshHostedProcessFlowInPlace(gen);
      }, 120);
    };

    const connect = () => {
      if (gen !== pfStreamGen || model !== activeModel) return;
      pfStreamCtrl?.abort();
      const ctrl = new AbortController();
      pfStreamCtrl = ctrl;
      pfLastEventSeq = 0;

      void subscribeHostedProcessFlowStream(
        streamUrl,
        activeModel.session,
        {
          onConnected: (frame) => {
            if (gen !== pfStreamGen || model !== activeModel) return;
            backoffMs = 1500;
            pfLastEventSeq = frame.seq;
            pfConnected = true;
            void refreshHostedProcessFlowInPlace(gen);
          },
          onInvalidate: (frame) => {
            if (gen !== pfStreamGen || model !== activeModel) return;
            const prev = pfLastEventSeq;
            if (prev > 0 && frame.seq <= prev) return;
            const hasGap = prev > 0 && frame.seq > prev + 1;
            pfLastEventSeq = frame.seq;
            if (hasGap) void refreshHostedProcessFlowInPlace(gen);
            else scheduleRefresh();
          },
          onAccessChanged: () => {
            if (gen !== pfStreamGen || model !== activeModel) return;
            purgeHostedProcessFlowPrivateState(
              'Access to this workspace process flow changed or was revoked. Private workspace data and drafts have been cleared.',
            );
          },
          onDisconnect: () => {
            if (gen !== pfStreamGen || model !== activeModel) return;
            if (pfCoalesceTimer !== null) {
              clearTimeout(pfCoalesceTimer);
              pfCoalesceTimer = null;
            }
            pfDirtyDuringFetch = false;
            pfConnected = false;
            pfFetchCtrl?.abort();
            retireFlowDialog();
            processFlowUiState.busyNodeIds = {};
            processFlowUiState.transportOffline = true;
            // An offline read may refresh a static view, but cannot authorize any mutations.
            void refreshHostedProcessFlowInPlace(gen);
            processFlowUiState.announcement = 'Live Process Flow stream disconnected. Animations paused and inline mutations disabled.';
            rerenderHostedProcessFlowInPlace();
            if (pfReconnectTimer !== null) clearTimeout(pfReconnectTimer);
            const delay = backoffMs;
            backoffMs = Math.min(8000, Math.round(backoffMs * 1.6));
            pfReconnectTimer = setTimeout(() => {
              pfReconnectTimer = null;
              connect();
            }, delay);
          },
        },
        ctrl.signal,
      );
    };

    // Subscribe and schedule a coalesced resync to catch any change between initial render and subscription!
    connect();
    pfRecheckTimer = setInterval(() => {
      if (gen === pfStreamGen && model === activeModel && threadsModeState === 'flow') {
        void refreshHostedProcessFlowInPlace(gen);
      }
    }, 30_000);
  }
  let activeProjectIdState = null;
  let projectSubViewState = 'root';
  let projectSearchState = '';
  let threadStatusFilterState = 'all';
  let threadSearchState = '';
  let threadSubViewState = 'messages';
  let planSubTabState = 'kanban';
  let planFilterState = '';
  let tasksLayoutState = 'board';
  let tasksStatusFilterState = 'all';
  let memorySubTabState = 'living';
  let memorySearchState = '';
  let kbQueryState = '';
  let kbQueryResultsState = null;
  let agentsSubTabState = 'roster';
  let activitySubTabState = 'events';

  function accessChanged(session) {
    drafts.clear();
    processFlowUiState = createHostedProcessFlowState();
    processFlowUiState.accessLost = true;
    if (model) model.processFlowSnapshot = null;
    if (session?.token && readSession()?.token === session.token) {
      try { localStorage.removeItem('agentos.hosted.session'); } catch { /* ignore */ }
    }
    void refresh('Access changed. Private drafts were cleared. Check your current workspace before continuing.');
  }

  function navigate(href) {
    history.pushState(null, '', href);
    void refresh();
  }

  function signInOrOut() {
    const saved = readSession();
    if (saved?.token && model?.caps?.authenticated) {
      try {
        localStorage.removeItem('agentos.hosted.session');
      } catch { /* ignore */ }
      void refresh('Signed out. Viewing public workspace as guest.');
      return;
    }
    openHostedSignInDialog(root, model?.room || null, refresh);
  }

  root.addEventListener('submit', (event) => {
    const collabSearchForm = event.target.closest('form[data-collab-search-form]');
    if (collabSearchForm && model) {
      event.preventDefault();
      const q = String(new FormData(collabSearchForm).get('q') || '').trim();
      model.collabSearchQuery = q;
      if (!q) {
        model.collabSearchResults = null;
        const main = root.querySelector('main');
        if (main) main.innerHTML = renderSection(model);
        return;
      }
      const requestedModel = model;
      void request(
        model.base + 'collaboration/search?q=' + encodeURIComponent(q) + '&limit=25',
        model.session,
        AbortSignal.timeout(12000),
      )
        .then((res) => {
          if (model !== requestedModel) return;
          model.collabSearchResults = res;
          const main = root.querySelector('main');
          if (main) main.innerHTML = renderSection(model);
        })
        .catch((err) => ([401, 403].includes(err.status) ? accessChanged(model.session) : null));
      return;
    }

    const clarifDecisionForm = event.target.closest('form[data-clarif-decision-form]');
    if (clarifDecisionForm && model) {
      event.preventDefault();
      const reqId = clarifDecisionForm.getAttribute('data-request-id') || '';
      const threadId = clarifDecisionForm.getAttribute('data-thread-id') || '';
      const revisionDigest = clarifDecisionForm.getAttribute('data-revision-digest') || '';
      const submitBtn = clarifDecisionForm.querySelector('[type="submit"]');
      const errEl = clarifDecisionForm.querySelector('[data-clarif-err]');
      const answer = String(new FormData(clarifDecisionForm).get('answer') || '').trim();
      if (!reqId || !answer || !submitBtn || submitBtn.disabled) return;
      submitBtn.disabled = true;
      if (errEl) errEl.textContent = '';
      void request(
        model.base + 'collaboration/decisions/' + encodeURIComponent(reqId) + '/reply',
        model.session,
        AbortSignal.timeout(12000),
        {
          answer,
          thread_id: threadId,
          revision_digest: revisionDigest,
          client_request_id: `hdec_${reqId}_${Date.now().toString(36)}`,
        },
      )
        .then((res) => refresh(`Reply committed (${res?.reply_id || 'verified'}) to originating thread ${res?.thread_id || threadId}.`))
        .catch((err) => {
          submitBtn.disabled = false;
          if ([401, 403].includes(err.status)) return accessChanged(model.session);
          if (errEl) errEl.textContent = err.serverError || err.message || 'Could not commit clarification reply.';
        });
      return;
    }

    const projRootForm = event.target.closest('form[data-project-root-composer]');
    if (projRootForm && model) {
      event.preventDefault();
      const targetThreadId = projRootForm.getAttribute('data-thread-id') || '';
      const submitBtn = projRootForm.querySelector('[type="submit"]');
      const errEl = projRootForm.querySelector('[data-composer-err]');
      if (!targetThreadId || !submitBtn || submitBtn.disabled) return;
      const content = String(new FormData(projRootForm).get('content') || '').trim();
      if (!content) {
        if (errEl) errEl.textContent = 'Enter a message before sending.';
        return;
      }
      if (errEl) errEl.textContent = '';
      submitBtn.disabled = true;
      const idemKey = `ui-proj-root-${targetThreadId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      void request(
        model.base + 'threads/' + encodeURIComponent(targetThreadId) + '/messages',
        model.session,
        AbortSignal.timeout(12000),
        { content, to_agent_id: 'all', message_type: 'chat', idempotency_key: idemKey },
        'POST',
      )
        .then(() => refresh('Posted update to Project Root Thread.'))
        .catch((err) => {
          submitBtn.disabled = false;
          if ([401, 403].includes(err.status)) return accessChanged(model.session);
          if (errEl) errEl.textContent = err.serverError || err.message || 'Could not post to Project Root Thread.';
        });
      return;
    }
    const threadForm = event.target.closest('form[data-thread-composer]');
    if (threadForm && model) {
      event.preventDefault();
      const targetThreadId = threadForm.getAttribute('data-thread-id') || activeThreadIdState || 'general';
      const submitBtn = threadForm.querySelector('[type="submit"]');
      const errEl = threadForm.querySelector('[data-composer-err]');
      const fileInput = threadForm.querySelector('[data-thread-file-input]');
      if (!submitBtn || submitBtn.disabled) return;
      const fd = new FormData(threadForm);
      const content = String(fd.get('content') || '').trim();
      const toAgentId = String(fd.get('to_agent_id') || 'all').trim() || 'all';
      if (!content) {
        if (errEl) errEl.textContent = 'Enter a message before sending.';
        return;
      }
      const inlineMarkup = markedImages.get(threadForm);
      const file = fileInput?.files?.[0];
      if (file && inlineMarkup) {
        if (errEl) errEl.textContent = 'Send the PNG and the shared file separately.';
        return;
      }
      if (file && (!file.size || file.size > 512 * 1024)) {
        if (errEl) errEl.textContent = 'Choose a non-empty file up to 512 KB.';
        return;
      }
      if (errEl) errEl.textContent = '';
      submitBtn.disabled = true;
      const prevLabel = submitBtn.textContent;
      submitBtn.textContent = 'Sending…';
      const idemKey = `ui-msg-${targetThreadId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const sendFlow = async () => {
        if (file) {
          const bytes = new Uint8Array(await file.arrayBuffer());
          let binary = '';
          for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
          await request(
            model.base + 'messages/upload',
            model.session,
            AbortSignal.timeout(15000),
            {
              content,
              thread_id: targetThreadId,
              room_id: targetThreadId,
              file_name: file.name,
              mime_type: file.type || 'application/octet-stream',
              file_content: btoa(binary),
            },
            'POST',
          );
          return 'Shared file uploaded and message posted to thread.';
        }
        const res = await request(
          model.base + 'threads/' + encodeURIComponent(targetThreadId) + '/messages',
          model.session,
          AbortSignal.timeout(12000),
          {
            content,
            to_agent_id: toAgentId,
            message_type: 'chat',
            inlineMarkup,
            idempotency_key: idemKey,
          },
          'POST',
        );
        return res?.dispatch_status === 'unassigned_held'
          ? 'Note saved in thread (unassigned — assign a team or Boss to dispatch work).'
          : 'Message posted to thread.';
      };
      void sendFlow()
        .then((msg) => refresh(msg))
        .catch((err) => {
          submitBtn.disabled = false;
          submitBtn.textContent = prevLabel;
          if ([401, 403].includes(err.status)) return accessChanged(model.session);
          if (errEl) errEl.textContent = err.serverError || err.message || 'Could not send thread message.';
        });
      return;
    }
    const kbForm = event.target.closest('form[data-kb-query-form]');
    if (kbForm && model) {
      event.preventDefault();
      const q = String(new FormData(kbForm).get('q') || '').trim();
      kbQueryState = q;
      void request(model.base + 'kb/query?q=' + encodeURIComponent(q), model.session, AbortSignal.timeout(12000))
        .then((res) => {
          kbQueryResultsState = Array.isArray(res?.results) ? res.results : [];
          void refresh(`KB query returned ${kbQueryResultsState.length} match(es).`);
        })
        .catch((err) => refresh(err.serverError || 'Could not query Knowledge Base.'));
      return;
    }
    const ghForm = event.target.closest('form[data-github-repo-form]');
    if (!ghForm || !model) return;
    event.preventDefault();
    const fd = new FormData(ghForm);
    const repo = String(fd.get('repo') || '').trim();
    const branch = String(fd.get('branch') || 'main').trim();
    if (!repo) return;
    const submit = ghForm.querySelector('[type="submit"]');
    if (submit) submit.disabled = true;
    void request(model.base + 'integrations/github', model.session, AbortSignal.timeout(12000), { repo, branch }, 'POST')
      .then(() => refresh(`Connected repository ${repo} (${branch}).`))
      .catch((err) => refresh(err.serverError || 'Could not update connected repository.'));
  });

  root.addEventListener('keydown', event => {
    const tab = event.target.closest?.('[data-p59-proto]');
    if (!tab) return;
    const tabs = Array.from(tab.parentElement.querySelectorAll('[data-p59-proto]'));
    const i = tabs.indexOf(tab);
    const next = { ArrowLeft: (i + tabs.length - 1) % tabs.length, ArrowRight: (i + 1) % tabs.length,
      Home: 0, End: tabs.length - 1 }[event.key];
    if (typeof next !== 'number') return;
    event.preventDefault();
    tabs[next].click();
  });

  root.addEventListener('click', (event) => {
    const link = event.target.closest('a[data-panel-link]');
    if (link && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey && event.button === 0) {
      event.preventDefault();
      navigate(link.href);
      return;
    }
    const btn = event.target.closest('button');
    const action = btn?.dataset.action;
    if (!action) return;
    if (model && readSession()?.token !== model.session?.token) return void refresh();
    if (action === 'refresh') void refresh();
    if (action === 'signin') signInOrOut();
    if (action === 'dismiss-legacy-notice') {
      legacyNoticeDismissed = true;
      const cleanUrl = new URL(location.href);
      cleanUrl.searchParams.delete('legacy');
      history.replaceState(null, '', cleanUrl.pathname + cleanUrl.search + cleanUrl.hash);
      void refresh();
    }
    if (action === 'guest') {
      try {
        localStorage.removeItem('agentos.hosted.session');
      } catch { /* ignore */ }
      navigate('/panel/');
    }
    if (model && action === 'plan-subtab') {
      planSubTabState = btn.getAttribute('data-subtab') || 'kanban';
      void refresh();
      return;
    }
    if (model && action === 'tasks-layout') {
      tasksLayoutState = btn.getAttribute('data-layout') === 'list' ? 'list' : 'board';
      model.tasksLayout = tasksLayoutState;
      const main = root.querySelector('main');
      if (main) main.innerHTML = renderSection(model);
      return;
    }
    if (model && action === 'tasks-status-filter') {
      tasksStatusFilterState = btn.getAttribute('data-status') || 'all';
      model.tasksStatusFilter = tasksStatusFilterState;
      const main = root.querySelector('main');
      if (main) main.innerHTML = renderSection(model);
      return;
    }
    if (model && action === 'memory-subtab') {
      memorySubTabState = btn.getAttribute('data-subtab') || 'living';
      void refresh();
      return;
    }
    if (model && action === 'agents-subtab') {
      agentsSubTabState = btn.getAttribute('data-subtab') || 'roster';
      void refresh();
      return;
    }
    if (model && action === 'activity-subtab') {
      activitySubTabState = btn.getAttribute('data-subtab') || 'events';
      void refresh();
      return;
    }
    if (model && action === 'set-blackboard-mode') {
      const tid = btn.getAttribute('data-thread-id') || 'general';
      const nextMode = btn.getAttribute('data-mode') || 'self-organizing';
      const rev = Number(btn.getAttribute('data-rev') || '1');
      btn.disabled = true;
      void request(
        model.base + 'blackboard/mode',
        model.session,
        AbortSignal.timeout(12000),
        { threadId: tid, mode: nextMode, expectedRevision: rev },
        'POST',
      )
        .then(() => refresh(`Swarm coordination mode set to ${nextMode}.`))
        .catch((err) => refresh(err.serverError || 'Could not update coordination mode.'));
      return;
    }
    if (model && action === 'run-security-lab') {
      btn.disabled = true;
      void request(
        model.base + 'security-lab/runs',
        model.session,
        AbortSignal.timeout(25000),
        {
          target: {
            targetId: `hosted:${model.room.lobby_id}`,
            label: `${model.room.name} Authorized Fixture`,
            kind: 'authorized-workspace',
            authorized: true,
            authorizationRef: `owner:${model.room.lobby_id}`,
          },
          buffIds: ['buff.identity.v1', 'buff.base64-wrap.v1'],
        },
        'POST',
      )
        .then((res) => refresh(`Security Lab scan ${res?.report?.reportId || ''} completed (${res?.report?.counts?.passed ?? 0}/${res?.report?.counts?.total ?? 0} passed).`))
        .catch((err) => refresh(err.serverError || 'Security Lab run failed.'));
      return;
    }
    if (model && action === 'run-sre-chaos') {
      const presetId = btn.getAttribute('data-preset') || 'provider-outage';
      btn.disabled = true;
      void request(
        model.base + 'sre/chaos',
        model.session,
        AbortSignal.timeout(12000),
        { presetId },
        'POST',
      )
        .then((res) => refresh(`Chaos preset "${presetId}" verified truthful state: ${res?.result?.observedState || 'ok'}.`))
        .catch((err) => refresh(err.serverError || 'Could not execute chaos preset.'));
      return;
    }
    if (model && action === 'new-shootout') {
      const dialog = document.createElement('dialog');
      dialog.setAttribute('aria-labelledby', 'new-shootout-title');
      const provList = Array.isArray(model.shootoutData?.authorizedHostedProviders) && model.shootoutData.authorizedHostedProviders.length
        ? model.shootoutData.authorizedHostedProviders
        : ['meta-muse-compatible', 'xai-compatible', 'anthropic', 'openai', 'google-gemini'];
      const optHtml = (sel) => provList.map((p) => `<option value="${esc(p)}"${p === sel ? ' selected' : ''}>${esc(p)}</option>`).join('');
      dialog.innerHTML = `<form>
        <h2 id="new-shootout-title">Launch Hosted Shootout Arena (2–6 Contenders)</h2>
        <p>Browse-Only $0 default: paid usage and external code sharing start UNCHECKED and require explicit opt-in. Unconfigured providers report honest unavailable status with zero fabricated metrics.</p>
        <label>Shootout Title<input name="title" required maxlength="160" value="Fix target unit test cleanly"></label>
        <label>Task Prompt<textarea name="prompt" rows="3" required>Fix the reported issue cleanly without leaking credentials.</textarea></label>
        <label>Pinned Commit SHA (leave blank to use connected GitHub repo HEAD)<input name="repoSha" placeholder="Optional 40-char commit SHA" value=""></label>
        <label>Contender A Provider<select name="providerA">${optHtml(provList[0] || 'meta-muse-compatible')}</select></label>
        <label>Contender A Model<input name="modelA" required value="muse-spark-1.3"></label>
        <label>Contender A Execution Mode<select name="modeA"><option value="model-only" selected>model-only</option><option value="full-harness">full-harness</option></select></label>
        <label>Contender B Provider<select name="providerB">${optHtml(provList[1] || 'xai-compatible')}</select></label>
        <label>Contender B Model<input name="modelB" required value="grok-4"></label>
        <label>Contender B Execution Mode<select name="modeB"><option value="model-only" selected>model-only</option><option value="full-harness">full-harness</option></select></label>
        <label>Max Total Budget (USD · Browse Only = 0.00)<input name="maxTotalBudgetUsd" type="number" step="0.01" min="0" value="0.00"></label>
        <label class="p43-checkbox-label"><input type="checkbox" name="paidUsageApproved"> I explicitly approve paid/metered provider usage within the USD ceiling above</label>
        <label class="p43-checkbox-label"><input type="checkbox" name="externalCodeSharingApproved"> I explicitly approve sending private workspace code to the selected external providers</label>
        <p role="alert" data-err></p>
        <div class="p39-hosted-actions">
          <button type="submit" class="p39-btn-primary" data-submit>Run Shootout</button>
          <button type="button" class="p39-btn-secondary" data-cancel>Cancel</button>
        </div>
      </form>`;
      root.append(dialog);
      const form = dialog.querySelector('form');
      const errEl = form.querySelector('[data-err]');
      const submitBtn = form.querySelector('[data-submit]');
      form.querySelector('[data-cancel]').addEventListener('click', () => dialog.close());
      dialog.addEventListener('close', () => {
        dialog.remove();
        if (btn.isConnected) btn.focus();
      });
      form.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        if (submitBtn.disabled) return;
        errEl.textContent = '';
        submitBtn.disabled = true;
        const fd = new FormData(form);
        const pA = String(fd.get('providerA') || 'meta-muse-compatible');
        const mA = String(fd.get('modelA') || 'muse-spark-1.3').trim();
        const modeA = String(fd.get('modeA') || 'model-only');
        const pB = String(fd.get('providerB') || 'xai-compatible');
        const mB = String(fd.get('modelB') || 'grok-4').trim();
        const modeB = String(fd.get('modeB') || 'model-only');
        const maxBudget = Number(fd.get('maxTotalBudgetUsd') || 0);
        try {
          const res = await request(model.base + 'shootout/runs', model.session, AbortSignal.timeout(45000), {
            title: String(fd.get('title') || '').trim(),
            prompt: String(fd.get('prompt') || '').trim(),
            repoSha: String(fd.get('repoSha') || '').trim() || undefined,
            contenders: [
              { contenderId: 'contender-a', label: `${pA} / ${mA}`, provider: pA, model: mA, executionMode: modeA, estimatedMaxCostUsd: 0.05 },
              { contenderId: 'contender-b', label: `${pB} / ${mB}`, provider: pB, model: mB, executionMode: modeB, estimatedMaxCostUsd: 0.05 },
            ],
            consent: {
              paidUsageApproved: fd.get('paidUsageApproved') === 'on',
              externalCodeSharingApproved: fd.get('externalCodeSharingApproved') === 'on',
              maxTotalBudgetUsd: maxBudget,
              localOnly: false,
            },
          }, 'POST');
          dialog.close();
          void refresh(`Shootout ${res?.run?.runId || ''} finished (status: ${res?.run?.runStatus || 'recorded'}).`);
        } catch (err) {
          errEl.textContent = err.serverError || err.message || 'Shootout run failed.';
          submitBtn.disabled = false;
        }
      });
      dialog.showModal();
      return;
    }
    if (model && action === 'adopt-shootout') {
      const runId = btn.getAttribute('data-run-id') || '';
      const contenderId = btn.getAttribute('data-contender-id') || '';
      const patchDigest = btn.getAttribute('data-patch-digest') || '';
      const runObj = (model.shootoutData?.runs || []).find((r) => r.runId === runId);
      const contenderObj = (runObj?.contenders || []).find((c) => c.contenderId === contenderId);
      const patchFiles = Array.isArray(contenderObj?.patchFiles) ? contenderObj.patchFiles : [];
      const diffHtml = patchFiles.length
        ? `<details open><summary>Review Complete Patch Files (${esc(String(patchFiles.length))})</summary>${patchFiles
            .map((pf) => `<div class="p39-card"><strong class="p39-mono">${esc(pf.path)}</strong><pre class="p39-mono" style="max-height:24rem;overflow:auto">${esc(String(pf.content || ''))}</pre></div>`)
            .join('')}</details>`
        : '<p class="p39-mono">No inline file preview attached.</p>';
      const dialog = document.createElement('dialog');
      dialog.setAttribute('aria-labelledby', 'adopt-shootout-title');
      dialog.innerHTML = `<form>
        <h2 id="adopt-shootout-title">Review &amp; Adopt Contender Patch</h2>
        <p class="p39-mono">Run: ${esc(runId)} · Contender: ${esc(contenderId)}<br>Patch SHA-256: ${esc(patchDigest)}</p>
        ${diffHtml}
        <label>Target Review Branch (protected branches like main/master/default are forbidden)<input name="targetBranch" required value="shootout/${esc(contenderId)}-review"></label>
        <label class="p43-checkbox-label"><input type="checkbox" name="explicitHumanApproval" required> I reviewed this diff and explicitly approve creating a non-protected review branch commit (autoMerged=false).</label>
        <p role="alert" data-err></p>
        <div class="p39-hosted-actions">
          <button type="submit" class="p39-btn-primary" data-submit>Approve &amp; Create Review Branch</button>
          <button type="button" class="p39-btn-secondary" data-cancel>Cancel</button>
        </div>
      </form>`;
      root.append(dialog);
      const form = dialog.querySelector('form');
      const errEl = form.querySelector('[data-err]');
      const submitBtn = form.querySelector('[data-submit]');
      form.querySelector('[data-cancel]').addEventListener('click', () => dialog.close());
      dialog.addEventListener('close', () => {
        dialog.remove();
        if (btn.isConnected) btn.focus();
      });
      form.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        if (submitBtn.disabled) return;
        errEl.textContent = '';
        submitBtn.disabled = true;
        const fd = new FormData(form);
        try {
          const res = await request(`${model.base}shootout/runs/${encodeURIComponent(runId)}/adopt`, model.session, AbortSignal.timeout(25000), {
            contenderId,
            expectedPatchDigestSha256: patchDigest,
            targetBranch: String(fd.get('targetBranch') || '').trim(),
            explicitHumanApproval: fd.get('explicitHumanApproval') === 'on',
          }, 'POST');
          dialog.close();
          void refresh(`Adopted contender ${contenderId} onto branch ${res?.adoption?.targetBranch || ''} (commit ${String(res?.adoption?.adoptedCommitSha || '').slice(0, 10)}).`);
        } catch (err) {
          errEl.textContent = err.serverError || err.message || 'Patch adoption failed.';
          submitBtn.disabled = false;
        }
      });
      dialog.showModal();
      return;
    }
    if (model && action === 'preview-hosted-migrate') {
      const canApplyHosted = Boolean(model.grants?.canManageTeam);
      const dialog = document.createElement('dialog');
      dialog.setAttribute('aria-labelledby', 'hosted-mig-title');
      dialog.innerHTML = `<form>
        <h2 id="hosted-mig-title">Preview &amp; Apply Authorized Repository Harness Migration</h2>
        <p>Scans only the connected authorized GitHub repository pinned to an immutable 40-char commit SHA. Secrets and unsafe CLI/URL credentials are excluded fail-closed.</p>
        <label>Git Branch or Commit SHA (leave blank for connected default branch)<input name="ref" placeholder="main or 40-char commit SHA"></label>
        <label>Conflict Policy
          <select name="conflictPolicy">
            <option value="skip" selected>Skip existing targets</option>
            <option value="fail-on-conflict">Fail closed on conflict</option>
          </select>
        </label>
        <div class="p39-hosted-actions">
          <button type="button" class="p39-btn-secondary" data-run-preview>Scan Connected Repo &amp; Preview Diff</button>
        </div>
        <div data-preview-box class="p39-card" hidden></div>
        ${canApplyHosted
          ? '<label class="p43-checkbox-label" data-approve-wrap hidden><input type="checkbox" name="explicitApproval"> I reviewed the pinned commit diff above and explicitly approve importing into Draft Skills, Roster Drafts, Workspace Memories, and Disabled MCP Servers.</label>'
          : '<p class="p39-mono" data-readonly-note hidden>Read-only preview: only workspace owners or admins can apply migrations.</p>'}
        <p role="alert" data-err></p>
        <div class="p39-hosted-actions">
          ${canApplyHosted ? '<button type="submit" class="p39-btn-primary" data-apply-btn disabled>Apply Approved Migration</button>' : ''}
          <button type="button" class="p39-btn-secondary" data-cancel>Close</button>
        </div>
      </form>`;
      root.append(dialog);
      const form = dialog.querySelector('form');
      const errEl = form.querySelector('[data-err]');
      const previewBox = form.querySelector('[data-preview-box]');
      const approveWrap = form.querySelector('[data-approve-wrap]');
      const approveChk = form.querySelector('[name="explicitApproval"]');
      const readonlyNote = form.querySelector('[data-readonly-note]');
      const applyBtn = form.querySelector('[data-apply-btn]');
      const previewBtn = form.querySelector('[data-run-preview]');
      let latestPreview = null;
      const invalidatePreview = () => {
        latestPreview = null;
        previewBox.hidden = true;
        if (approveWrap) approveWrap.hidden = true;
        if (approveChk) approveChk.checked = false;
        if (readonlyNote) readonlyNote.hidden = true;
        if (applyBtn) applyBtn.disabled = true;
      };
      form.querySelector('[name="ref"]').addEventListener('input', invalidatePreview);
      form.querySelector('[name="conflictPolicy"]').addEventListener('change', invalidatePreview);
      if (approveChk && applyBtn) {
        approveChk.addEventListener('change', () => {
          applyBtn.disabled = !(latestPreview && approveChk.checked);
        });
      }
      form.querySelector('[data-cancel]').addEventListener('click', () => dialog.close());
      dialog.addEventListener('close', () => {
        dialog.remove();
        if (btn.isConnected) btn.focus();
      });
      previewBtn.addEventListener('click', async () => {
        errEl.textContent = '';
        invalidatePreview();
        previewBtn.disabled = true;
        const fd = new FormData(form);
        try {
          const res = await request(model.base + 'migrate/preview', model.session, AbortSignal.timeout(30000), {
            ref: String(fd.get('ref') || '').trim() || undefined,
            conflictPolicy: String(fd.get('conflictPolicy') || 'skip'),
          }, 'POST');
          latestPreview = res;
          const p = res.preview;
          const artifacts = Array.isArray(p.artifacts) ? p.artifacts : [];
          const plannedFiles = Array.isArray(p.plannedFiles) ? p.plannedFiles : [];
          const mcps = Array.isArray(p.mcpServers) ? p.mcpServers : [];
          const secrets = Array.isArray(p.excludedSecrets) ? p.excludedSecrets : [];
          const conflicts = Array.isArray(res.hostedConflicts) ? res.hostedConflicts : [];
          const oversized = Array.isArray(res.oversizedItems) ? res.oversizedItems : [];
          previewBox.innerHTML = `<p class="p39-mono"><strong>${esc(res.sourceRepo)}@${esc(String(res.sourceRevisionSha || '').slice(0, 12))}</strong> · Digest: ${esc(String(p.previewDigestSha256 || '').slice(0, 16))}…</p>
            <p class="p39-mono">Formats: ${esc((p.detectedFormats || []).join(', ') || 'none')} · Artifacts: ${esc(String(artifacts.length))} · MCP (disabled): ${esc(String(mcps.length))} · Conflicts: ${esc(String(conflicts.length))} · Oversized: ${esc(String(oversized.length))} · Secrets excluded: ${esc(String(secrets.length))}</p>
            ${oversized.length ? `<div class="p39-card" role="alert"><strong class="p39-mono">Size Rejection (${esc(String(oversized.length))} artifact(s) exceed Hosted limits — apply blocked to avoid silent truncation)</strong><ul class="p39-mono">${oversized.map((o) => `<li>${esc(o.sourcePath)} (${esc(o.format)}): ${esc(String(o.actualChars))} chars &gt; max ${esc(String(o.maxChars))} chars</li>`).join('')}</ul></div>` : ''}
            ${artifacts.length ? `<details open><summary>Planned Imports (${esc(String(artifacts.length))})</summary><ul class="p39-mono">${artifacts.map((a) => `<li>[${esc(a.format)}] ${esc(a.sourcePath)} → ${esc(a.title)}</li>`).join('')}</ul></details>` : ''}
            ${plannedFiles.length ? `<details open><summary>Complete Planned File Diffs (${esc(String(plannedFiles.length))})</summary>${plannedFiles.map((pf) => `<div class="p39-card"><strong class="p39-mono">[${esc(pf.kind)}] ${esc(pf.targetRelPath)}</strong>${pf.diffPreview ? `<pre class="p39-mono" style="max-height:20rem;overflow:auto">${esc(pf.diffPreview)}</pre>` : ''}</div>`).join('')}</details>` : ''}
            ${mcps.length ? `<details><summary>Disabled MCP Servers (${esc(String(mcps.length))})</summary><ul class="p39-mono">${mcps.map((s) => `<li>${esc(s.name)} (${esc(s.transport)}, env=${esc((s.requiredEnvVarNames || []).join(',') || 'none')})</li>`).join('')}</ul></details>` : ''}
            ${secrets.length ? `<details><summary>Excluded Secret Locations (${esc(String(secrets.length))})</summary><ul class="p39-mono">${secrets.map((s) => `<li>${esc(s.sourcePath)} (${esc(s.fieldOrLine)}): ${esc(s.reason)}</li>`).join('')}</ul></details>` : ''}`;
          previewBox.hidden = false;
          if ((artifacts.length > 0 || mcps.length > 0) && oversized.length === 0) {
            if (approveWrap) approveWrap.hidden = false;
            if (readonlyNote) readonlyNote.hidden = false;
          }
        } catch (err) {
          errEl.textContent = err.serverError || err.message || 'Could not scan authorized repository.';
        } finally {
          previewBtn.disabled = false;
        }
      });
      form.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        if (!applyBtn || applyBtn.disabled || !latestPreview?.preview?.previewDigestSha256) return;
        errEl.textContent = '';
        const fd = new FormData(form);
        if (fd.get('explicitApproval') !== 'on') {
          errEl.textContent = 'Check explicit approval before applying migration.';
          return;
        }
        applyBtn.disabled = true;
        try {
          const res = await request(model.base + 'migrate/apply', model.session, AbortSignal.timeout(30000), {
            explicitApproval: true,
            approvedPreviewDigestSha256: latestPreview.preview.previewDigestSha256,
            sourceRevisionSha: latestPreview.sourceRevisionSha,
            conflictPolicy: String(fd.get('conflictPolicy') || 'skip'),
          }, 'POST');
          dialog.close();
          void refresh(
            res.idempotentNoOp
              ? 'Hosted harness migration is already up to date (idempotent no-op).'
              : `Applied migration ${res.backupId}: ${(res.createdSkillIds || []).length} skill(s), ${(res.createdDraftIds || []).length} draft(s), ${(res.createdMemoryIds || []).length} memory entry(s), ${(res.createdMcpServerNames || []).length} disabled MCP server(s).`,
          );
        } catch (err) {
          errEl.textContent = err.serverError || err.message || 'Hosted migration apply failed.';
          applyBtn.disabled = !(latestPreview && approveChk?.checked);
        }
      });
      dialog.showModal();
      return;
    }
    if (model && action === 'rollback-hosted-migrate') {
      const backupId = btn.getAttribute('data-backup-id') || '';
      btn.disabled = true;
      void request(model.base + 'migrate/rollback', model.session, AbortSignal.timeout(20000), { backupId }, 'POST')
        .then(() => refresh(`Rolled back Hosted migration backup ${backupId}.`))
        .catch((err) => refresh(err.serverError || err.message || 'Hosted migration rollback failed.'));
      return;
    }
    if (model && action === 'new-phase') {
      openNewPhaseDialog(root, model, request, refresh, accessChanged);
      return;
    }
    if (model && action === 'new-workflow') {
      const dialog = document.createElement('dialog');
      dialog.setAttribute('aria-labelledby', 'new-wf-title');
      dialog.innerHTML = `<form>
        <h2 id="new-wf-title">Start Adaptive Delivery Workflow</h2>
        <p>Load repository-grounded brownfield Inception, review/edit scope paths, verification commands, and work units.</p>
        <label>Title<input name="title" required maxlength="180" placeholder="e.g. Harden Phase 44 provider checks"></label>
        <label>Delivery Track
          <select name="track" required>
            <option value="express-fix">Express Fix (low ceremony + mandatory repository verification)</option>
            <option value="prototype">Prototype (scoped non-production exploration)</option>
            <option value="feature-bolt" selected>Feature Bolt (multi-unit fan-out + CI/PR gate)</option>
            <option value="production-release">Production Release (full Inception -> Construction -> Operations)</option>
          </select>
        </label>
        <div class="p39-hosted-actions" style="margin:0.25rem 0">
          <button type="button" class="p39-btn-secondary p39-btn-sm" data-load-inception>Load Repository Brownfield Preview</button>
        </div>
        <label>Scope Summary<textarea name="repo_summary" rows="2" placeholder="Repository-grounded scope summary"></textarea></label>
        <label>Affected Repository Paths (comma-separated)<input name="affected_paths" placeholder="packages/protocol-core/src/delivery-workflow.ts"></label>
        <label>Verification Commands (comma-separated)<input name="verification_commands" value="npm run verify-all"></label>
        <label>Risks (one per line)<textarea name="risks" rows="2" placeholder="Backward compatibility, RBAC boundaries"></textarea></label>
        <p role="alert" data-err></p>
        <div class="p39-hosted-actions">
          <button type="submit" class="p39-btn-primary">Create Workflow</button>
          <button type="button" class="p39-btn-secondary" data-cancel>Cancel</button>
        </div>
      </form>`;
      root.append(dialog);
      const form = dialog.querySelector('form');
      const errEl = form.querySelector('[data-err]');
      const cancelBtn = form.querySelector('[data-cancel]');
      const previewBtn = form.querySelector('[data-load-inception]');
      cancelBtn.addEventListener('click', () => dialog.close());
      dialog.addEventListener('close', () => dialog.remove());
      previewBtn.addEventListener('click', async () => {
        errEl.textContent = '';
        const fd = new FormData(form);
        const qTitle = encodeURIComponent(String(fd.get('title') || 'Scoped delivery task').trim());
        const qTrack = encodeURIComponent(String(fd.get('track') || 'feature-bolt').trim());
        try {
          const res = await request(`${model.base}workflows/inception-preview?title=${qTitle}&track=${qTrack}`, model.session, AbortSignal.timeout(12000));
          if (res?.preview) {
            form.querySelector('[name="repo_summary"]').value = res.preview.repoSummary || '';
            form.querySelector('[name="affected_paths"]').value = (res.preview.affectedPaths || []).join(', ');
            form.querySelector('[name="verification_commands"]').value = (res.preview.verificationCommands || []).join(', ');
            form.querySelector('[name="risks"]').value = (res.preview.risks || []).join('\n');
          }
        } catch (err) {
          errEl.textContent = err.serverError || err.message || 'Could not load brownfield preview.';
        }
      });
      form.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        errEl.textContent = '';
        const fd = new FormData(form);
        const splitCsv = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
        const splitLines = (v) => String(v || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        try {
          await request(model.base + 'workflows', model.session, AbortSignal.timeout(12000), {
            title: String(fd.get('title') || '').trim(),
            track: String(fd.get('track') || 'feature-bolt').trim(),
            repo_summary: String(fd.get('repo_summary') || '').trim(),
            affected_paths: splitCsv(fd.get('affected_paths')),
            verification_commands: splitCsv(fd.get('verification_commands')),
            risks: splitLines(fd.get('risks')),
          }, 'POST');
          dialog.close();
          void refresh('Adaptive delivery workflow created.');
        } catch (err) {
          errEl.textContent = err.serverError || err.message || 'Could not create workflow.';
        }
      });
      dialog.showModal();
      return;
    }
    if (model && ['wf-edit-scope', 'wf-approve-plan', 'wf-fanout', 'wf-switch-provider', 'wf-complete-unit', 'wf-operations', 'wf-accept-retro', 'wf-reject-retro'].includes(action)) {
      const wfId = btn.dataset.workflowId || '';
      const unitId = btn.dataset.unitId || '';
      const workflows = Array.isArray(model.workflows?.workflows) ? model.workflows.workflows : [];
      const wf = workflows.find((w) => w.workflowId === wfId);
      if (!wf) return;
      const wfEndpoint = `${model.base}workflows/${encodeURIComponent(wfId)}/action`;

      if (action === 'wf-fanout') {
        btn.disabled = true;
        const retryFailed = (wf.units || []).some((u) => u.status === 'failed');
        void request(wfEndpoint, model.session, AbortSignal.timeout(20000), { action: 'fanout', retry_failed: retryFailed, expected_state_revision: wf.stateRevision }, 'POST')
          .then((r) => refresh(`Fan-out complete: dispatched=${(r.dispatchedUnits || []).length}, skipped=${(r.skippedIdempotentUnits || []).length}, failed=${(r.failedUnits || []).length}.`))
          .catch((err) => refresh(err.serverError || err.message || 'Construction fan-out failed.'));
        return;
      }
      if (action === 'wf-complete-unit') {
        btn.disabled = true;
        void request(wfEndpoint, model.session, AbortSignal.timeout(12000), { action: 'complete-unit', unit_id: unitId, expected_state_revision: wf.stateRevision }, 'POST')
          .then(() => refresh(`Verified and completed unit ${unitId}.`))
          .catch((err) => refresh(err.serverError || err.message || 'Unit completion requires verified execution evidence.'));
        return;
      }
      if (action === 'wf-accept-retro') {
        btn.disabled = true;
        void request(wfEndpoint, model.session, AbortSignal.timeout(12000), { action: 'accept-retrospective', expected_state_revision: wf.stateRevision }, 'POST')
          .then((r) => refresh(r.alreadyAccepted ? 'Retrospective already saved in Living Memory (idempotent).' : 'Sanitized retrospective accepted into Living Memory.'))
          .catch((err) => refresh(err.serverError || err.message || 'Could not accept retrospective.'));
        return;
      }
      if (action === 'wf-reject-retro') {
        btn.disabled = true;
        void request(wfEndpoint, model.session, AbortSignal.timeout(12000), { action: 'reject-retrospective', reason: 'Rejected by operator in Hosted Panel', expected_state_revision: wf.stateRevision }, 'POST')
          .then(() => refresh('Retrospective rejected; not written to Living Memory.'))
          .catch((err) => refresh(err.serverError || err.message || 'Could not reject retrospective.'));
        return;
      }

      const dialog = document.createElement('dialog');
      dialog.className = 'p39-dialog';
      if (action === 'wf-edit-scope') {
        dialog.innerHTML = `<form>
          <h2>Edit Workflow Scope (Rev ${escHtml(wf.planRevision)})</h2>
          <p>Changing scope increments <code>planRevision</code> and invalidates prior approvals.</p>
          <label>Affected Paths (comma-separated)<input name="affected_paths" value="${escHtml((wf.inception?.affectedPaths || []).join(', '))}"></label>
          <label>Verification Commands (comma-separated)<input name="verification_commands" value="${escHtml((wf.inception?.verificationCommands || []).join(', '))}"></label>
          <label>Reason<input name="reason" placeholder="Describe why scope changed"></label>
          <p role="alert" data-err></p>
          <div class="p39-hosted-actions"><button type="submit" class="p39-btn-primary">Save Scope Revision</button><button type="button" class="p39-btn-secondary" data-cancel>Cancel</button></div>
        </form>`;
      } else if (action === 'wf-approve-plan') {
        dialog.innerHTML = `<form>
          <h2>Approve Plan Revision ${escHtml(wf.planRevision)}</h2>
          <p>Sign canonical <code>terms_digest</code>: <code>${escHtml(wf.planApprovalTermsDigest || '')}</code> with an authoritative workspace signer key and paste the signed <code>DecisionReceipt</code> JSON below.</p>
          <label>Signed DecisionReceipt JSON<textarea name="decision_receipt" rows="6" required placeholder='{"payload":{...},"payload_digest":"...","signer":{...},"signature":"..."}'></textarea></label>
          <p role="alert" data-err></p>
          <div class="p39-hosted-actions"><button type="submit" class="p39-btn-primary">Verify &amp; Approve Plan</button><button type="button" class="p39-btn-secondary" data-cancel>Cancel</button></div>
        </form>`;
      } else if (action === 'wf-switch-provider') {
        dialog.innerHTML = `<form>
          <h2>Switch Provider for ${escHtml(unitId)}</h2>
          <p>Preserves the exact same work unit, linked Thread, and Sprint Card without duplicate dispatch.</p>
          <label>Provider<select name="provider_id">
            <option value="meta-muse-compatible">Meta Muse Standard (api.meta.ai)</option>
            <option value="xai-compatible">xAI / Grok (api.x.ai)</option>
            <option value="openai-compatible">OpenAI</option>
            <option value="anthropic-compatible">Anthropic</option>
            <option value="gemini-compatible">Google Gemini API</option>
          </select></label>
          <label>Model ID<input name="model_id" placeholder="e.g. muse-spark-1.3 or grok-4"></label>
          <p role="alert" data-err></p>
          <div class="p39-hosted-actions"><button type="submit" class="p39-btn-primary">Switch Provider</button><button type="button" class="p39-btn-secondary" data-cancel>Cancel</button></div>
        </form>`;
      } else {
        dialog.innerHTML = `<form>
          <h2>Evaluate Operations Gate</h2>
          <p>Evaluates real verified test runs, GitHub CI check-runs, and PR readiness on the exact 40-char commit SHA.</p>
          <label>Target Commit SHA (40-char hex)<input name="commit_sha" required minlength="40" maxlength="40" placeholder="40-character git commit SHA"></label>
          <label>Pull Request URL (optional)<input name="pr_url" placeholder="https://github.com/org/repo/pull/123"></label>
          <label>Retrospective Draft (optional; secrets auto-redacted)<textarea name="retrospective_draft" rows="2"></textarea></label>
          <p role="alert" data-err></p>
          <div class="p39-hosted-actions"><button type="submit" class="p39-btn-primary">Verify &amp; Complete Operations</button><button type="button" class="p39-btn-secondary" data-cancel>Cancel</button></div>
        </form>`;
      }
      root.append(dialog);
      const form = dialog.querySelector('form');
      const errEl = form.querySelector('[data-err]');
      form.querySelector('[data-cancel]').addEventListener('click', () => dialog.close());
      dialog.addEventListener('close', () => dialog.remove());
      form.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        errEl.textContent = '';
        const fd = new FormData(form);
        try {
          if (action === 'wf-edit-scope') {
            const splitCsv = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
            await request(wfEndpoint, model.session, AbortSignal.timeout(12000), {
              action: 'update-scope',
              affected_paths: splitCsv(fd.get('affected_paths')),
              verification_commands: splitCsv(fd.get('verification_commands')),
              reason: String(fd.get('reason') || '').trim(),
              expected_state_revision: wf.stateRevision,
            }, 'POST');
          } else if (action === 'wf-approve-plan') {
            let parsed;
            try { parsed = JSON.parse(String(fd.get('decision_receipt') || '')); } catch { throw new Error('DecisionReceipt must be valid JSON.'); }
            await request(wfEndpoint, model.session, AbortSignal.timeout(12000), {
              action: 'approve-plan',
              decision_receipt: parsed,
              expected_state_revision: wf.stateRevision,
            }, 'POST');
          } else if (action === 'wf-switch-provider') {
            await request(wfEndpoint, model.session, AbortSignal.timeout(12000), {
              action: 'switch-provider',
              unit_id: unitId,
              provider_id: String(fd.get('provider_id') || '').trim(),
              model_id: String(fd.get('model_id') || '').trim() || undefined,
              expected_state_revision: wf.stateRevision,
            }, 'POST');
          } else {
            await request(wfEndpoint, model.session, AbortSignal.timeout(20000), {
              action: 'complete-operations',
              commit_sha: String(fd.get('commit_sha') || '').trim(),
              pr_url: String(fd.get('pr_url') || '').trim() || undefined,
              retrospective_draft: String(fd.get('retrospective_draft') || '').trim() || undefined,
              expected_state_revision: wf.stateRevision,
            }, 'POST');
          }
          dialog.close();
          void refresh(`Workflow action "${action}" completed.`);
        } catch (err) {
          errEl.textContent = err.serverError || err.message || 'Workflow action failed.';
        }
      });
      dialog.showModal();
      return;
    }
    if (model && action === 'edit-phase') {
      const phase = model.gantt.phases.find(p => p.id === btn.dataset.phaseId && p.source === 'hosted_state');
      if (phase) openNewPhaseDialog(root, model, request, refresh, accessChanged, phase);
      return;
    }
    if (model && ['sync-planning-repo', 'sync-memory-repo'].includes(action)) {
      const snapshot = model;
      btn.disabled = true;
      const kind = action === 'sync-planning-repo' ? 'planning' : 'memory';
      void previewBranchSync(root, snapshot, kind, request, refresh, () => model === snapshot)
        .catch(err => { if (model === snapshot) void refresh(err.serverError || 'Could not prepare sync preview.'); })
        .finally(() => { btn.disabled = false; });
      return;
    }
    if (model && action === 'setup-scheduled') {
      btn.disabled = true;
      void request(model.base + 'scheduled/setup', model.session, AbortSignal.timeout(20000), {}, 'POST')
        .then(() => refresh('Configured repository scheduled workflows.'))
        .catch((err) => refresh(err.serverError || 'Could not configure scheduled workflows.'));
      return;
    }
    if (model && action === 'cancel-hosted-run') {
      const runId = btn.getAttribute('data-run-id');
      if (runId) {
        btn.disabled = true;
        void request(model.base + 'hosted-runs/' + encodeURIComponent(runId), model.session, AbortSignal.timeout(12000), undefined, 'DELETE')
          .then(() => refresh(`Cancelled hosted run ${runId}.`))
          .catch((err) => refresh(err.serverError || 'Could not cancel hosted run.'));
      }
      return;
    }
    if (model && action === 'repo-ui-assist') {
      btn.disabled = true;
      void request(model.base + 'repo/ui-assist', model.session, AbortSignal.timeout(20000), {}, 'POST')
        .then(() => refresh('Installed UI Assist embed into connected repository.'))
        .catch((err) => refresh(err.serverError || 'Could not install UI Assist embed.'));
      return;
    }
    if (model && action === 'new-memory') {
      openNewMemoryDialog(root, model, request, refresh, accessChanged);
      return;
    }
    if (model && action === 'toggle-pin-memory') {
      const mid = btn.getAttribute('data-memory-id');
      const pinned = btn.getAttribute('data-pinned') === '1';
      const rev = Number(btn.getAttribute('data-rev') || '1');
      if (mid) {
        btn.disabled = true;
        void request(
          model.base + 'memory/' + encodeURIComponent(mid),
          model.session,
          AbortSignal.timeout(12000),
          { pinned: !pinned, expected_revision: rev },
          'PATCH',
        )
          .then(() => refresh(!pinned ? 'Memory note pinned.' : 'Memory note unpinned.'))
          .catch((err) => refresh(err.serverError || 'Could not update memory note.'));
      }
      return;
    }
    if (model && action === 'forget-memory') {
      const mid = btn.getAttribute('data-memory-id');
      if (mid) {
        btn.disabled = true;
        void request(model.base + 'memory/' + encodeURIComponent(mid), model.session, AbortSignal.timeout(12000), undefined, 'DELETE')
          .then((res) => refresh(res?.retention_notice || 'Memory entry removed from active HostedState.'))
          .catch((err) => refresh(err.serverError || 'Could not forget memory entry.'));
      }
      return;
    }
    if (model && action === 'new-skill') {
      openNewSkillDialog(root, model, request, refresh, accessChanged);
      return;
    }
    if (model && action === 'open-agents-launch') {
      navigate(pathFor(model.room.lobby_id, 'agents', model.route.returnTo));
      return;
    }
    if (model && action === 'open-projects') {
      threadsModeState = 'projects';
      navigate(pathFor(model.room.lobby_id, 'threads', model.route.returnTo));
      return;
    }
    if (model && action === 'open-process-flow') {
      threadsModeState = 'flow';
      navigate(pathFor(model.room.lobby_id, 'threads', model.route.returnTo));
      return;
    }
    if (model && action === 'open-projects-create') {
      openNewProjectDialog(
        root,
        model,
        request,
        (created) => {
          threadsModeState = 'projects';
          if (created?.project_id) { activeProjectIdState = created.project_id; projectSearchState = ''; }
          projectSubViewState = 'root';
          navigate(pathFor(model.room.lobby_id, 'threads', model.route.returnTo));
        },
        accessChanged,
      );
      return;
    }
    if (model && action === 'open-standalone-threads') {
      threadsModeState = 'threads';
      navigate(pathFor(model.room.lobby_id, 'threads', model.route.returnTo));
      return;
    }
    if (model && action === 'threads-mode') {
      const nextMode = btn.getAttribute('data-mode');
      threadsModeState = nextMode === 'projects' ? 'projects' : nextMode === 'flow' ? 'flow' : 'threads';
      void refresh();
      return;
    }
    if (model && action === 'pf-p58-mode') {
      const nextMode = btn.getAttribute('data-p58-mode') === 'live' ? 'live' : 'replay';
      const canRead = !['guest', 'visitor', 'invited'].includes(model.role);
      processFlowUiState.p58Mode = nextMode === 'live' && canRead ? 'live' : 'replay';
      rerenderHostedProcessFlowInPlace(`[data-testid="hosted-p58-mode-${processFlowUiState.p58Mode}"]`);
      return;
    }
    if (model && action === 'pf-p58-step') {
      const stepNum = Number(btn.getAttribute('data-step') ?? '0');
      if (Number.isInteger(stepNum) && stepNum >= 0 && stepNum <= 11) {
        processFlowUiState.p58Mode = 'replay';
        processFlowUiState.p58Step = stepNum;
        processFlowUiState.announcement = `Elastic 100/20 replay moved to frame ${stepNum + 1} of 12.`;
        rerenderHostedProcessFlowInPlace();
      }
      return;
    }
    if (model && action === 'pf-p58-load-live') {
      const canRead = !['guest', 'visitor', 'invited'].includes(model.role);
      if (!canRead || !model.session?.token || processFlowUiState.p58LiveBusy) return;
      const prior = model;
      processFlowUiState.p58Mode = 'live';
      processFlowUiState.p58LiveBusy = true;
      processFlowUiState.p58LiveError = null;
      rerenderHostedProcessFlowInPlace('[data-testid="hosted-p58-load-live"]');
      void request(`${prior.base}hibernation/status`, prior.session)
        .then((res) => {
          if (model !== prior) return;
          processFlowUiState.p58LiveStatus = res;
          processFlowUiState.p58LiveError = null;
          processFlowUiState.announcement = `Loaded live hosted elastic slots (${res.activeLeaseCount}/${res.maxActiveSlots} active).`;
        })
        .catch((err) => {
          if (model !== prior) return;
          processFlowUiState.p58LiveError = err?.message || 'Unable to load live hosted elastic slots.';
        })
        .finally(() => {
          if (model !== prior) return;
          processFlowUiState.p58LiveBusy = false;
          rerenderHostedProcessFlowInPlace('[data-testid="hosted-p58-load-live"]');
        });
      return;
    }
    if (model && action === 'pf-p59-mode') {
      const nextMode = btn.getAttribute('data-p59-mode') === 'live' ? 'live' : 'compare';
      const canRead = !['guest', 'visitor', 'invited'].includes(model.role);
      processFlowUiState.p59Mode = nextMode === 'live' && canRead ? 'live' : 'compare';
      rerenderHostedProcessFlowInPlace(`[data-testid="hosted-p59-mode-${processFlowUiState.p59Mode}"]`);
      return;
    }
    if (model && action === 'pf-p59-proto') {
      const proto = btn.getAttribute('data-p59-proto') || 'adversarial_debate';
      processFlowUiState.p59Mode = 'compare';
      processFlowUiState.p59Protocol = proto;
      processFlowUiState.announcement = `Viewing ${proto} protocol comparison.`;
      rerenderHostedProcessFlowInPlace(`[data-testid="hosted-p59-tab-${proto}"]`);
      return;
    }
    if (model && action === 'pf-p59-load-live') {
      const canRead = !['guest', 'visitor', 'invited'].includes(model.role);
      if (!canRead || !model.session?.token || processFlowUiState.p59LiveBusy) return;
      const prior = model;
      processFlowUiState.p59Mode = 'live';
      processFlowUiState.p59LiveBusy = true;
      processFlowUiState.p59LiveError = null;
      rerenderHostedProcessFlowInPlace('[data-testid="hosted-p59-load-live"]');
      void request(`${prior.base}swarm-protocols/status`, prior.session)
        .then((res) => {
          if (model !== prior) return;
          processFlowUiState.p59LiveStatus = res;
          processFlowUiState.p59LiveError = null;
          processFlowUiState.announcement = `Loaded live hosted swarm protocols (${res.runCount} runs).`;
        })
        .catch((err) => {
          if (model !== prior) return;
          processFlowUiState.p59LiveStatus = null;
          processFlowUiState.p59LiveError = err?.message || 'Unable to load live hosted swarm protocols.';
        })
        .finally(() => {
          if (model !== prior) return;
          processFlowUiState.p59LiveBusy = false;
          rerenderHostedProcessFlowInPlace('[data-testid="hosted-p59-load-live"]');
        });
      return;
    }
    if (model && action === 'pf-p59-run-compare') {
      const canRead = !['guest', 'visitor', 'invited'].includes(model.role);
      if (!canRead || !model.session?.token || processFlowUiState.p59LiveBusy) return;
      const prior = model;
      processFlowUiState.p59Mode = 'live';
      processFlowUiState.p59LiveBusy = true;
      processFlowUiState.p59LiveError = null;
      rerenderHostedProcessFlowInPlace('[data-testid="hosted-p59-run-compare"]');
      void request(`${prior.base}swarm-protocols/compare`, prior.session, undefined, {}, 'POST')
        .then(() => request(`${prior.base}swarm-protocols/status`, prior.session))
        .then((res) => {
          if (model !== prior) return;
          processFlowUiState.p59LiveStatus = res;
          processFlowUiState.p59LiveError = null;
          processFlowUiState.announcement = 'Executed live server-side 3-protocol comparison ($0).';
        })
        .catch((err) => {
          if (model !== prior) return;
          processFlowUiState.p59LiveStatus = null;
          processFlowUiState.p59LiveError = err?.message || 'Unable to run 3-protocol comparison.';
        })
        .finally(() => {
          if (model !== prior) return;
          processFlowUiState.p59LiveBusy = false;
          rerenderHostedProcessFlowInPlace('[data-testid="hosted-p59-load-live"]');
        });
      return;
    }
    if (model && action === 'pf-refresh') {
      if (model.tab === 'threads' && threadsModeState === 'flow') {
        void refreshHostedProcessFlowInPlace(pfStreamGen);
      } else {
        void refresh();
      }
      return;
    }
    if (model && (action === 'pf-filter' || action === 'pf-mode' || action === 'pf-cluster-toggle')) {
      const rerenderFlowInPlace = (focusSelector) => {
        const hostEl = root.querySelector('[data-testid="hosted-process-flow-canvas"]');
        if (hostEl) {
          hostEl.outerHTML = renderHostedProcessFlow(model.processFlowSnapshot, processFlowUiState, {
            canStopAll: Boolean(model.permissions?.canStopAll),
            canReadAuth: !['guest', 'visitor', 'invited'].includes(model.role),
          });
          if (focusSelector) {
            const target = root.querySelector(focusSelector);
            if (target instanceof HTMLElement) target.focus();
          }
        }
      };
      if (action === 'pf-filter') {
        const nextF = btn.getAttribute('data-filter') || 'all';
        processFlowUiState.filter =
          processFlowUiState.filter === nextF && nextF !== 'all' ? 'all' : nextF;
        processFlowUiState.announcement =
          processFlowUiState.filter === 'all'
            ? 'Filter reset. Showing all authorized process flow items.'
            : `Filtered process flow to ${processFlowUiState.filter}.`;
        const focusTestId = btn.getAttribute('data-testid');
        rerenderFlowInPlace(focusTestId ? `[data-testid="${focusTestId}"]` : null);
        return;
      }
      if (action === 'pf-mode') {
        const nextM = btn.getAttribute('data-mode') === 'board' ? 'board' : 'flow';
        processFlowUiState.mode = nextM;
        processFlowUiState.announcement = `Switched to ${nextM === 'board' ? 'synchronized Board' : 'Process Flow'} view.`;
        rerenderFlowInPlace(`[data-testid="pf-mode-${nextM}"]`);
        return;
      }
      if (action === 'pf-cluster-toggle') {
        const nid = btn.getAttribute('data-node-id');
        if (nid) {
          const cur = Boolean(processFlowUiState.expandedClusters[nid]);
          processFlowUiState.expandedClusters = { ...processFlowUiState.expandedClusters, [nid]: !cur };
          processFlowUiState.announcement = !cur ? 'Expanded nested fan-out tasks.' : 'Collapsed nested fan-out tasks.';
          rerenderFlowInPlace(`[data-testid="pf-cluster-toggle-${CSS.escape(nid)}"]`);
        }
        return;
      }
    }
    if (model && action === 'pf-mark-seen') {
      const nid = btn.getAttribute('data-node-id');
      const rev = btn.getAttribute('data-revision-digest');
      const gen = pfStreamGen;
      if (!canAct(model, gen) || !nid || !rev || processFlowUiState.busyNodeIds[nid]) return;
      const prior = model;
      processFlowUiState.busyNodeIds = { ...processFlowUiState.busyNodeIds, [nid]: true };
      processFlowUiState.error = null;
      const rerender = (focusBtn) => {
        const hostEl = root.querySelector('[data-testid="hosted-process-flow-canvas"]');
        if (hostEl) {
          hostEl.outerHTML = renderHostedProcessFlow(prior.processFlowSnapshot, processFlowUiState, {
            canStopAll: Boolean(prior.permissions?.canStopAll),
            canReadAuth: !['guest', 'visitor', 'invited'].includes(prior.role),
          });
          if (focusBtn) {
            const el = root.querySelector(`[data-testid="pf-action-mark-seen-${CSS.escape(nid)}"]`);
            if (el instanceof HTMLElement) el.focus();
          }
        }
      };
      rerender(false);
      void request(
        `${prior.base}process-flow/nodes/${encodeURIComponent(nid)}/seen`,
        prior.session,
        undefined,
        { revisionDigest: rev },
        'POST',
      )
        .then(async () => {
          if (!canAct(prior, gen)) return;
          const fresh = await refreshHostedProcessFlowInPlace(gen);
          if (!currentFlow(prior, gen)) return;
          if (!fresh) {
            delete processFlowUiState.busyNodeIds[nid];
            rerenderHostedProcessFlowInPlace();
            return;
          }
          processFlowUiState.busyNodeIds = { ...processFlowUiState.busyNodeIds, [nid]: false };
          processFlowUiState.announcement = 'Marked deliverable seen. Review gate and totals remain unchanged.';
          rerender(true);
        })
        .catch((err) => {
          if (!currentFlow(prior, gen)) return;
          const formatted = formatHostedProcessFlowError(err);
          processFlowUiState.busyNodeIds = { ...processFlowUiState.busyNodeIds, [nid]: false };
          processFlowUiState.error = formatted.message;
          if (formatted.accessLost) {
            purgeHostedProcessFlowPrivateState(formatted.message);
            return;
          }
          processFlowUiState.announcement = formatted.message;
          rerender(!formatted.accessLost);
        });
      return;
    }
    if (model && (action === 'pf-open-diff' || action === 'pf-preview-answer' || action === 'pf-preview-approve')) {
      const prior = model;
      const nid = btn.getAttribute('data-node-id');
      const node = prior.processFlowSnapshot?.nodes?.find((n) => n.id === nid);
      if (!node) return;
      const coord = prior.processFlowSnapshot?.coordinators?.find((c) => c.id === node.coordinatorId);
      const isAnswer = action === 'pf-preview-answer';
      const gen = pfStreamGen;
      if (!canAct(prior, gen)) return;
      const seq = ++pfActionSeq;
      const kind = action === 'pf-open-diff' ? 'open_diff' : isAnswer ? 'answer' : 'review_and_approve';
      const valid = () => seq === pfActionSeq && canAct(prior, gen) &&
        prior.processFlowSnapshot.nodes.some((n) => n.id === nid && n.revisionDigest === node.revisionDigest &&
          n.quickActions.includes(kind));
      void request(`${prior.base}process-flow/nodes/${encodeURIComponent(nid)}/actions`,
        prior.session, AbortSignal.timeout(12000)).then(async (data) => {
        if (!valid()) return;
        if (kind === 'open_diff') {
          const target = data.review;
          if (data.nodeId !== nid || data.revisionDigest !== node.revisionDigest ||
              !target || target.operationId !== node.operationId || target.threadId !== node.threadId) {
            throw new Error('This assignment changed. Refresh and open the current selection.');
          }
          const draft = target.draftId ? await readHostedDraft(prior, request, valid, target.threadId,
            target.draftId, target.assigneeId, target.outputDigest) : null;
          if (valid()) openFlowArtifact(root, node, target, draft);
          return;
        }
        const choices = data.items?.filter((item) => item.kind === kind && item.requestId);
        if (data.nodeId !== nid || data.revisionDigest !== node.revisionDigest || !choices?.length) {
          throw new Error('The available requests changed. Refresh and select the request again.');
        }
        const dlg = openHostedProcessFlowPreflightDialog(root, {
          choices,
          kind: isAnswer ? 'answer' : 'review_and_approve',
          node,
          projectLabel: coord?.label || node.projectId,
          actorLabel: prior.caps?.identityRef || prior.role || 'Authenticated member',
          triggerEl: btn,
          onAccessLost: (msg) => { if (valid()) purgeHostedProcessFlowPrivateState(msg); },
          onReloadFreshTerms: async (nodeId) => {
            if (!valid()) return null;
            const fresh = await refreshHostedProcessFlowInPlace(gen);
            return valid() && fresh?.nodes?.some((n) => n.id === nodeId) ? node : null;
          },
          onSubmit: async (rawVal, ctxMeta) => {
            if (!valid()) throw new Error('Workspace session changed before submitting.');
            const targetNode = ctxMeta?.node || node;
            if (!targetNode.requestId) {
              throw new Error('No pending request is bound to this work unit.');
            }
            if (isAnswer) {
              const threadId = targetNode.threadId || '';
              if (!threadId) {
                throw new Error('Bound thread could not be resolved for this clarification request.');
              }
              await request(
                `${prior.base}projects/${encodeURIComponent(targetNode.projectId)}/requests/${encodeURIComponent(targetNode.requestId)}/answer`,
                prior.session,
                undefined,
                {
                  threadId,
                  revisionDigest: targetNode.revisionDigest,
                  answer: rawVal,
                  clientRequestId: ctxMeta?.clientRequestId || `pf_hans_${Date.now()}`,
                },
                'POST',
              );
              if (!valid()) return;
              processFlowUiState.announcement = `Clarification answer committed for "${targetNode.title}". Refreshed authoritative state.`;
              await refreshHostedProcessFlowInPlace(gen);
            } else {
              const parsedReceipt = JSON.parse(rawVal);
              const resTriage = await request(
                `${prior.base}projects/${encodeURIComponent(targetNode.projectId)}/requests/${encodeURIComponent(targetNode.requestId)}/triage`,
                prior.session,
                undefined,
                {
                  actor_kind: 'human',
                  decision: 'approved',
                  decision_receipt: parsedReceipt,
                  ...(targetNode.threadId ? { expected_thread_id: targetNode.threadId } : {}),
                  expected_revision_digest: targetNode.revisionDigest,
                },
                'POST',
              );
              const resumedId = resTriage?.resumed_operation_id ?? resTriage?.resumedOperationId ?? null;
              if (!valid()) return;
              const fresh = await refreshHostedProcessFlowInPlace(gen);
              if (!fresh || !canAct(prior, gen)) return;
              const updatedNode = fresh?.nodes?.find((n) => n.id === targetNode.id);
              const statusText = updatedNode ? updatedNode.statusLabel : (resumedId ? 'resumed' : 'recorded');
              processFlowUiState.announcement = `DecisionReceipt accepted for "${targetNode.title}". Current authoritative state: ${statusText}.`;
              rerenderHostedProcessFlowInPlace();
            }
          },
        });
        if (dlg) {
          dlg.dataset.pfNodeId = node.id;
          dlg.dataset.revision = node.revisionDigest;
          dlg.dataset.kind = kind;
        }
      }).catch((err) => {
        if (!valid()) return;
        const formatted = formatHostedProcessFlowError(err);
        if (formatted.accessLost) purgeHostedProcessFlowPrivateState(formatted.message);
        else {
          processFlowUiState.error = formatted.message;
          rerenderHostedProcessFlowInPlace();
        }
      });
      return;
    }
    if (model && action === 'select-project') {
      const pid = btn.getAttribute('data-project-id');
      if (pid) {
        activeProjectIdState = pid;
        projectSubViewState = 'root';
        void refresh();
      }
      return;
    }
    if (model && action === 'hosted-annotate-screenshot') {
      const prior = model;
      const tid = btn.dataset.threadId;
      const form = root.querySelector('form[data-thread-composer]');
      if (!form || !tid || form.dataset.threadId !== tid || activeThreadIdState !== tid) return;
      const ta = form.querySelector('textarea[name="content"]');
      const slot = form.querySelector('[data-pending-markup]');
      const file = form.querySelector('[data-thread-file-input]');
      const fromMessage = prior.threadMessages?.find(m => m.message_id === btn.dataset.sourceMessage);
      const source = fromMessage?.inline_markup?.annotatedPngBase64 || markedImages.get(form)?.annotatedPngBase64 || file?.files?.[0];
      const current = () => form.isConnected && prior === model && readSession()?.token === prior.session?.token;
      void openHostedInlineMarkupDialog({
        root: form.parentElement, threadId: tid, source,
        validate: (payload, signal) => {
          if (!current()) throw new Error('Session changed.');
          return request(prior.base + 'threads/' + encodeURIComponent(tid) + '/markup-validate', prior.session, signal, payload, 'POST');
        },
        attach: item => {
          if (!current() || !ta || !slot) return;
          if (!markedImages.has(form)) ta.value += (ta.value ? '\n' : '') + '[Annotated Screenshot]';
          markedImages.set(form, item);
          if (file && file.files?.[0] === source) file.value = '';
          const preview = document.createElement('img');
          preview.alt = 'Pending annotated screenshot'; preview.className = 'p54-shot';
          preview.src = 'data:image/png;base64,' + item.annotatedPngBase64;
          const remove = document.createElement('button');
          remove.type = 'button'; remove.textContent = 'Remove PNG'; remove.className = 'p39-btn-secondary';
          remove.addEventListener('click', () => { markedImages.delete(form); slot.replaceChildren(); });
          slot.replaceChildren(preview, remove);
          ta.focus();
        },
        cancel: () => { if (current()) ta?.focus(); },
      }).catch(() => { if (current()) form.querySelector('[data-composer-err]').textContent = 'Unable to open the screenshot editor.'; });
      return;
    }
    if (model && action === 'project-learning') {
      const prior = model;
      void openHostedLearning(root, prior, request, () => model === prior);
      return;
    }
    if (model && action === 'project-machines') {
      const prior = model;
      void openHostedMachines(root, prior, request, () => model === prior);
      return;
    }
    if (model && action === 'project-subview') {
      projectSubViewState = btn.getAttribute('data-subview') || 'root';
      void refresh();
      return;
    }
    if (model && action === 'new-project') {
      openNewProjectDialog(
        root,
        model,
        request,
        (created) => {
          if (created?.project_id) { activeProjectIdState = created.project_id; projectSearchState = ''; }
          threadsModeState = 'projects';
          void refresh(created ? `Created project "${created.name}".` : 'Project created.');
        },
        accessChanged,
      );
      return;
    }
    if (model && action === 'project-lifecycle') {
      const pid = btn.getAttribute('data-project-id') || '';
      const lifecycle = btn.getAttribute('data-lifecycle') || '';
      const rev = Number(btn.getAttribute('data-rev') || '1');
      if (pid && lifecycle) {
        btn.disabled = true;
        void request(
          model.base + 'projects/' + encodeURIComponent(pid) + '/lifecycle',
          model.session,
          AbortSignal.timeout(12000),
          { action: lifecycle, expected_revision: rev },
          'POST',
        )
          .then(() => refresh(`Project transitioned (${lifecycle}).`))
          .catch((err) => [401, 403].includes(err.status) ? accessChanged(model.session) : refresh(err.serverError || err.message || 'Project transition blocked.'));
      }
      return;
    }
    if (model && action === 'project-export') {
      const pid = btn.getAttribute('data-project-id') || '';
      if (pid) {
        btn.disabled = true;
        void exportProjectBoundedJson(model, pid, request)
          .then(() => refresh(`Exported bounded Project ${pid} JSON.`))
          .catch((err) => [401, 403].includes(err.status) ? accessChanged(model.session) : refresh(err.serverError || err.message || 'Could not export project.'));
      }
      return;
    }
    if (model && ['project-start-draft', 'project-review-draft', 'project-cancel-unit', 'project-resume-unit', 'project-skip-unit', 'project-recovery-handoff'].includes(action)) {
      const prior = model;
      const seq = revision;
      const op = prior.activeProjectBoard?.outbox?.find(o => o.operation_id === btn.getAttribute('data-operation-id'));
      if (!op || !prior.activeProjectId || btn.disabled) return;
      const reviewer = action === 'project-review-draft' && prior.activeProjectBoard.reviewable_operation_ids?.includes(op.operation_id);
      if (!reviewer && !prior.activeProjectBoard.permissions?.can_manage) return;
      const current = () => seq === revision && model === prior && btn.isConnected;
      const fail = err => {
        if (!current()) return;
        if (err.status === 401 || (err.status === 403 && !err.serverError)) accessChanged(prior.session);
        else void refresh(err.serverError || err.message || 'Assignment update failed.');
      };
      btn.disabled = true;
      void handleHostedDraftAction(root, prior, op, action, request, current, refresh, fail)
        .catch(fail).finally(() => { if (current()) btn.disabled = false; });
      return;
    }
    if (model && action === 'project-dispatch-unit') {
      const pid = btn.getAttribute('data-project-id') || '';
      const proj = model.activeProjectBoard?.project || (model.projects || []).find((p) => p.project_id === pid);
      if (proj) {
        openDispatchProjectUnitDialog(
          root,
          model,
          proj,
          request,
          (outbox) => void refresh(outbox ? `Assignment "${outbox.work_unit_id}" saved.` : 'Assignment saved.'),
          accessChanged,
        );
      }
      return;
    }
    if (model && action === 'project-reconcile') {
      const pid = btn.getAttribute('data-project-id') || '';
      if (pid) {
        btn.disabled = true;
        void request(model.base + 'projects/' + encodeURIComponent(pid) + '/reconcile', model.session, AbortSignal.timeout(12000), {}, 'POST')
          .then((res) => refresh(`Reconciled project outbox (${res?.scanned ?? 0} unit(s) scanned).`))
          .catch((err) => refresh(err.serverError || err.message || 'Could not reconcile project outbox.'));
      }
      return;
    }
    if (model && action === 'project-new-child-thread') {
      const pid = btn.getAttribute('data-project-id') || '';
      const proj = model.activeProjectBoard?.project || (model.projects || []).find((p) => p.project_id === pid);
      if (proj) {
        openNewProjectChildThreadDialog(
          root,
          model,
          proj,
          request,
          (created) => void refresh(created ? `Created child thread "${created.title || created.thread_id}".` : 'Child thread created.'),
          accessChanged,
        );
      }
      return;
    }
    if (model && action === 'project-triage-request') {
      const pid = btn.getAttribute('data-project-id') || '';
      const reqId = btn.getAttribute('data-request-id') || '';
      const decision = btn.getAttribute('data-decision') || '';
      if (pid && reqId && decision) {
        const details = btn.closest('details');
        if (!details || details.getAttribute('aria-busy') === 'true') return;
        const error = details.querySelector('[data-decision-error]');
        const body = { actor_kind: 'human', decision };
        if (decision === 'approved') {
          const raw = details.querySelector('[data-decision-receipt]').value.trim();
          if (raw) {
            try {
              const receipt = JSON.parse(raw);
              if (!receipt?.payload || !receipt.signer?.id || !receipt.signature || !receipt.payload_digest || /PRIVATE KEY/.test(raw)) throw Error();
              body.decision_receipt = receipt;
            } catch {
              error.textContent = 'Enter a signed DecisionReceipt in JSON format.';
              return;
            }
          }
          if (!window.confirm('Approve request ' + reqId + ' for this project? This may resume the linked work.')) return;
        }
        details.setAttribute('aria-busy', 'true');
        btn.disabled = true;
        void request(
          model.base + 'projects/' + encodeURIComponent(pid) + '/requests/' + encodeURIComponent(reqId) + '/triage',
          model.session,
          AbortSignal.timeout(12000),
          body,
          'POST',
        )
          .then(() => refresh(`Project request ${reqId} marked ${decision}.`))
          .catch((err) => {
            details.removeAttribute('aria-busy');
            btn.disabled = false;
            if (err.status === 401 || (err.status === 403 && !err.serverError)) return accessChanged(model.session);
            error.textContent = err.serverError || err.message || 'Could not review request.';
          });
      }
      return;
    }
    if (model && action === 'project-context-more') {
      const current = model;
      const pid = current.activeProjectId;
      const info = current.projectContextSnapshot;
      if (!pid || info?.next_offset == null || btn.disabled) return;
      btn.disabled = true;
      void request(
        current.base + 'projects/' + encodeURIComponent(pid) + '/context?catalog=1&limit=25&offset=' + info.next_offset,
        current.session, AbortSignal.timeout(12000),
      ).then((page) => {
        if (model !== current || !btn.isConnected) return;
        if (!page.catalog_revision || page.catalog_revision !== info.catalog_revision) {
          return refresh('The source list changed. Review the refreshed items before selecting again.');
        }
        current.projectContextItems = [...new Map([...current.projectContextItems, ...page.items].map((it) => [it.item_id, it])).values()];
        info.next_offset = page.next_offset;
        const container = btn.closest('[data-testid="hosted-projects-workspace"]');
        if (!container) return;
        container.outerHTML = renderProjectsWorkspace(current);
        root.querySelector('[data-context-item-id="' + CSS.escape(page.items[0]?.item_id || '') + '"]')?.focus();
      }).catch((err) => {
        if (current !== model) return;
        return [401, 403].includes(err.status) ? accessChanged(current.session) : refresh('Could not load more sources.');
      });
      return;
    }
    if (model && action === 'project-publish-context') {
      const pid = btn.getAttribute('data-project-id') || '';
      const proj = model.activeProjectBoard?.project || (model.projects || []).find((p) => p.project_id === pid);
      if (proj) {
        openPublishProjectContextDialog(
          root,
          model,
          proj,
          request,
          (item) => void refresh(item ? `Published project context "${item.title}".` : 'Context item published.'),
          accessChanged,
        );
      }
      return;
    }
    if (model && action === 'project-withdraw-context') {
      const pid = btn.getAttribute('data-project-id') || '';
      const itemId = btn.getAttribute('data-item-id') || '';
      if (pid && itemId) {
        btn.disabled = true;
        void request(
          model.base + 'projects/' + encodeURIComponent(pid) + '/context/' + encodeURIComponent(itemId) + '/withdraw',
          model.session,
          AbortSignal.timeout(12000),
          { reason: 'withdrawn_by_owner_in_panel' },
          'POST',
        )
          .then(() => refresh(`Withdrew context item ${itemId} and evicted index/cache.`))
          .catch((err) => [401, 403].includes(err.status) ? accessChanged(model.session) : refresh(err.serverError || err.message || 'Could not withdraw context item.'));
      }
      return;
    }
    if (model && action === 'project-forge-dataset-modal') {
      const pid = btn.getAttribute('data-project-id') || '';
      const proj = model.activeProjectBoard?.project || (model.projects || []).find((p) => p.project_id === pid);
      if (proj) {
        openCreateProjectDatasetDialog(
          root,
          model,
          proj,
          request,
          (mf) => void refresh(mf ? `Compiled immutable Forge dataset ${mf.dataset_id} (${mf.row_counts?.total ?? 0} rows).` : 'Dataset compiled.'),
          accessChanged,
        );
      }
      return;
    }
    if (model && action === 'project-forge-revoke-grant') {
      const pid = btn.getAttribute('data-project-id') || '';
      const grantId = btn.getAttribute('data-grant-id') || '';
      if (pid && grantId) {
        btn.disabled = true;
        void request(
          model.base + 'projects/' + encodeURIComponent(pid) + '/forge/grants/' + encodeURIComponent(grantId),
          model.session,
          AbortSignal.timeout(12000),
          undefined,
          'DELETE',
        )
          .then(() => refresh(`Revoked Forge grant ${grantId} and quarantined affected descendants.`))
          .catch((err) => [401, 403].includes(err.status) ? accessChanged(model.session) : refresh(err.serverError || err.message || 'Could not revoke grant.'));
      }
      return;
    }
    if (model && action === 'project-forge-export') {
      const pid = btn.getAttribute('data-project-id') || '';
      const dsId = btn.getAttribute('data-dataset-id') || '';
      const dsDigest = btn.getAttribute('data-dataset-digest') || '';
      if (pid && pid === model.activeProjectId && dsId && dsDigest &&
          model.projectForge?.manifests?.some(mf => mf.available === true && mf.dataset_id === dsId && mf.dataset_digest === dsDigest)) {
        // L1: Explicit owner confirmation before issuing `project:dataset_export` grant!
        root.querySelector('[data-project-dialog]')?.remove();
        const dlg = document.createElement('dialog');
        dlg.setAttribute('data-project-dialog', 'forge-export-confirm');
        dlg.setAttribute('aria-labelledby', 'p47-exp-confirm-title');
        dlg.innerHTML = `
          <form class="p43-dialog-form" data-forge-export-confirm-form>
            <h2 id="p47-exp-confirm-title">Authorize Portable Forge Export</h2>
            <p class="p39-note">Issuing an explicit owner grant <code>project:dataset_export</code> pinned to dataset <code>${dsId.replace(/[<>&"']/g, '')}</code> (${dsDigest.slice(0, 12).replace(/[<>&"']/g, '')}). Hosted never runs cloud training.</p>
            <label class="p43-checkbox-row"><input type="checkbox" name="confirm_export" required /><span>I authorize exporting this redacted private dataset archive</span></label>
            <div class="p39-hosted-actions">
              <button type="submit" class="p39-btn-primary">Authorize &amp; Download</button>
              <button type="button" class="p39-btn-secondary" data-close-modal>Cancel</button>
            </div>
          </form>`;
        root.append(dlg);
        dlg.querySelector('[data-close-modal]')?.addEventListener('click', () => dlg.close());
        dlg.addEventListener('close', () => dlg.remove());
        dlg.querySelector('[data-forge-export-confirm-form]')?.addEventListener('submit', async (ev) => {
          ev.preventDefault();
          dlg.close();
          btn.disabled = true;
          try {
            const gr = await request(
              model.base + 'projects/' + encodeURIComponent(pid) + '/forge/grants',
              model.session,
              AbortSignal.timeout(12000),
              { purpose: 'project:dataset_export', actor_kind: 'human', dataset_id: dsId, dataset_digest: dsDigest },
              'POST',
            );
            const exp = await request(
              model.base + 'projects/' + encodeURIComponent(pid) + '/forge/dataset/export',
              model.session,
              AbortSignal.timeout(15000),
              { dataset_id: dsId, export_grant_id: gr?.grant?.grant_id },
              'POST',
            );
            const bytes = new TextEncoder().encode(exp?.archive_json);
            const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (n) => n.toString(16).padStart(2, '0')).join('');
            if (!exp?.archive_json || digest !== exp.archive_digest) throw new Error('Archive integrity check failed. Export cancelled.');
            const blob = new Blob([bytes], { type: 'application/json' });
            const u = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = u;
            a.download = exp?.archive_filename || `forge-${dsId}.archive.json`;
            a.click();
            setTimeout(() => URL.revokeObjectURL(u), 1000);
            void refresh(`Exported portable private Forge archive (${String(exp?.archive_digest || '').slice(0, 12)}).`);
          } catch (err) {
            if ([401, 403].includes(err?.status)) accessChanged(model.session);
            else void refresh(err?.serverError || err?.message || 'Could not export Forge dataset.');
          }
        });
        dlg.showModal();
      }
      return;
    }
    if (model && action === 'open-pr827-replay') {
      root.querySelector('[data-project-dialog]')?.remove();
      const dlg = document.createElement('dialog');
      dlg.setAttribute('data-project-dialog', 'pr827-replay');
      dlg.setAttribute('aria-labelledby', 'p48-r827-title');
      const modes = {
        forward: {
          verdict: 'awaiting_live_probe (AWAITING_LIVE_PROBE)',
          changed: 'PR #827 enforced project boundaries, verified local learning, and hardened release checks (bb4105aa reviewed -> e567cd8f merged).',
          blocking: 'No failing checks on e567cd8f. Deployment finished — awaiting live /health probes per service. Earlier timeout on d07ea7e4 (+94s) stays in reliability history.',
          cost: 'Bundled offline replay · 0 network calls · $0 spend · zero credentials required.',
          next: 'Verify each service /health reports e567cd8f, or switch to Reversed mode to verify stale green refusal.',
          lines: [
            '01:05:35 (UTC+7) — Windows passed on reviewed revision bb4105aa',
            '01:06:15 (UTC+7) — PR #827 merged to main as e567cd8f',
            '01:07:09 (UTC+7) — Late Windows timeout on earlier revision d07ea7e4 (+94s after reviewed pass)',
            '01:27:28 (UTC+7) — Windows passed on merged revision e567cd8f',
            '01:30:10 (UTC+7) — Deployment finished — awaiting live probe per service',
          ],
        },
        out_of_order: {
          verdict: 'awaiting_live_probe (AWAITING_LIVE_PROBE)',
          changed: 'Same PR #827 observations delivered out-of-order (late earlier timeout first, reviewed pass last).',
          blocking: 'Order-independent reconciler yields the exact same verdict and retains d07ea7e4 in reliability history.',
          cost: 'Bundled offline replay · 0 network calls · $0 spend · zero credentials required.',
          next: 'Compare with Forward Timeline — verdicts match identically.',
          lines: [
            '[Arrived #1] 01:07:09 (UTC+7) — Earlier d07ea7e4 timed out',
            '[Arrived #2] 01:30:10 (UTC+7) — Deploy job succeeded (awaiting live probe)',
            '[Arrived #3] 01:06:15 (UTC+7) — PR #827 merged as e567cd8f',
            '[Arrived #4] 01:27:28 (UTC+7) — Windows passed on merged e567cd8f',
            '[Arrived #5] 01:05:35 (UTC+7) — Windows passed on reviewed bb4105aa',
          ],
        },
        reversed: {
          verdict: 'blocked_required_check_failed (BLOCKED_REQUIRED_CHECK_FAILED)',
          changed: 'Reversed safety check: current revision e567cd8f FAILED CI / Windows while earlier revision d07ea7e4 later reported green.',
          blocking: 'BLOCKED_REQUIRED_CHECK_FAILED — Late green from earlier commit d07ea7e4 CANNOT clear a current failure on e567cd8f.',
          cost: 'Bundled offline replay · 0 network calls · $0 spend · zero credentials required.',
          next: 'Fix the failing current revision in an isolated worktree and re-verify before merging.',
          lines: [
            '01:05:35 (UTC+7) — [Reversed] Windows timed out on reviewed bb4105aa',
            '01:06:15 (UTC+7) — [Reversed] Current revision e567cd8f failed CI / Windows',
            '01:07:09 (UTC+7) — [Reversed] Late green for earlier d07ea7e4 REFUSED to clear current failure',
          ],
        },
      };
      const renderReplay = (modeKey) => {
        const d = modes[modeKey] || modes.forward;
        dlg.innerHTML = `
          <div class="p43-dialog-form" data-testid="hosted-pr827-replay-dialog">
            <h2 id="p48-r827-title">Offline Example: PR #827 Revision-Pinned Event History</h2>
            <p class="p39-note"><strong>Verdict:</strong> ${escHtml(d.verdict)}</p>
            <div class="p39-hosted-actions" role="group" aria-label="Replay mode">
              <button type="button" class="${modeKey === 'forward' ? 'p39-btn-primary' : 'p39-btn-secondary'}" data-r827-mode="forward">Forward</button>
              <button type="button" class="${modeKey === 'out_of_order' ? 'p39-btn-primary' : 'p39-btn-secondary'}" data-r827-mode="out_of_order">Out of order</button>
              <button type="button" class="${modeKey === 'reversed' ? 'p39-btn-primary' : 'p39-btn-secondary'}" data-r827-mode="reversed">Reversed (safety check)</button>
            </div>
            <p><strong>What changed?</strong> ${escHtml(d.changed)}</p>
            <p><strong>What is blocking it?</strong> ${escHtml(d.blocking)}</p>
            <p><strong>Cost / disclosure:</strong> ${escHtml(d.cost)}</p>
            <p><strong>What can I do now?</strong> ${escHtml(d.next)}</p>
            <pre class="p39-output">${escHtml(d.lines.join('\n'))}</pre>
            <div class="p39-hosted-actions"><button type="button" class="p39-btn-secondary" data-close-modal>Close</button></div>
          </div>`;
        dlg.querySelector('[data-close-modal]')?.addEventListener('click', () => dlg.close());
        for (const mb of dlg.querySelectorAll('[data-r827-mode]')) {
          mb.addEventListener('click', () => renderReplay(mb.getAttribute('data-r827-mode') || 'forward'));
        }
      };
      renderReplay('forward');
      root.append(dlg);
      dlg.addEventListener('close', () => dlg.remove());
      dlg.showModal();
      return;
    }
    if (model && action === 'open-check-pr') {
      root.querySelector('[data-project-dialog]')?.remove();
      const dlg = document.createElement('dialog');
      dlg.setAttribute('data-project-dialog', 'hosted-check-pr');
      dlg.setAttribute('aria-labelledby', 'p48-checkpr-title');
      dlg.innerHTML = `
        <form class="p43-dialog-form" data-hosted-check-pr-form>
          <h2 id="p48-checkpr-title">Check a Public GitHub PR (Authenticated Read-Only)</h2>
          <p class="p39-note">Only exact <code>https://github.com/&lt;owner&gt;/&lt;repo&gt;/pull/&lt;number&gt;</code> URLs are accepted. Results are ETag-cached and persisted per workspace.</p>
          <label>GitHub PR URL<input type="url" name="pr_url" required placeholder="https://github.com/ronnikc/agent-os-protocol/pull/827" /></label>
          <div data-pr-result aria-live="polite"></div>
          <div class="p39-hosted-actions">
            <button type="submit" class="p39-btn-primary">Check PR</button>
            <button type="button" class="p39-btn-secondary" data-close-modal>Close</button>
          </div>
        </form>`;
      root.append(dlg);
      dlg.querySelector('[data-close-modal]')?.addEventListener('click', () => dlg.close());
      dlg.addEventListener('close', () => dlg.remove());
      dlg.querySelector('[data-hosted-check-pr-form]')?.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const form = ev.currentTarget;
        const out = dlg.querySelector('[data-pr-result]');
        const prUrl = String(new FormData(form).get('pr_url') || '').trim();
        if (out) out.textContent = 'Checking…';
        try {
          const res = await request(
            api + '/event-history/check-pr?lobby_id=' + encodeURIComponent(model.room.lobby_id),
            model.session,
            AbortSignal.timeout(15000),
            { pr_url: prUrl, lobby_id: model.room.lobby_id },
            'POST',
          );
          if (out) {
            out.innerHTML = `<p><strong>${escHtml(res.subject_id || prUrl)}</strong> · ${escHtml(res.reconciled?.status || 'checked')} · observed ${escHtml(res.observed_at || '')}</p><p>${escHtml(res.reconciled?.answers?.what_is_blocking || '')}</p>`;
          }
        } catch (err) {
          if (out) out.textContent = err?.serverError || err?.message || 'Could not check PR.';
        }
      });
      dlg.showModal();
      return;
    }
    if (model && action === 'open-project-thread') {
      const tid = btn.getAttribute('data-thread-id');
      if (tid) {
        activeThreadIdState = tid;
        threadsModeState = 'threads';
        threadSubViewState = 'messages';
        void refresh();
      }
      return;
    }
    if (model && action === 'select-thread') {
      const tid = btn.getAttribute('data-thread-id');
      if (tid) {
        activeThreadIdState = tid;
        threadSubViewState = 'messages';
        void refresh();
      }
      return;
    }
    if (model && action === 'thread-filter-status') {
      threadStatusFilterState = btn.getAttribute('data-status') || 'all';
      void refresh();
      return;
    }
    if (model && action === 'thread-subview') {
      threadSubViewState = btn.getAttribute('data-subview') || 'messages';
      void refresh();
      return;
    }
    if (model && action === 'new-thread') {
      openNewThreadDialog(
        root,
        model,
        request,
        (created) => {
          if (created?.thread_id) activeThreadIdState = created.thread_id;
          void refresh(created ? `Created thread "${created.title || created.thread_id}".` : 'Thread created.');
        },
        accessChanged,
      );
      return;
    }
    if (model && action === 'edit-thread-team') {
      const tid = btn.getAttribute('data-thread-id');
      const target = (model.threads || []).find((t) => t.thread_id === tid);
      if (target) {
        openEditThreadTeamBossDialog(
          root,
          model,
          target,
          request,
          (updated) => void refresh(`Updated team & Boss for "${updated?.title || tid}".`),
          accessChanged,
        );
      }
      return;
    }
    if (model && action === 'archive-thread') {
      const tid = btn.getAttribute('data-thread-id');
      const target = (model.threads || []).find((t) => t.thread_id === tid);
      if (target) {
        openArchiveThreadConfirmDialog(
          root,
          model,
          target,
          request,
          () => void refresh(`Archived thread "${target.title || tid}" (audit history preserved).`),
          accessChanged,
        );
      }
      return;
    }
    if (model && action === 'toggle-save-thread') {
      const tid = btn.getAttribute('data-thread-id');
      const nextSaved = btn.getAttribute('data-saved') === 'true';
      if (tid) {
        btn.disabled = true;
        void request(
          model.base + 'threads/' + encodeURIComponent(tid) + '/saved',
          model.session,
          AbortSignal.timeout(10000),
          { saved: nextSaved },
          'PUT',
        )
          .then(() => refresh(nextSaved ? 'Thread saved / pinned (notifications unchanged).' : 'Thread removed from saved pins.'))
          .catch((err) => ([401, 403].includes(err.status) ? accessChanged(model.session) : refresh('Could not update saved thread.')));
      }
      return;
    }
    if (model && action === 'toggle-collab-drawer') {
      const which = btn.getAttribute('data-drawer') || 'none';
      model.collabDrawer = model.collabDrawer === which ? 'none' : which;
      const main = root.querySelector('main');
      if (main) main.innerHTML = renderSection(model);
      return;
    }
    if (model && action === 'clear-collab-search') {
      model.collabSearchQuery = '';
      model.collabSearchResults = null;
      const main = root.querySelector('main');
      if (main) main.innerHTML = renderSection(model);
      return;
    }
    if (model && action === 'toggle-reaction') {
      const tid = btn.getAttribute('data-thread-id');
      const mid = btn.getAttribute('data-message-id');
      const emoji = btn.getAttribute('data-emoji');
      const reactMode = btn.getAttribute('data-react-mode') === 'remove' ? 'remove' : 'add';
      if (tid && mid && emoji) {
        const requestedModel = model;
        btn.disabled = true;
        void request(
          model.base + 'threads/' + encodeURIComponent(tid) + '/messages/' + encodeURIComponent(mid) + '/reactions',
          model.session,
          AbortSignal.timeout(10000),
          { emoji, action: reactMode },
          'POST',
        )
          .then((res) => {
            if (model !== requestedModel) return;
            model.threadReactionsByMessage = {
              ...(model.threadReactionsByMessage || {}),
              [mid]: Array.isArray(res?.reactions) ? res.reactions : [],
            };
            const main = root.querySelector('main');
            if (main) main.innerHTML = renderSection(model);
          })
          .catch((err) => ([401, 403].includes(err.status) ? accessChanged(model.session) : null));
      }
      return;
    }
    if (model && action === 'close-attachment-preview') {
      if (model.activeAttachmentPreview?.blobUrl) {
        URL.revokeObjectURL(model.activeAttachmentPreview.blobUrl);
      }
      model.activeAttachmentPreview = null;
      const main = root.querySelector('main');
      if (main) main.innerHTML = renderSection(model);
      return;
    }
    if (model && action === 'open-attachment-preview') {
      const tid = btn.getAttribute('data-thread-id');
      const attId = btn.getAttribute('data-attachment-id');
      const att = (model.threadAttachments || []).find((a) => a.attachment_id === attId);
      if (tid && att) {
        if (model.activeAttachmentPreview?.blobUrl) {
          URL.revokeObjectURL(model.activeAttachmentPreview.blobUrl);
        }
        const requestedModel = model;
        const headers = model.session?.token ? { Authorization: `Bearer ${model.session.token}` } : {};
        if (att.safe_download_only || att.preview_kind === 'unsupported') {
          model.activeAttachmentPreview = { attachment: att, loading: false, error: null, textContent: null, blobUrl: null };
          const main = root.querySelector('main');
          if (main) main.innerHTML = renderSection(model);
          return;
        }
        model.activeAttachmentPreview = { attachment: att, loading: true, error: null, textContent: null, blobUrl: null };
        const main0 = root.querySelector('main');
        if (main0) main0.innerHTML = renderSection(model);
        const contentPath =
          api +
          model.base +
          'threads/' +
          encodeURIComponent(tid) +
          '/attachments/' +
          encodeURIComponent(att.attachment_id) +
          '/content' +
          (att.preview_kind === 'html' ? '?variant=preview' : '');
        void fetch(contentPath, { headers })
          .then(async (res) => {
            if ([401, 403].includes(res.status)) {
              accessChanged(model.session);
              return;
            }
            if (!res.ok) throw new Error(`Preview unavailable (${res.status}).`);
            if (att.preview_kind === 'markdown' || att.preview_kind === 'html') {
              const txt = await res.text();
              if (model !== requestedModel) return;
              model.activeAttachmentPreview = { attachment: att, loading: false, error: null, textContent: txt, blobUrl: null };
            } else {
              const blob = await res.blob();
              const objUrl = URL.createObjectURL(blob);
              if (model !== requestedModel) {
                URL.revokeObjectURL(objUrl);
                return;
              }
              model.activeAttachmentPreview = { attachment: att, loading: false, error: null, textContent: null, blobUrl: objUrl };
            }
            const main1 = root.querySelector('main');
            if (main1) main1.innerHTML = renderSection(model);
          })
          .catch((err) => {
            if (model !== requestedModel) return;
            model.activeAttachmentPreview = { attachment: att, loading: false, error: err?.message || 'Preview failed.', textContent: null, blobUrl: null };
            const main1 = root.querySelector('main');
            if (main1) main1.innerHTML = renderSection(model);
          });
      }
      return;
    }
    if (model && action === 'download-attachment-safe') {
      const tid = btn.getAttribute('data-thread-id');
      const attId = btn.getAttribute('data-attachment-id');
      const fileName = btn.getAttribute('data-file-name') || 'artifact';
      if (tid && attId) {
        const headers = model.session?.token ? { Authorization: `Bearer ${model.session.token}` } : {};
        const dlUrl =
          api +
          model.base +
          'threads/' +
          encodeURIComponent(tid) +
          '/attachments/' +
          encodeURIComponent(attId) +
          '/content?download=1';
        void fetch(dlUrl, { headers })
          .then(async (res) => {
            if ([401, 403].includes(res.status)) return accessChanged(model.session);
            if (!res.ok) return;
            const blob = await res.blob();
            const obj = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = obj;
            link.download = fileName;
            document.body.append(link);
            link.click();
            link.remove();
            setTimeout(() => URL.revokeObjectURL(obj), 5000);
          })
          .catch(() => {});
      }
      return;
    }
    if (model && action === 'export-thread') {
      const tid = btn.getAttribute('data-thread-id');
      if (tid) {
        btn.disabled = true;
        void exportThreadBoundedJson(model, tid, request)
          .then((res) => refresh(`Exported ${res?.returned ?? 0} bounded message(s) from "${tid}" (audit logged).`))
          .catch((err) => [401, 403].includes(err.status) ? accessChanged(model.session) : refresh(err.serverError || err.message || 'Could not export thread.'));
      }
      return;
    }
    if (model && action === 'load-older-thread-messages') {
      const tid = btn.getAttribute('data-thread-id');
      const beforeSeq = btn.getAttribute('data-before-seq');
      if (tid && beforeSeq) {
        const requestedModel = model;
        btn.disabled = true;
        void request(
          model.base + 'threads/' + encodeURIComponent(tid) + '/messages?limit=100&before_seq=' + encodeURIComponent(beforeSeq),
          model.session,
          AbortSignal.timeout(12000),
        )
          .then((res) => {
            if (model !== requestedModel) return;
            const older = Array.isArray(res?.messages) ? res.messages : [];
            model.threadMessages = [...older, ...(model.threadMessages || [])];
            model.threadNextBeforeSeq = res?.next_before_seq ?? null;
            const main = root.querySelector('main');
            if (main) main.innerHTML = renderSection(model);
          })
          .catch(() => {
            btn.disabled = false;
          });
      }
      return;
    }
    if (model && action === 'load-more-threads') {
      const cursor = btn.getAttribute('data-cursor');
      if (cursor) {
        const requestedModel = model;
        btn.disabled = true;
        void request(
          model.base + 'threads?' + threadListQuery({ statusFilter: model.threadStatusFilter, search: model.threadSearch }, cursor),
          model.session,
          AbortSignal.timeout(12000),
        )
          .then((res) => {
            if (model !== requestedModel) return;
            const more = Array.isArray(res?.threads) ? res.threads : [];
            const seen = new Set((model.threads || []).map((t) => t.thread_id));
            model.threads = [...(model.threads || []), ...more.filter((t) => !seen.has(t.thread_id))];
            model.threadsNextCursor = res?.next_cursor ?? null;
            const main = root.querySelector('main');
            if (main) main.innerHTML = renderSection(model);
          })
          .catch(() => {
            btn.disabled = false;
          });
      }
      return;
    }
    if (model && ['new-task', 'access', 'message', 'invite', 'integrations-save'].includes(action)) {
      openComposer(root, model, action, drafts, refresh, readSession, accessChanged);
    }
    if (model && action === 'start-agent') {
      const slug = btn.getAttribute('data-agent-slug');
      const name = btn.getAttribute('data-agent-name') || slug;
      if (slug) openStartAgentDialog(root, model, [{ slug, name }], request, refresh, accessChanged);
    }
    if (model && action === 'start-selected-agents') {
      const specs = typeof root.__getSelectedAgentSpecs === 'function' ? root.__getSelectedAgentSpecs() : [];
      if (specs.length) openStartAgentDialog(root, model, specs, request, refresh, accessChanged);
    }
    if (model && action === 'stop-agent') {
      const agentId = btn.getAttribute('data-agent-id');
      const name = btn.getAttribute('data-agent-name') || agentId;
      if (!agentId) return;
      btn.disabled = true;
      void request(model.base + 'hosted-agents/' + encodeURIComponent(agentId), model.session, AbortSignal.timeout(12000), undefined, 'DELETE')
        .then(() => refresh(`Stopped hosted agent ${name}.`))
        .catch((err) => [401, 403].includes(err.status) ? accessChanged(model.session) : refresh(err.serverError || 'Could not stop hosted agent.'));
    }
    if (model && action === 'set-boss-agent') {
      const agentId = btn.getAttribute('data-agent-id');
      if (!agentId) return;
      btn.disabled = true;
      void request(model.base + 'boss-agent', model.session, AbortSignal.timeout(12000), { agent_id: agentId }, 'POST')
        .then(() => refresh('Appointed workspace Boss Agent.'))
        .catch((err) => [401, 403].includes(err.status) ? accessChanged(model.session) : refresh(err.serverError || 'Could not update Boss Agent.'));
    }
    if (model && action === 'set-agent-id') {
      openSetIdentityDialog(
        root,
        model,
        btn.getAttribute('data-agent-slug') || '',
        btn.getAttribute('data-agent-name') || '',
        btn.getAttribute('data-current-id') || '',
        request,
        refresh,
        accessChanged,
      );
    }
    if (model && action === 'add-provider-key') {
      openProviderKeyDialog(root, model, request, refresh, accessChanged);
    }
    if (model && action === 'revoke-provider-key') {
      const keyId = btn.getAttribute('data-key-id');
      if (!keyId) return;
      btn.disabled = true;
      void request(model.base + 'provider-keys/' + encodeURIComponent(keyId), model.session, AbortSignal.timeout(12000), undefined, 'DELETE')
        .then(() => refresh('Provider key revoked.'))
        .catch((err) => [401, 403].includes(err.status) ? accessChanged(model.session) : refresh(err.serverError || 'Could not revoke provider key.'));
    }
    if (model && ['draft-create', 'draft-import', 'draft-train', 'manage-drafts'].includes(action)) {
      const map = { 'draft-create': 'create', 'draft-import': 'import', 'draft-train': 'train', 'manage-drafts': 'manage' };
      openDraftDialog(root, model, map[action], request, refresh, accessChanged);
    }
    if (model && action === 'create-lobby') {
      openCreateLobbyDialog(root, model, request, (created) => {
        if (created?.lobby?.lobby_id) {
          if (created.token) {
            saveHostedSession({
              token: created.token,
              identityRef: created.lobby.created_by || model.session?.identityRef,
              lobbyId: created.lobby.lobby_id,
              isPlatformAdmin: Boolean(model.session?.isPlatformAdmin),
            });
          }
          navigate(pathFor(created.lobby.lobby_id, 'overview', '/?lobby=' + encodeURIComponent(created.lobby.lobby_id)));
        } else {
          void refresh('Workspace created.');
        }
      });
    }
    if (model && action === 'clear-messages') {
      btn.disabled = true;
      void request(model.base + 'messages/clear', model.session, AbortSignal.timeout(12000), {}, 'POST')
        .then(() => refresh('Workspace messages cleared.'))
        .catch((err) => [401, 403].includes(err.status) ? accessChanged(model.session) : refresh('Could not clear messages.'));
    }
    if (model && action === 'kb-config') openKbDialog(root, model, 'config', request, refresh, accessChanged);
    if (model && action === 'kb-upload') openKbDialog(root, model, 'upload', request, refresh, accessChanged);
    if (model && action === 'kb-sync') {
      btn.disabled = true;
      void request(model.base + 'kb/sync', model.session, AbortSignal.timeout(12000), {}, 'POST')
        .then(() => refresh('Knowledge Base sync queued.'))
        .catch((err) => refresh(err.serverError || 'Could not queue KB sync.'));
    }
    if (model && action === 'github-connect') {
      btn.disabled = true;
      void request(model.base + 'integrations/github/connect', model.session, AbortSignal.timeout(12000), {}, 'POST')
        .then((res) => {
          if (res?.install_url) window.open(res.install_url, '_blank', 'noopener,noreferrer');
          return refresh(res?.install_url ? 'Opened GitHub App install flow in a new tab. Return and click Refresh after authorizing.' : 'GitHub App is not configured on this server.');
        })
        .catch((err) => refresh(err.serverError || 'Could not start GitHub connection.'));
    }
    if (model && action === 'github-disconnect') {
      btn.disabled = true;
      void request(model.base + 'integrations/github', model.session, AbortSignal.timeout(12000), undefined, 'DELETE')
        .then(() => refresh('GitHub disconnected.'))
        .catch((err) => refresh(err.serverError || 'Could not disconnect GitHub.'));
    }
    if (model && action === 'repo-init') {
      btn.disabled = true;
      void request(model.base + 'repo/initialize', model.session, AbortSignal.timeout(25000), {}, 'POST')
        .then(() => refresh('Initialized Agent OS structure in connected repository.'))
        .catch((err) => refresh(err.serverError || 'Repository initialization failed.'));
    }
    if (model && action === 'repo-scaffold-ci') {
      btn.disabled = true;
      void request(model.base + 'repo/scaffold-ci', model.session, AbortSignal.timeout(20000), {}, 'POST')
        .then(() => refresh('Scaffolded GitHub Actions CI workflow in connected repository.'))
        .catch((err) => refresh(err.serverError || 'CI scaffold failed.'));
    }
    if (model && (action === 'repo-browse' || action === 'repo-nav')) {
      const box = root.querySelector('[data-repo-explorer]');
      if (box) void renderRepoBrowserInto(box, model, request, btn.getAttribute('data-repo-path') || '');
    }
    if (model && action === 'repo-file') {
      const filePath = btn.getAttribute('data-repo-path') || '';
      root.querySelectorAll('.p43-file-row.is-selected').forEach((r) => r.classList.remove('is-selected'));
      btn.closest('.p43-file-row')?.classList.add('is-selected');
      const box = root.querySelector('[data-repo-file-preview]');
      if (box) void renderRepoFileInto(box, model, request, filePath);
    }
    if (model && action === 'repo-copy-file') {
      const codeEl = root.querySelector('[data-repo-code-body]');
      if (codeEl && navigator.clipboard) {
        void navigator.clipboard.writeText(codeEl.textContent || '').then(() => {
          btn.textContent = 'Copied!';
          setTimeout(() => { if (btn.isConnected) btn.textContent = 'Copy'; }, 1800);
        }).catch(() => { /* ignore clipboard denial */ });
      }
    }
    if (model && action === 'repo-checks') {
      const box = root.querySelector('[data-repo-checks-panel]') || root.querySelector('[data-repo-explorer]');
      if (box) void renderRepoChecksInto(box, model, request);
    }
    if (model && action === 'revoke-wallet-lock') {
      const lockId = btn.getAttribute('data-lock-id');
      if (!lockId) return;
      btn.disabled = true;
      void request(model.base + 'agent-wallet-locks/' + encodeURIComponent(lockId) + '/revoke', model.session, AbortSignal.timeout(12000), {}, 'POST')
        .then(() => refresh('Agent wallet lock revoked.'))
        .catch((err) => refresh(err.serverError || 'Could not revoke wallet lock.'));
    }
    if (model && action === 'stop-all' && model.permissions?.canStopAll) {
      btn.disabled = true;
      const { session } = model;
      void request(model.base + 'stop-all', session, AbortSignal.timeout(12000), {})
        .then(() => refresh('Workspace agents paused.'))
        .catch((err) => [401, 403].includes(err.status) ? accessChanged(session) : refresh('Unable to confirm the pause. Check workspace activity.'));
    }
    if (model && (action === 'approve-req' || action === 'reject-req') && model.permissions?.canApprove) {
      const reqId = btn.getAttribute('data-req-id');
      if (!reqId || btn.disabled) return;
      const termsDigest = btn.getAttribute('data-terms-digest') || '';
      const decision = action === 'approve-req' ? 'approved' : 'rejected';
      const payload = hostedDecisionPayload(decision, termsDigest);
      if (!payload) return void refresh('Refresh the request terms before deciding.');
      const { base, session } = model;
      btn.closest('article').querySelectorAll('button').forEach((control) => { control.disabled = true; });
      void request(base + 'approvals/' + encodeURIComponent(reqId) + '/decide', session, AbortSignal.timeout(12000), payload)
        .then((result) => {
          if (!btn.isConnected) return;
          const recorded = result?.request;
          const confirmed = result?.ok && decisionMatchesReview(recorded, reqId, payload);
          return refresh(confirmed ? `Request ${decision}. Reference ${reqId}.`
            : 'Decision unconfirmed. Check the request receipt before retrying.');
        })
        .catch(async (err) => {
          if (!btn.isConnected) return;
          if ([401, 403].includes(err.status)) return accessChanged(session);
          // If the reply was lost, read the original record once. Never replay the decision.
          if (!err.status || err.status >= 500) {
            const record = await request(base + 'requests/' + encodeURIComponent(reqId) + '/receipt',
              session, AbortSignal.timeout(8000)).catch(() => null);
            if (!btn.isConnected) return;
            if (record?.ok && decisionMatchesReview(record, reqId, payload)) {
              return refresh(`Recovered request status · ${decision}. Reference ${reqId}.`);
            }
          }
          return refresh(err.status === 409 ? 'The request changed. Review its current terms before deciding.'
            : 'Decision unconfirmed. Check the request receipt before retrying.');
        });
    }
  });

  let searchTimer;
  root.addEventListener('change', (event) => {
    if (!model) return;
    const notifSel = event.target?.closest?.('[data-thread-notif-select]');
    if (notifSel) {
      const tid = notifSel.getAttribute('data-thread-id');
      const mode = notifSel.value;
      if (tid && ['follow', 'mentions_only', 'mute'].includes(mode)) {
        void request(
          model.base + 'threads/' + encodeURIComponent(tid) + '/notifications',
          model.session,
          AbortSignal.timeout(10000),
          { mode },
          'PUT',
        )
          .then(() => refresh(`Updated notifications for thread to "${mode}" (saved pin unchanged).`))
          .catch((err) => ([401, 403].includes(err.status) ? accessChanged(model.session) : null));
      }
    }
  });
  root.addEventListener('input', (event) => {
    if (!model) return;
    const el = event.target;
    if (el.matches('[data-plan-filter]')) {
      planFilterState = model.planFilter = el.value;
      // Replace only the result grid so typing preserves focus, caret and listeners.
      const next = document.createElement('template');
      next.innerHTML = renderPlanAndSprintsWorkspace(model);
      const board = next.content.querySelector('[data-kanban-board]');
      if (board) root.querySelector('[data-kanban-board]')?.replaceWith(board);
      return;
    }
    if (el.matches('[data-thread-search]')) threadSearchState = el.value;
    else if (el.matches('[data-project-search]')) projectSearchState = el.value;
    else if (el.matches('[data-memory-search]')) memorySearchState = el.value;
    else return;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      if (el.isConnected) void refresh();
    }, 220);
  });

  async function refresh(notice = '') {
    clearTimeout(searchTimer);
    const focused = document.activeElement;
    const restoreSearch = root.contains(focused) &&
      (focused.matches('[data-thread-search]') ? '[data-thread-search]' :
       focused.matches('[data-project-search]') ? '[data-project-search]' :
       focused.matches('[data-memory-search]') ? '[data-memory-search]' : null);
    const caret = restoreSearch ? focused.selectionStart : null;
    const seq = ++revision;
    stopHostedProcessFlowStream();
    pending?.abort();
    const controller = new AbortController();
    pending = controller;
    const timeout = setTimeout(() => controller.abort(), 12000);
    const route = parseSafePanelRoute(location);
    const viewParam = new URLSearchParams(location.search).get('view');
    if (route.section === 'flow' || viewParam === 'flow') threadsModeState = 'flow';
    else if (route.section === 'projects') threadsModeState = 'projects';
    route.section = normalizePanelSection(route.section);
    let session = readSession();
    if (session?.token !== draftOwner) {
      drafts.clear();
      processFlowUiState = createHostedProcessFlowState();
    }
    draftOwner = session?.token;
    const selected = new URLSearchParams(location.search).get('lobby');
    const back = `<a class="p39-btn-secondary" href="${esc(route.returnTo)}">Back to Lobby</a>`;
    model = null;
    root.innerHTML = `<p role="status">Loading workspace…</p>${back}`;
    try {
      const get = (path) => request(path, session, controller.signal);
      const rooms = hostedCollection(await get('/lobbies'), 'lobbies');
      if (seq !== revision) return;
      const room =
        rooms.find((l) => l.lobby_id === (selected || session?.lobbyId)) ||
        (!selected && (rooms.find((l) => l.visibility === 'public' && l.status === 'active') || rooms[0]));
      if (!room) {
        root.innerHTML = `<h1>${selected ? 'Workspace unavailable' : 'No workspaces available'}</h1>
          <div class="p39-hosted-actions">${back}${button('refresh', 'Refresh')}${button('signin', 'Sign in', true)}</div>`;
        return;
      }
      const id = encodeURIComponent(room.lobby_id);
      const base = '/lobbies/' + id + '/';
      let caps = await get('/session/capabilities?lobbyId=' + id);
      if (seq !== revision) return;

      // Cross-room seamless session exchange OR dead/expired token eviction (never show Sign out + Guest simultaneously!).
      let sessionNotice = notice;
      if (session?.token && !caps.authenticated) {
        if (caps.canExchangeSession) {
          const exchanged = await exchangeHostedSession(session, room.lobby_id, controller.signal);
          if (seq !== revision) return;
          if (exchanged.ok && exchanged.session) {
            session = exchanged.session;
            draftOwner = session.token;
            caps = await request('/session/capabilities?lobbyId=' + id, session, controller.signal);
            if (seq !== revision) return;
          } else if (exchanged.status === 401) {
            clearHostedSession();
            session = null;
            draftOwner = undefined;
            if (!sessionNotice) sessionNotice = 'Your previous session expired. Sign in again to access workspace controls.';
          }
        } else {
          // Token is expired, forged, or from a rotated server secret — evict cleanly so UI shows Sign in.
          clearHostedSession();
          session = null;
          draftOwner = undefined;
          if (!sessionNotice) sessionNotice = 'Your previous session expired. Sign in with Concordium Wallet or Passkey for owner controls.';
        }
      }

      if (caps.lobbyId !== room.lobby_id || !Array.isArray(caps.visibleTabs)) throw new Error('Unconfirmed workspace');
      const tabs = hostedTabs(caps);
      const role = caps.authenticated ? caps.role : 'guest';
      const reader = ['guest', 'visitor', 'invited'].includes(role);
      if (reader) drafts.clear();
      const permissions = reader ? {} : caps.permissions;
      const tab = tabs.find((t) => t.id === route.section)?.id;
      const link = (section, text, item) =>
        `<a data-panel-link href="${esc(pathFor(room.lobby_id, section, route.returnTo, item))}">${esc(text)}</a>`;
      const authedGet = (path) => request(path, session, controller.signal);
      const load = async (path, key = path) => hostedCollection(await authedGet(base + path), key);
      const [data, pendingRows] = await Promise.all([
        dataFor(tab, load, authedGet, base, permissions, role, {
          threadsMode: threadsModeState,
          processFlowUiState,
          activeProjectId: activeProjectIdState,
          projectSubView: projectSubViewState,
          projectSearch: projectSearchState,
          activeThreadId: activeThreadIdState,
          statusFilter: threadStatusFilterState,
          search: threadSearchState,
          subView: threadSubViewState,
          planSubTab: planSubTabState,
          planFilter: planFilterState,
          tasksLayout: tasksLayoutState,
          tasksStatusFilter: tasksStatusFilterState,
          memorySubTab: memorySubTabState,
          memorySearch: memorySearchState,
          kbQuery: kbQueryState,
          kbQueryResults: kbQueryResultsState,
          agentsSubTab: agentsSubTabState,
          activitySubTab: activitySubTabState,
        }),
        tab !== 'approvals' && tabs.some((t) => t.id === 'approvals')
          ? load('requests/pending', 'requests').catch((error) => {
              if ([401, 403].includes(error.status)) throw error;
              return null;
            })
          : null,
      ]);
      const pendingCount = (tab === 'approvals' ? data.rows : pendingRows)?.length;
      if (seq !== revision) return;
      if (data?.activeThreadId) activeThreadIdState = data.activeThreadId;
      if (data?.activeProjectId) activeProjectIdState = data.activeProjectId;
      model = { ...data, caps, room, route, role, session, permissions, link, tab, base, pendingCount };
      const title =
        role === 'invited'
          ? 'Invited · Read-only'
          : reader
            ? 'Guest · Read-only'
            : role === 'admin'
              ? 'Platform Admin'
              : role[0].toUpperCase() + role.slice(1);
      document.body.classList.toggle('p39-role-guest', reader);
      const legacyBanner =
        route.legacyRetiredNotice && !legacyNoticeDismissed
          ? `<aside class="p39-hosted-notice" role="status"><span>${esc(HOSTED_CAPABILITY_LABELS.legacyMigrationNotice)}</span>${button('dismiss-legacy-notice', 'Dismiss')}</aside>`
          : '';
      const isSignedInForRoom = Boolean(session?.token && caps.authenticated);
      const shortIdentity = caps.identityRef
        ? String(caps.identityRef).replace(/^did:ccd:(mainnet|testnet):/i, '').slice(0, 10) + '…'
        : '';

      const navGroups = [];
      for (const t of tabs) {
        const gName = t.group || 'Workspace';
        let g = navGroups.find((x) => x.name === gName);
        if (!g) {
          g = { name: gName, items: [] };
          navGroups.push(g);
        }
        g.items.push(t);
      }
      const groupedNavHtml = navGroups
        .map(
          (g) => `<div class="p43-nav-group" role="group" aria-label="${esc(g.name)}">
            <span class="p43-nav-group-label">${esc(g.name)}</span>
            ${g.items
              .map(
                (t) => `<a data-panel-link class="p39-role-tab" ${t.id === tab ? 'aria-current="page"' : ''}
                href="${esc(pathFor(room.lobby_id, t.id, route.returnTo))}"><span class="p39-role-tab-left">${esc(t.label)}</span>${
                  t.id === 'approvals' && pendingCount != null
                    ? `<span class="p39-hosted-pill" aria-label="${pendingCount} pending">${pendingCount}</span>`
                    : ''
                }</a>`,
              )
              .join('')}
          </div>`,
        )
        .join('');

      root.innerHTML = `
        <a class="p39-skip" href="#workspace">Skip to content</a>
        <header class="p39-topbar">
          <div class="p39-topbar-brand">
            <span class="p39-logo-badge">${BRAND_SVG}</span>
            <div>
              <p class="p39-brand">Agent OS Protocol</p>
              <h1>Hosted Panel</h1>
            </div>
          </div>
          <div class="p39-topbar-room">
            <label class="p39-room-select-label">
              <span>Workspace</span>
              <select name="room">${rooms
                .map(
                  (l) =>
                    `<option value="${esc(l.lobby_id)}" ${l === room ? 'selected' : ''}>${esc(l.name)} · ${l.visibility === 'public' ? 'Public' : 'Private'}</option>`,
                )
                .join('')}</select>
            </label>
            <div class="p39-hosted-actions" role="status">
              <span class="p39-hosted-pill p39-hosted-status">Connected</span>
              ${badge(title, !reader ? 'p39-pill-info' : '')}
              ${shortIdentity ? badge(shortIdentity) : ''}
              ${reader ? badge(HOSTED_CAPABILITY_LABELS.guestSpendPill) : ''}
            </div>
          </div>
          <div class="p39-hosted-actions">
            ${back}
            ${button('refresh', 'Refresh')}
            ${button('signin', isSignedInForRoom ? 'Sign out' : 'Sign in', !isSignedInForRoom)}
          </div>
        </header>
        ${legacyBanner}
        ${reader && !isSignedInForRoom ? `<aside class="p39-hosted-notice is-info"><span>${esc(HOSTED_CAPABILITY_LABELS.guestBanner)} Sign in with Concordium Wallet or Passkey to launch cloud agents and manage workspaces.</span>${button('signin', 'Sign in', true)}</aside>` : ''}
        <div class="p39-workspace-frame">
          <aside class="p39-sidebar">
            <nav aria-label="Workspace sections" class="p39-role-tablist">
              ${groupedNavHtml}
            </nav>
            <div class="p39-sidebar-card">
              <h3>Workspace Summary</h3>
              <div class="p39-sidebar-stat"><span>Visibility</span><strong>${room.visibility === 'public' ? 'Public' : 'Private'}</strong></div>
              <div class="p39-sidebar-stat"><span>Role</span><strong>${esc(title)}</strong></div>
              ${data.agents ? `<div class="p39-sidebar-stat"><span>Live agents</span><strong>${data.agents.length}</strong></div>` : ''}
              ${data.hostedAgents ? `<div class="p39-sidebar-stat"><span>Hosted running</span><strong>${data.hostedAgents.length}</strong></div>` : ''}
            </div>
          </aside>
          <main id="workspace" tabindex="-1">
            ${sessionNotice ? `<aside class="p39-hosted-notice is-info" role="status"><span>${esc(sessionNotice)}</span></aside>` : ''}
            ${renderSection(model)}
          </main>
        </div>
        <footer class="p39-footer">
          <span>${esc(HOSTED_CAPABILITY_LABELS.hostedModeBanner)}</span>
          <span>Apache-2.0 · Zero local install for cloud agents</span>
        </footer>`;
      root.querySelector('.p39-skip').addEventListener('click', (e) => {
        e.preventDefault();
        root.querySelector('main').focus();
      });
      root.querySelector('[name=room]').addEventListener('change', (e) =>
        navigate(pathFor(e.target.value, tab || 'overview', '/?lobby=' + encodeURIComponent(e.target.value))),
      );
      const nav = root.querySelector('nav');
      nav.addEventListener('keydown', (event) => {
        if (event.altKey || event.ctrlKey || event.metaKey) return;
        const links = [...nav.querySelectorAll('a')];
        const i = links.indexOf(document.activeElement);
        if (i < 0) return;
        const next = {
          Home: 0,
          End: links.length - 1,
          ArrowLeft: (i + links.length - 1) % links.length,
          ArrowUp: (i + links.length - 1) % links.length,
          ArrowRight: (i + 1) % links.length,
          ArrowDown: (i + 1) % links.length,
        }[event.key];
        if (typeof next === 'number') {
          event.preventDefault();
          links[next].focus();
        }
      });
      if (tab === 'agents' && !route.entityId && agentsSubTabState === 'roster') {
        installAgentsTable(root, model);
      } else if (tab === 'files' && model.github?.connected) {
        const explorerBox = root.querySelector('[data-repo-explorer]');
        if (explorerBox) void renderRepoBrowserInto(explorerBox, model, request, '');
      } else if (tab === 'threads' && threadsModeState === 'flow') {
        startHostedProcessFlowLiveStream(model);
      } else if (!['threads', 'memory', 'plan', 'files'].includes(tab)) {
        installList(root, model);
      }
      const search = restoreSearch && root.querySelector(restoreSearch);
      if (search) {
        search.focus();
        if (caret != null) search.setSelectionRange(caret, caret);
      } else if (seq > 1) root.querySelector('main').focus();
    } catch (error) {
      if (seq !== revision) return;
      model = null;
      if ([401, 403].includes(error.status)) {
        // Phase 42 B05: Revoked/expired access clears private drafts and evicts stale session immediately.
        drafts.clear();
        if (session?.token && readSession()?.token === session.token) {
          try { localStorage.removeItem('agentos.hosted.session'); } catch { /* ignore */ }
        }
      }
      const issue = describeRoleAccessError(error.status);
      root.innerHTML = `<h1>${esc(issue.headline)}</h1><p role="alert">${
        issue.allowRetry ? 'The workspace could not be loaded. Check your connection.' : esc(issue.detail)
      }</p>
        <div class="p39-hosted-actions">${back}${
        issue.allowRetry ? button('refresh', 'Retry', true) : button('signin', 'Sign in', true) + button('guest', 'Continue as guest')
      }</div>`;
    } finally {
      clearTimeout(timeout);
      if (pending === controller) pending = null;
    }
  }

  window.addEventListener('popstate', () => void refresh());
  window.addEventListener('storage', (event) => {
    if (event.key === null || event.key === 'agentos.hosted.session') void refresh();
  });
  window.addEventListener('hashchange', () => void refresh());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && model?.tab === 'threads' && threadsModeState === 'flow') {
      void refreshHostedProcessFlowInPlace(pfStreamGen);
    }
  });
  window.addEventListener('pageshow', (ev) => {
    if (ev.persisted && model?.tab === 'threads' && threadsModeState === 'flow') {
      void refreshHostedProcessFlowInPlace(pfStreamGen);
    }
  });
  await refresh();
}
