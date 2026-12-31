// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Strict-CSP interactive cloud views & dialogs for the modern Hosted Agent OS Panel.
 * Zero inline event handlers, zero eval, zero javascript: URLs.
 */

function esc(val) {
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

const label = (value) => String(value || '').replaceAll('_', ' ');
const idOf = (task) => task.task_id || task.id;
const agentName = (agent) => agent.display_name || agent.name || agent.agent_role || agent.slug || 'Specialist';

const pill = (text, tone = '') =>
  `<span class="p39-hosted-pill${tone ? ' ' + tone : ''}">${esc(text)}</span>`;

const btn = (action, text, variant = 'secondary', extraAttr = '') => {
  const cls = variant === 'primary'
    ? 'p39-btn-primary'
    : variant === 'danger'
      ? 'p39-btn-danger'
      : 'p39-btn-secondary';
  return `<button type="button" class="${cls}" data-action="${action}"${extraAttr ? ' ' + extraAttr : ''}>${esc(text)}</button>`;
};

const smBtn = (action, text, variant = 'secondary', extraAttr = '') => {
  const cls = variant === 'primary'
    ? 'p39-btn-primary p39-btn-sm'
    : variant === 'danger'
      ? 'p39-btn-danger p39-btn-sm'
      : 'p39-btn-secondary p39-btn-sm';
  return `<button type="button" class="${cls}" data-action="${action}"${extraAttr ? ' ' + extraAttr : ''}>${esc(text)}</button>`;
};

export function renderAgentsControlCenter(m) {
  const canManage = Boolean(m.permissions?.canStopAll || m.permissions?.canManageIntegrations);
  const liveAgents = Array.isArray(m.agents) ? m.agents : [];
  const catalog = Array.isArray(m.catalog) ? m.catalog : [];
  const hostedList = Array.isArray(m.hostedAgents) ? m.hostedAgents : [];
  const providerKeys = Array.isArray(m.providerKeys) ? m.providerKeys : [];
  const drafts = Array.isArray(m.drafts) ? m.drafts : [];
  const github = m.github || {};

  const liveByRole = new Map();
  const liveById = new Map();
  for (const a of liveAgents) {
    if (a.agent_id) liveById.set(a.agent_id, a);
    if (a.agent_role) liveByRole.set(a.agent_role, a);
  }
  const hostedById = new Set(hostedList.map((h) => h.agent_id));
  const hostedByRole = new Map();
  for (const h of hostedList) {
    if (h.role) hostedByRole.set(h.role, h.agent_id);
  }

  // Merge live agents + full canonical catalog so every running agent AND every launchable specialist is visible.
  const merged = [];
  const seenSlugs = new Set();
  for (const def of catalog) {
    const slug = def.slug || def.id || def.name;
    if (!slug) continue;
    seenSlugs.add(slug);
    const live = liveByRole.get(slug) || null;
    const hostedId = live && hostedById.has(live.agent_id) ? live.agent_id : hostedByRole.get(slug) || null;
    merged.push({
      slug,
      name: live?.display_name || def.name || slug,
      scope: def.scope || def.description || def.role || 'Specialist agent definition',
      identity: live?.identity_ref || def.identity || null,
      verified: Boolean(live?.identity_verified || (def.identity && /^did:/i.test(def.identity))),
      online: Boolean(live),
      hostedId,
      agentId: live?.agent_id || hostedId || null,
      status: live ? (live.status || 'online') : 'stopped',
      isBoss: Boolean(live?.is_boss || (m.room?.boss_agent_id && live?.agent_id === m.room.boss_agent_id)),
      runtime: live?.runtime || def.runtime || 'api',
      model: live?.model || def.model || '—',
      category: def.category || 'specialist',
    });
  }
  for (const live of liveAgents) {
    const slug = live.agent_role || live.agent_id;
    if (!slug || seenSlugs.has(slug)) continue;
    merged.push({
      slug,
      name: agentName(live),
      scope: live.cwd || 'Connected live workspace specialist',
      identity: live.identity_ref || null,
      verified: Boolean(live.identity_verified),
      online: true,
      hostedId: hostedById.has(live.agent_id) ? live.agent_id : null,
      agentId: live.agent_id,
      status: live.status || 'online',
      isBoss: Boolean(live.is_boss),
      runtime: live.runtime || 'ws',
      model: live.model || '—',
      category: 'live',
    });
  }
  // Sort online/hosted agents to the top, then alphabetical.
  merged.sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    if (a.isBoss !== b.isBoss) return a.isBoss ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  const onlineCount = liveAgents.length;
  const totalCount = Math.max(merged.length, onlineCount);
  const runningHostedCount = hostedList.length;

  const ownerToolbar = canManage
    ? `
      <div class="p39-toolbar">
        <div class="p39-toolbar-group">
          ${smBtn('start-selected-agents', 'Start Selected (0)', 'primary', 'disabled data-start-selected-btn')}
          ${smBtn('stop-all', 'Stop All', 'danger')}
          ${smBtn('select-all-agents', 'Select Visible')}
          ${smBtn('deselect-all-agents', 'Deselect All')}
        </div>
        <div class="p39-toolbar-group">
          ${smBtn('draft-create', 'Create Agent')}
          ${smBtn('draft-import', 'Import Agent')}
          ${smBtn('draft-train', 'Train Agent')}
          ${smBtn('manage-drafts', `Drafts (${drafts.length})`)}
          ${smBtn('add-provider-key', 'Configure Provider Keys')}
        </div>
      </div>
    `
    : `
      <aside class="p39-hosted-notice is-info">
        <span><strong>Read-only workspace preview.</strong> Sign in as workspace owner with Concordium Wallet or Passkey to start cloud agents, configure encrypted provider keys, connect GitHub, or create custom specialists.</span>
        ${!m.session?.token ? smBtn('signin', 'Sign in to launch agents', 'primary') : ''}
      </aside>
    `;

  const providerKeyRows = providerKeys.length
    ? providerKeys
        .map(
          (k) => `
          <tr>
            <td><strong>${esc(k.provider)}</strong></td>
            <td class="p39-mono">${esc(k.masked_key || k.hint || 'Configured (sealed)')}</td>
            <td>${esc(k.model || 'Default')}</td>
            <td>${esc(k.scope || 'lobby')}${k.agent_ref ? ` · ${esc(k.agent_ref)}` : ''}</td>
            <td class="p39-mono">${esc(k.base_url || 'Default endpoint')}</td>
            <td>${canManage ? smBtn('revoke-provider-key', 'Revoke', 'danger', `data-key-id="${esc(k.id)}"`) : '—'}</td>
          </tr>
        `,
        )
        .join('')
    : '<tr><td colspan="6">No provider keys configured yet. Add an Anthropic, OpenAI, Gemini, Meta Muse Standard, xAI/Grok, OpenRouter, or custom key to launch hosted cloud agents.</td></tr>';

  const providerDisclosure = canManage
    ? `
      <details class="p39-disclosure" ${providerKeys.length === 0 ? 'open' : ''}>
        <summary>Provider Keys (Server-Side Encrypted Custody) · ${providerKeys.length} configured</summary>
        <div class="p39-hosted-banner" style="margin-bottom:10px;">
          <p>Keys are sealed at rest on the server and never returned in plaintext. Choose a lobby-wide default or per-agent override.</p>
          ${smBtn('add-provider-key', '+ Add Provider Key', 'primary')}
        </div>
        <div class="p39-table-wrap">
          <table class="p39-table">
            <thead>
              <tr><th>Provider</th><th>Key Hint</th><th>Default Model</th><th>Scope</th><th>Base URL</th><th>Action</th></tr>
            </thead>
            <tbody>${providerKeyRows}</tbody>
          </table>
        </div>
      </details>
    `
    : '';

  const githubHint = canManage && !github.connected
    ? `<aside class="p39-hosted-notice"><span>No GitHub repository connected yet. Connect GitHub in Integrations to let hosted agents inspect files, open PRs, and persist bound Agent DIDs.</span>${m.link('integrations', 'Connect GitHub →')}</aside>`
    : '';

  return `
    <div class="p39-hosted-banner">
      <div>
        <h2>Cloud Agent Team &amp; Catalog</h2>
        <p>Start server-side specialist agents directly in the browser — zero local install needed.</p>
      </div>
      <div class="p39-hosted-actions">
        ${m.permissions?.canCreateTask ? btn('new-task', 'Assign task', 'primary') : ''}
      </div>
    </div>

    <div class="p39-kpi-grid">
      <div class="p39-kpi-card">
        <span class="p39-kpi-label">Agents Online</span>
        <span class="p39-kpi-value">${onlineCount} / ${totalCount}</span>
        <span class="p39-kpi-sub">Connected in ${esc(m.room.name)}</span>
      </div>
      <div class="p39-kpi-card">
        <span class="p39-kpi-label">Hosted Cloud Agents</span>
        <span class="p39-kpi-value">${runningHostedCount}</span>
        <span class="p39-kpi-sub">Running server-side</span>
      </div>
      <div class="p39-kpi-card">
        <span class="p39-kpi-label">Provider Keys</span>
        <span class="p39-kpi-value">${canManage ? providerKeys.length : 'Owner'}</span>
        <span class="p39-kpi-sub">${canManage ? (providerKeys.length ? 'Encrypted custody ready' : 'Configure key to start') : 'Server-sealed custody'}</span>
      </div>
      <div class="p39-kpi-card">
        <span class="p39-kpi-label">Connected Repo</span>
        <span class="p39-kpi-value" style="font-size:17px;">${esc(github.connected ? (github.repo || 'Connected') : 'Not linked')}</span>
        <span class="p39-kpi-sub">${esc(github.connected ? `Branch: ${github.branch || 'main'}` : 'Optional · Integrations tab')}</span>
      </div>
    </div>

    ${m.ownerships?.length ? `
      <details class="p39-disclosure" data-testid="agent-human-owners" ${m.ownerships.some(r => !r.privileged_actions_enabled) ? 'open' : ''}>
        <summary>Human owners (${m.ownerships.length})</summary>
        <ul class="agent-owner-list">
          ${m.ownerships.map(r => `<li><strong>${esc(r.agent_id)}</strong> · ${
            r.privileged_actions_enabled && r.owned_by_human_id
              ? `Verified owner · ${esc(r.owned_by_human_id)}`
              : `${r.ownership_status === 'ambiguous' ? 'Ambiguous' : 'Unclaimed'} · Privileged actions disabled`
          }</li>`).join('')}
        </ul>
      </details>` : ''}
    ${ownerToolbar}
    ${githubHint}

    <div class="p39-toolbar">
      <div class="p39-toolbar-group" style="flex:1 1 280px;">
        <input class="p39-search-input" type="search" data-agent-search placeholder="Search ${totalCount} agents by name, slug, or scope…" autocomplete="off">
        <select data-agent-status-filter style="width:auto; min-width:170px;">
          <option value="all">All specialists (${totalCount})</option>
          <option value="online">Online / Running (${onlineCount})</option>
          <option value="stopped">Stopped (${Math.max(0, totalCount - onlineCount)})</option>
        </select>
      </div>
      <p data-agent-table-count role="status"></p>
    </div>

    <div class="p39-table-wrap">
      <table class="p39-table">
        <thead>
          <tr>
            ${canManage ? '<th style="width:36px;">Sel</th>' : ''}
            <th>Agent</th>
            <th>Scope</th>
            <th>Identity</th>
            <th>Status</th>
            <th>Runtime / Model</th>
            <th>Action</th>
          </tr>
        </thead>
        <tbody data-agent-tbody></tbody>
      </table>
    </div>
    <div class="p39-hosted-actions">
      ${smBtn('agents-more', 'Load more agents')}
    </div>

    ${providerDisclosure}
  `;
}

export function installAgentsTable(root, m) {
  const tbody = root.querySelector('[data-agent-tbody]');
  if (!tbody) return;
  const searchEl = root.querySelector('[data-agent-search]');
  const filterEl = root.querySelector('[data-agent-status-filter]');
  const countEl = root.querySelector('[data-agent-table-count]');
  const moreBtn = root.querySelector('[data-action="agents-more"]');
  const startSelBtn = root.querySelector('[data-start-selected-btn]');
  const canManage = Boolean(m.permissions?.canStopAll || m.permissions?.canManageIntegrations);

  const liveAgents = Array.isArray(m.agents) ? m.agents : [];
  const catalog = Array.isArray(m.catalog) ? m.catalog : [];
  const hostedList = Array.isArray(m.hostedAgents) ? m.hostedAgents : [];

  const liveByRole = new Map();
  for (const a of liveAgents) if (a.agent_role) liveByRole.set(a.agent_role, a);
  const hostedById = new Set(hostedList.map((h) => h.agent_id));
  const hostedByRole = new Map();
  for (const h of hostedList) if (h.role) hostedByRole.set(h.role, h.agent_id);

  const rows = [];
  const seen = new Set();
  for (const def of catalog) {
    const slug = def.slug || def.id || def.name;
    if (!slug) continue;
    seen.add(slug);
    const live = liveByRole.get(slug) || null;
    const hostedId = live && hostedById.has(live.agent_id) ? live.agent_id : hostedByRole.get(slug) || null;
    rows.push({
      slug,
      name: live?.display_name || def.name || slug,
      scope: def.scope || def.description || 'Specialist agent definition',
      identity: live?.identity_ref || def.identity || null,
      verified: Boolean(live?.identity_verified || (def.identity && /^did:/i.test(def.identity))),
      online: Boolean(live),
      hostedId,
      agentId: live?.agent_id || hostedId || null,
      status: live ? (live.status || 'online') : 'stopped',
      isBoss: Boolean(live?.is_boss || (m.room?.boss_agent_id && live?.agent_id === m.room.boss_agent_id)),
      runtime: live?.runtime || def.runtime || 'api',
      model: live?.model || def.model || '—',
    });
  }
  for (const live of liveAgents) {
    const slug = live.agent_role || live.agent_id;
    if (!slug || seen.has(slug)) continue;
    rows.push({
      slug,
      name: agentName(live),
      scope: live.cwd || 'Connected live workspace specialist',
      identity: live.identity_ref || null,
      verified: Boolean(live.identity_verified),
      online: true,
      hostedId: hostedById.has(live.agent_id) ? live.agent_id : null,
      agentId: live.agent_id,
      status: live.status || 'online',
      isBoss: Boolean(live.is_boss),
      runtime: live.runtime || 'ws',
      model: live.model || '—',
    });
  }
  rows.sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    if (a.isBoss !== b.isBoss) return a.isBoss ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  const selectedSlugs = new Set();
  let limit = 30;
  let visibleRows = rows;

  function syncSelectedButton() {
    if (!startSelBtn) return;
    startSelBtn.textContent = `Start Selected (${selectedSlugs.size})`;
    startSelBtn.disabled = selectedSlugs.size === 0;
  }

  function draw() {
    const q = (searchEl?.value || '').trim().toLowerCase();
    const statusMode = filterEl?.value || 'all';
    visibleRows = rows.filter((r) => {
      if (statusMode === 'online' && !r.online) return false;
      if (statusMode === 'stopped' && r.online) return false;
      if (!q) return true;
      return (
        r.name.toLowerCase().includes(q) ||
        r.slug.toLowerCase().includes(q) ||
        r.scope.toLowerCase().includes(q)
      );
    });

    const shown = visibleRows.slice(0, limit);
    if (!shown.length) {
      tbody.innerHTML = `<tr><td colspan="${canManage ? 7 : 6}">No agents match your filter.</td></tr>`;
    } else {
      tbody.innerHTML = shown
        .map((r) => {
          const idBadge = r.verified
            ? pill('Verified DID', 'p39-pill-ok')
            : r.identity
              ? pill('DID bound', 'p39-pill-info')
              : pill('Unverified', 'p39-pill-warn');
          const statusHtml = r.online
            ? `<span class="p39-dot is-live"></span><strong>${esc(label(r.status))}</strong>`
            : `<span class="p39-dot is-stopped"></span>stopped`;
          const bossTag = r.isBoss ? ` ${pill('BOSS', 'p39-pill-warn')}` : '';
          const hostedTag = r.hostedId ? ` ${pill('Hosted', 'p39-hosted-status')}` : '';
          const nameCell = r.agentId ? m.link('agents', r.name, r.agentId) : `<span>${esc(r.name)}</span>`;

          let actionHtml = '';
          if (canManage) {
            const parts = [];
            if (r.hostedId) {
              parts.push(smBtn('stop-agent', 'Stop', 'danger', `data-agent-id="${esc(r.hostedId)}" data-agent-name="${esc(r.name)}"`));
            } else {
              parts.push(smBtn('start-agent', 'Start', 'primary', `data-agent-slug="${esc(r.slug)}" data-agent-name="${esc(r.name)}"`));
            }
            if (r.online && r.agentId && !r.isBoss) {
              parts.push(smBtn('set-boss-agent', 'Set Boss', 'secondary', `data-agent-id="${esc(r.agentId)}"`));
            }
            parts.push(smBtn('set-agent-id', 'Set ID', 'secondary', `data-agent-slug="${esc(r.slug)}" data-agent-name="${esc(r.name)}" data-current-id="${esc(r.identity || '')}"`));
            actionHtml = `<div class="p43-action-row">${parts.join('')}</div>`;
          } else {
            actionHtml = r.agentId ? m.link('agents', 'Inspect', r.agentId) : pill('Catalog', '');
          }

          return `
            <tr>
              ${canManage ? `<td><input type="checkbox" data-agent-check="${esc(r.slug)}" ${selectedSlugs.has(r.slug) ? 'checked' : ''} ${r.hostedId ? 'disabled' : ''}></td>` : ''}
              <td>
                <div class="p39-agent-cell-name">${nameCell}${bossTag}${hostedTag}</div>
                <div class="p39-mono" style="color:var(--p41-grey);">${esc(r.slug)}</div>
              </td>
              <td><div class="p39-agent-cell-scope">${esc(r.scope)}</div></td>
              <td>${idBadge}</td>
              <td>${statusHtml}</td>
              <td class="p39-mono">${esc(r.runtime)} · ${esc(r.model)}</td>
              <td>${actionHtml}</td>
            </tr>
          `;
        })
        .join('');
    }
    if (countEl) {
      countEl.textContent = `Showing ${shown.length} of ${visibleRows.length} specialists`;
    }
    if (moreBtn) {
      moreBtn.hidden = visibleRows.length <= limit;
    }
    syncSelectedButton();
  }

  tbody.addEventListener('change', (ev) => {
    const chk = ev.target.closest('input[data-agent-check]');
    if (!chk) return;
    const slug = chk.getAttribute('data-agent-check');
    if (chk.checked) selectedSlugs.add(slug);
    else selectedSlugs.delete(slug);
    syncSelectedButton();
  });

  searchEl?.addEventListener('input', () => {
    limit = 30;
    draw();
  });
  filterEl?.addEventListener('change', () => {
    limit = 30;
    draw();
  });
  moreBtn?.addEventListener('click', () => {
    limit += 40;
    draw();
  });

  root.querySelector('[data-action="select-all-agents"]')?.addEventListener('click', () => {
    for (const r of visibleRows.slice(0, limit)) {
      if (!r.hostedId) selectedSlugs.add(r.slug);
    }
    draw();
  });
  root.querySelector('[data-action="deselect-all-agents"]')?.addEventListener('click', () => {
    selectedSlugs.clear();
    draw();
  });

  // Expose selected list getter on root for batch launch handler.
  root.__getSelectedAgentSpecs = () =>
    rows.filter((r) => selectedSlugs.has(r.slug)).map((r) => ({ slug: r.slug, name: r.name }));

  draw();
}

export function renderTasksExtensions(m) {
  const canManage = Boolean(m.permissions?.canStopAll || m.permissions?.canManageIntegrations);
  const gantt = m.gantt || null;
  const scheduled = m.scheduled || null;

  const phases = Array.isArray(gantt?.phases) ? gantt.phases : [];
  const ganttHtml = phases.length
    ? phases
        .map((p) => {
          const total = Math.max(1, Number(p.sprintCount || p.tasks?.length || 1));
          const done = Number(p.completedSprints || 0);
          const pct = Math.min(100, Math.round((done / total) * 100));
          return `
            <article>
              <div class="p39-hosted-banner">
                <h3>${esc(p.name)}</h3>
                ${pill(`${done}/${total} complete · ${label(p.status)}`, pct === 100 ? 'p39-pill-ok' : 'p39-pill-info')}
              </div>
              <div class="p39-progress-track" style="margin:8px 0;"><div class="p39-progress-fill" style="width:${pct}%"></div></div>
              ${(p.tasks || [])
                .slice(0, 8)
                .map((t) => `<p class="p39-mono">• ${esc(t.name)} — ${esc(label(t.status))}</p>`)
                .join('')}
            </article>
          `;
        })
        .join('')
    : '<p class="p39-empty">No Sprint / Gantt phases found yet. Assign tasks or connect a GitHub repository with <code>agent-os/planning.json</code>.</p>';

  const schedTasks = Array.isArray(scheduled?.tasks) ? scheduled.tasks : [];
  const schedHtml = schedTasks.length
    ? schedTasks
        .map(
          (t) => `
          <article>
            <div class="p39-hosted-banner">
              <h3>${esc(t.name)}</h3>
              ${pill(t.config?.enabled ? `Enabled · ${t.config.time_utc || 'UTC'}` : 'Disabled', t.config?.enabled ? 'p39-pill-ok' : '')}
            </div>
            <p>${esc(t.config?.description || 'Scheduled cloud workflow')}</p>
          </article>
        `,
        )
        .join('')
    : '<p class="p39-empty">Connect a GitHub repository in Integrations to configure scheduled cloud automations.</p>';

  if (!canManage && !phases.length) return '';

  return `
    <div class="p39-card-grid-2">
      <section class="p39-card">
        <div class="p39-hosted-banner">
          <h3>Sprint &amp; Gantt Progress</h3>
          ${gantt?.repo ? pill(gantt.repo, 'p39-pill-info') : ''}
        </div>
        ${ganttHtml}
      </section>
      ${
        canManage
          ? `<section class="p39-card">
              <div class="p39-hosted-banner">
                <h3>Scheduled Automations</h3>
                ${pill(scheduled?.repoConfigured ? 'Repo configured' : 'Default schedule', scheduled?.repoConfigured ? 'p39-pill-ok' : '')}
              </div>
              ${schedHtml}
            </section>`
          : ''
      }
    </div>
  `;
}

export function renderKnowledgeBaseSection(m) {
  const canManage = Boolean(m.permissions?.canStopAll || m.permissions?.canManageIntegrations);
  if (!canManage) return '';
  const kb = m.kb || null;
  const jobs = Array.isArray(m.kbJobs) ? m.kbJobs : [];
  return `
    <details class="p39-disclosure">
      <summary>Shared Knowledge Base &amp; Document Ingestion · ${jobs.length} sync job(s)</summary>
      <div class="p39-hosted-banner" style="margin-bottom:10px;">
        <p>${
          kb
            ? `Repository: <code>${esc(kb.repository_url)}</code> (${esc(kb.branch || 'main')} · path <code>${esc(kb.kb_root_path || 'kb')}</code>)`
            : 'No Knowledge Base repository configured yet. Files shared in Messages or uploaded here are automatically indexed for your cloud agents.'
        }</p>
        <div class="p39-hosted-actions">
          ${smBtn('kb-config', kb ? 'Edit KB Repo' : 'Configure KB Repo')}
          ${smBtn('kb-upload', 'Upload Document', 'primary')}
          ${smBtn('kb-sync', 'Sync Now')}
        </div>
      </div>
      ${
        jobs.length
          ? `<div class="p39-table-wrap"><table class="p39-table"><thead><tr><th>Job</th><th>Source</th><th>Status</th><th>Updated</th></tr></thead><tbody>${jobs
              .slice(0, 10)
              .map(
                (j) =>
                  `<tr><td class="p39-mono">${esc(j.id)}</td><td>${esc(j.source_provider || 'upload')}</td><td>${pill(label(j.status), j.status === 'committed' ? 'p39-pill-ok' : j.status === 'failed' ? 'p39-pill-danger' : 'p39-pill-info')}</td><td>${hostedTime(j.updated_at || j.created_at)}</td></tr>`,
              )
              .join('')}</tbody></table></div>`
          : '<p>No Knowledge Base jobs yet.</p>'
      }
    </details>
  `;
}

export function renderIntegrationsWorkspace(m) {
  const grants = m.permissions || {};
  const canManage = Boolean(grants.canManageIntegrations);
  const github = m.github || {};
  const providerKeys = Array.isArray(m.providerKeys) ? m.providerKeys : [];
  const controls = m.hostedControls || null;
  const repoOptions = Array.isArray(github.repos) ? github.repos : [];

  const ghCard = github.connected
    ? `
      <div class="p39-hosted-banner">
        <div>
          <h3>GitHub Repository Connected</h3>
          <p>Account: <strong>${esc(github.account || 'Connected')}</strong> · Repo: <code>${esc(github.repo || 'Select a repository')}</code> · Branch: <code>${esc(github.branch || 'main')}</code></p>
        </div>
        ${pill(github.initialized ? 'Agent OS Initialized' : 'Connected', 'p39-pill-ok')}
      </div>
      ${
        canManage
          ? `
            <form data-github-repo-form style="grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); align-items:end;">
              <label>Repository (owner/repo)
                ${
                  repoOptions.length
                    ? `<select name="repo">${repoOptions
                        .map((r) => {
                          const full = typeof r === 'string' ? r : r.full_name || r.name || '';
                          return `<option value="${esc(full)}" ${full === github.repo ? 'selected' : ''}>${esc(full)}</option>`;
                        })
                        .join('')}</select>`
                    : `<input name="repo" value="${esc(github.repo || '')}" placeholder="owner/repo" required>`
                }
              </label>
              <label>Branch
                <input name="branch" value="${esc(github.branch || 'main')}" placeholder="main">
              </label>
              <button type="submit" class="p39-btn-primary">Select Repository</button>
            </form>
            <div class="p39-hosted-actions">
              ${smBtn('repo-browse', 'Browse Repo Files', 'primary')}
              ${smBtn('repo-checks', 'View CI Checks')}
              ${smBtn('repo-init', 'Initialize Agent OS in Repo')}
              ${smBtn('repo-scaffold-ci', 'Scaffold GitHub CI')}
              ${smBtn('github-disconnect', 'Disconnect GitHub', 'danger')}
            </div>
            <div data-repo-checks-panel></div>
            <div class="p43-files-split">
              <section class="p39-card" data-repo-explorer>
                <p class="p39-empty">Click <strong>Browse Repo Files</strong> above to inspect <code class="p39-mono">${esc(github.repo || 'repository')}</code>.</p>
              </section>
              <section class="p39-card p43-code-viewer-pane" data-repo-file-preview>
                <h3>Code Viewer</h3>
                <p class="p39-empty">Select any file from the tree on the left to inspect its contents here.</p>
              </section>
            </div>
          `
          : ''
      }
    `
    : `
      <div class="p39-hosted-banner">
        <div>
          <h3>GitHub App &amp; Cloud Repository</h3>
          <p>Connect a GitHub repository so hosted cloud agents can read code, open pull requests, run CI checks, and store bound Agent DIDs.</p>
        </div>
        ${pill(github.configured ? 'Ready to connect' : 'App not configured on server', github.configured ? 'p39-pill-info' : 'p39-pill-warn')}
      </div>
      <div class="p39-hosted-actions">
        ${canManage ? btn('github-connect', 'Connect GitHub Repository', 'primary') : ''}
      </div>
    `;

  const providerRows = providerKeys.length
    ? providerKeys
        .map(
          (k) => `
          <tr>
            <td><strong>${esc(k.provider)}</strong></td>
            <td class="p39-mono">${esc(k.masked_key || k.hint || 'Sealed')}</td>
            <td>${esc(k.model || 'Default')}</td>
            <td>${esc(k.scope || 'lobby')}</td>
            <td>${canManage ? smBtn('revoke-provider-key', 'Revoke', 'danger', `data-key-id="${esc(k.id)}"`) : '—'}</td>
          </tr>
        `,
        )
        .join('')
    : '<tr><td colspan="5">No provider keys configured yet.</td></tr>';

  const policy = controls?.policy || null;
  const controlsSummary = policy
    ? `<p>Max concurrent runs: <strong>${esc(policy.maxConcurrentRuns ?? '—')}</strong> · Daily run cap: <strong>${esc(policy.maxRunsPerDay ?? '—')}</strong> · Max run duration: <strong>${esc(policy.maxRunDurationMs ? Math.round(policy.maxRunDurationMs / 1000) + 's' : '—')}</strong></p>`
    : '<p>Server-enforced hosted execution safeguards active for this workspace.</p>';

  return `
    <div class="p39-hosted-banner">
      <div>
        <h2>Integrations, Repository &amp; Cloud Custody</h2>
        <p>Manage GitHub repository access, server-encrypted LLM provider keys, cloud controls, and webhooks for <strong>${esc(m.room.name)}</strong>. Local files and terminal PTY require the Desktop app.</p>
      </div>
      <div class="p39-hosted-actions">
        ${canManage ? btn('integrations-save', 'Configure hosted integrations', 'primary') : ''}
        <a class="p39-btn-secondary" href="https://agent-os-protocol.com/download/" target="_blank" rel="noopener noreferrer">Download Desktop App</a>
      </div>
    </div>

    <section class="p39-card">${ghCard}</section>

    <section class="p39-card">
      <div class="p39-hosted-banner">
        <div>
          <h3>Provider Keys (Server-Side Encrypted Custody)</h3>
          <p>Bring your own Anthropic, OpenAI, Gemini, Meta Muse Standard, xAI / Grok, OpenRouter, or OpenAI-compatible API key (BYOK · metered) to power cloud agents. Desktop-local harnesses (Google Antigravity <code>agy</code>/ACP, legacy Gemini CLI, Claude Code CLI, Codex CLI, Local Offline LLMs) stay on Desktop only and never transfer local sessions to cloud.</p>
        </div>
        ${canManage ? smBtn('add-provider-key', '+ Add Provider Key', 'primary') : ''}
      </div>
      <div class="p39-table-wrap">
        <table class="p39-table">
          <thead><tr><th>Provider</th><th>Key Hint</th><th>Model</th><th>Scope</th><th>Action</th></tr></thead>
          <tbody>${providerRows}</tbody>
        </table>
      </div>
    </section>

    <section class="p39-card">
      <div class="p39-hosted-banner">
        <h3>Hosted Controls &amp; Cloud Sandbox Limits</h3>
        ${pill('Browse only · $0 default', 'p39-hosted-status')}
      </div>
      ${controlsSummary}
    </section>
  `;
}

export function renderTeamWalletsSection(m) {
  const canManage = Boolean(m.permissions?.canManageTeam);
  if (!canManage) return '';
  const wallets = Array.isArray(m.linkedWallets) ? m.linkedWallets : [];
  const locks = Array.isArray(m.walletLocks) ? m.walletLocks : [];
  return `
    <section class="p39-card">
      <div class="p39-hosted-banner">
        <div>
          <h3>Multi-Wallet Links &amp; Agent Spend Locks</h3>
          <p>Visible balances never authorize spending. All payment signing hands off to the isolated Agent Wallet origin.</p>
        </div>
        <div class="p39-hosted-actions">
          ${smBtn('create-lobby', '+ New Workspace')}
          <a class="p39-btn-secondary p39-btn-sm" href="https://wallet.agent-os-protocol.com/" target="_blank" rel="noopener noreferrer">Open Isolated Agent Wallet</a>
        </div>
      </div>
      ${
        wallets.length
          ? `<div class="p39-table-wrap"><table class="p39-table"><thead><tr><th>Family</th><th>Chain</th><th>Address</th><th>Label</th></tr></thead><tbody>${wallets
              .map(
                (w) =>
                  `<tr><td><strong>${esc(String(w.family || '').toUpperCase())}</strong></td><td class="p39-mono">${esc(w.chain)}</td><td class="p39-mono">${esc(w.address)}</td><td>${esc(w.label || 'Linked wallet')}</td></tr>`,
              )
              .join('')}</tbody></table></div>`
          : '<p>No external EVM or Solana wallets linked in this workspace yet.</p>'
      }
      ${
        locks.length
          ? `<div class="p39-table-wrap"><table class="p39-table"><thead><tr><th>Agent Lock</th><th>Rails</th><th>Status</th><th>Action</th></tr></thead><tbody>${locks
              .map(
                (s) =>
                  `<tr><td><strong>${esc(s.agentName || s.agentSlug)}</strong></td><td>${esc((s.boundWallets || []).length || 1)}</td><td>${pill(s.revoked ? 'Revoked' : s.frozen ? 'Frozen' : 'Active', s.revoked ? 'p39-pill-danger' : s.frozen ? 'p39-pill-warn' : 'p39-pill-ok')}</td><td>${!s.revoked ? smBtn('revoke-wallet-lock', 'Revoke', 'danger', `data-lock-id="${esc(s.sessionId)}"`) : '—'}</td></tr>`,
              )
              .join('')}</tbody></table></div>`
          : ''
      }
    </section>
  `;
}

export function openStartAgentDialog(root, m, specs, requestFn, reload, accessChanged) {
  const providerKeys = Array.isArray(m.providerKeys) ? m.providerKeys : [];
  const multi = specs.length > 1;
  const first = specs[0] || { slug: 'backend-specialist', name: 'Hosted Agent' };
  const dialog = document.createElement('dialog');
  dialog.setAttribute('aria-labelledby', 'start-agent-title');

  const providerOptions = providerKeys.length
    ? [...new Set(providerKeys.map((k) => k.provider))]
        .map((p) => `<option value="${esc(p)}">${esc(p)}</option>`)
        .join('')
    : ['anthropic', 'openai', 'gemini', 'meta', 'xai', 'openrouter', 'custom']
        .map((p) => `<option value="${p}">${p}</option>`)
        .join('');

  dialog.innerHTML = `<form>
    <h2 id="start-agent-title">${multi ? `Start ${specs.length} Cloud Agents` : `Start ${esc(first.name)}`}</h2>
    <p>Launch server-side in <strong>${esc(m.room.name)}</strong> using your encrypted lobby provider key.</p>
    ${providerKeys.length === 0 ? '<p role="alert">No provider key is configured yet. Add one first in Provider Keys before launching.</p>' : ''}
    ${!multi ? `<label>Display name / nickname<input name="name" value="${esc(first.name)}" maxlength="120" required></label>` : ''}
    <label>Model provider<select name="provider" required>${providerOptions}</select></label>
    <label>Model override (optional)<input name="model" placeholder="Leave blank for provider key default"></label>
    <p role="alert" data-err></p>
    <div class="p39-hosted-actions">
      <button type="submit" class="p39-btn-primary">${multi ? `Start ${specs.length} Agents` : 'Start Cloud Agent'}</button>
      <button type="button" class="p39-btn-secondary" data-cancel>Cancel</button>
    </div>
  </form>`;
  root.append(dialog);
  const form = dialog.querySelector('form');
  const errEl = form.querySelector('[data-err]');
  const submitBtn = form.querySelector('[type="submit"]');
  const cancelBtn = form.querySelector('[data-cancel]');
  cancelBtn.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    errEl.textContent = '';
    const fd = new FormData(form);
    const provider = String(fd.get('provider') || 'anthropic').trim();
    const model = String(fd.get('model') || '').trim();
    const customName = String(fd.get('name') || '').trim();
    submitBtn.disabled = cancelBtn.disabled = true;
    submitBtn.textContent = 'Starting…';
    try {
      let launched = 0;
      for (const spec of specs) {
        await requestFn(
          m.base + 'hosted-agents',
          m.session,
          AbortSignal.timeout(20000),
          {
            name: !multi && customName ? customName : spec.name,
            agent_role: spec.slug,
            provider,
            ...(model ? { model } : {}),
          },
          'POST',
        );
        launched += 1;
      }
      if (!dialog.isConnected) return;
      dialog.close();
      void reload(launched === 1 ? `Started hosted agent ${first.name}.` : `Started ${launched} hosted cloud agents.`);
    } catch (err) {
      cancelBtn.disabled = false;
      submitBtn.disabled = false;
      submitBtn.textContent = multi ? `Start ${specs.length} Agents` : 'Start Cloud Agent';
      if ([401, 403].includes(err.status)) {
        dialog.close();
        accessChanged(m.session);
        return;
      }
      errEl.textContent = err.serverError || err.message || 'Could not start hosted agent.';
    }
  });
  dialog.showModal();
}

export function openProviderKeyDialog(root, m, requestFn, reload, accessChanged) {
  const dialog = document.createElement('dialog');
  dialog.setAttribute('aria-labelledby', 'pk-title');
  dialog.innerHTML = `<form>
    <h2 id="pk-title">Configure Encrypted Provider Key</h2>
    <p>Sealed at rest on the server for <strong>${esc(m.room.name)}</strong>. Never echoed back in plaintext.</p>
    <label>Provider
      <select name="provider" required>
        <option value="anthropic">Anthropic (Claude · BYOK API)</option>
        <option value="openai">OpenAI (GPT · BYOK API)</option>
        <option value="gemini">Google Gemini Developer API (BYOK API)</option>
        <option value="meta">Meta Muse Standard (api.meta.ai · BYOK API)</option>
        <option value="xai">xAI / Grok (api.x.ai · BYOK API)</option>
        <option value="openrouter">OpenRouter (BYOK API)</option>
        <option value="custom">Custom OpenAI-Compatible (BYOK API)</option>
      </select>
    </label>
    <p class="p39-muted" style="font-size:0.8rem">Google Antigravity (<code>agy</code>/ACP), legacy Gemini CLI, Claude Code CLI, Codex CLI &amp; Local Offline LLMs are Desktop-only and never run via Hosted keys.</p>
    <label>API Key<input name="api_key" type="password" required autocomplete="off" placeholder="sk-... / xai-... / META_API_KEY"></label>
    <label>Default Model (optional)<input name="model" placeholder="e.g. muse-spark-1.3, grok-4, claude-sonnet-4-6, gpt-4o"></label>
    <label>Base URL (optional, for custom/compatible endpoints)<input name="base_url" placeholder="https://api.example.com/v1"></label>
    <p role="alert" data-err></p>
    <div class="p39-hosted-actions">
      <button type="submit" class="p39-btn-primary">Save Encrypted Key</button>
      <button type="button" class="p39-btn-secondary" data-cancel>Cancel</button>
    </div>
  </form>`;
  root.append(dialog);
  const form = dialog.querySelector('form');
  const errEl = form.querySelector('[data-err]');
  const submitBtn = form.querySelector('[type="submit"]');
  const cancelBtn = form.querySelector('[data-cancel]');
  cancelBtn.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    errEl.textContent = '';
    const fd = new FormData(form);
    submitBtn.disabled = cancelBtn.disabled = true;
    submitBtn.textContent = 'Sealing…';
    try {
      await requestFn(
        m.base + 'provider-keys',
        m.session,
        AbortSignal.timeout(12000),
        {
          provider: String(fd.get('provider') || '').trim(),
          api_key: String(fd.get('api_key') || '').trim(),
          model: String(fd.get('model') || '').trim() || undefined,
          base_url: String(fd.get('base_url') || '').trim() || undefined,
        },
        'POST',
      );
      if (!dialog.isConnected) return;
      dialog.close();
      void reload('Encrypted provider key saved.');
    } catch (err) {
      cancelBtn.disabled = false;
      submitBtn.disabled = false;
      submitBtn.textContent = 'Save Encrypted Key';
      if ([401, 403].includes(err.status)) {
        dialog.close();
        accessChanged(m.session);
        return;
      }
      errEl.textContent = err.serverError || err.message || 'Could not save provider key.';
    }
  });
  dialog.showModal();
}

export function openDraftDialog(root, m, kind, requestFn, reload, accessChanged) {
  const dialog = document.createElement('dialog');
  dialog.setAttribute('aria-labelledby', 'draft-title');
  if (kind === 'manage') {
    const drafts = Array.isArray(m.drafts) ? m.drafts : [];
    const listHtml = drafts.length
      ? drafts
          .map(
            (d) => `
            <article>
              <div class="p39-hosted-banner">
                <h3>${esc(d.title)} <span class="p39-mono">(${esc(d.slug)})</span></h3>
                ${pill(`${d.kind} · ${d.status}`, d.status === 'active' ? 'p39-pill-ok' : 'p39-pill-info')}
              </div>
              <div class="p39-hosted-actions" style="margin-top:8px;">
                ${d.status === 'draft' ? smBtn('activate-draft', 'Activate', 'primary', `data-draft-id="${esc(d.id)}" data-draft-kind="${esc(d.kind)}"`) : ''}
                ${d.status === 'active' ? smBtn('retire-draft', 'Retire', 'danger', `data-draft-id="${esc(d.id)}"`) : ''}
              </div>
            </article>
          `,
          )
          .join('')
      : '<p>No custom agent drafts saved yet. Use Create Agent, Import Agent, or Train Agent first.</p>';
    dialog.innerHTML = `<div style="display:grid;gap:12px;">
      <h2 id="draft-title">Manage Agent Drafts</h2>
      ${listHtml}
      <p role="alert" data-err></p>
      <div class="p39-hosted-actions"><button type="button" class="p39-btn-secondary" data-cancel>Close</button></div>
    </div>`;
    root.append(dialog);
    dialog.querySelector('[data-cancel]').addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', () => dialog.remove());
    dialog.addEventListener('click', async (ev) => {
      const actBtn = ev.target.closest('button[data-draft-id]');
      if (!actBtn) return;
      const action = actBtn.dataset.action === 'activate-draft' ? 'activate' : 'retire';
      const id = actBtn.getAttribute('data-draft-id');
      const dKind = actBtn.getAttribute('data-draft-kind');
      actBtn.disabled = true;
      try {
        await requestFn(
          m.base + 'roster-drafts',
          m.session,
          AbortSignal.timeout(12000),
          { action, id, ...(action === 'activate' && dKind !== 'train' ? { confirmTools: true } : {}) },
          'POST',
        );
        dialog.close();
        void reload(`Draft ${action === 'activate' ? 'activated' : 'retired'}.`);
      } catch (err) {
        actBtn.disabled = false;
        dialog.querySelector('[data-err]').textContent = err.serverError || err.message || 'Draft update failed.';
      }
    });
    dialog.showModal();
    return;
  }

  const heading = kind === 'import' ? 'Import Agent from GitHub' : kind === 'train' ? 'Train Installed Specialist' : 'Create Custom Cloud Agent';
  const catalogSlugs = (m.catalog || []).map((c) => c.slug).filter(Boolean);
  dialog.innerHTML = `<form>
    <h2 id="draft-title">${esc(heading)}</h2>
    ${
      kind === 'train' && catalogSlugs.length
        ? `<label>Target installed agent<select name="slug" required>${catalogSlugs.map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join('')}</select></label>`
        : `<label>Agent slug (lowercase letters, digits, hyphens)<input name="slug" pattern="[a-z][a-z0-9\\-]{1,63}" required placeholder="e.g. release-steward"></label>`
    }
    <label>Title<input name="title" required maxlength="120" placeholder="Specialist title"></label>
    ${kind === 'import' ? '<label>Pinned GitHub raw/file URL<input name="source" required placeholder="https://github.com/owner/repo/blob/<sha>/agent.md"></label>' : ''}
    ${kind !== 'train' ? '<label>Hosted tool scope<select name="tools"><option value="read-only">Read-only (recommended)</option><option value="standard">Standard workspace tools</option></select></label>' : ''}
    <label>${kind === 'train' ? 'Training guidance & lessons' : 'System instructions & scope'}<textarea name="content" rows="5" required placeholder="Define clear responsibilities, checks, and constraints (never paste secrets)..."></textarea></label>
    <p role="alert" data-err></p>
    <div class="p39-hosted-actions">
      <button type="submit" class="p39-btn-primary">Save Draft</button>
      <button type="button" class="p39-btn-secondary" data-cancel>Cancel</button>
    </div>
  </form>`;
  root.append(dialog);
  const form = dialog.querySelector('form');
  const errEl = form.querySelector('[data-err]');
  const submitBtn = form.querySelector('[type="submit"]');
  const cancelBtn = form.querySelector('[data-cancel]');
  cancelBtn.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    errEl.textContent = '';
    const fd = new FormData(form);
    submitBtn.disabled = cancelBtn.disabled = true;
    submitBtn.textContent = 'Saving…';
    try {
      await requestFn(
        m.base + 'roster-drafts',
        m.session,
        AbortSignal.timeout(12000),
        {
          action: 'save',
          kind,
          slug: String(fd.get('slug') || '').trim(),
          title: String(fd.get('title') || '').trim(),
          content: String(fd.get('content') || '').trim(),
          ...(kind === 'import' ? { source: String(fd.get('source') || '').trim() } : {}),
          ...(kind !== 'train' ? { tools: String(fd.get('tools') || 'read-only') } : {}),
        },
        'POST',
      );
      if (!dialog.isConnected) return;
      dialog.close();
      void reload('Agent draft saved. Open Drafts to review or activate it.');
    } catch (err) {
      cancelBtn.disabled = false;
      submitBtn.disabled = false;
      submitBtn.textContent = 'Save Draft';
      if ([401, 403].includes(err.status)) {
        dialog.close();
        accessChanged(m.session);
        return;
      }
      errEl.textContent = err.serverError || err.message || 'Could not save draft.';
    }
  });
  dialog.showModal();
}

export function openSetIdentityDialog(root, m, slug, name, currentId, requestFn, reload, accessChanged) {
  const dialog = document.createElement('dialog');
  dialog.setAttribute('aria-labelledby', 'set-id-title');
  dialog.innerHTML = `<form>
    <h2 id="set-id-title">Bind Agent DID · ${esc(name)}</h2>
    <p>Persists <code>Identity: did:...</code> in <code>agent-os/sub-agents/agents/${esc(slug)}.md</code> inside your connected GitHub repository.</p>
    <label>Agent DID<input name="identity" required value="${esc(currentId || '')}" placeholder="did:ccd:mainnet:..."></label>
    <p role="alert" data-err></p>
    <div class="p39-hosted-actions">
      <button type="submit" class="p39-btn-primary">Save Identity</button>
      <button type="button" class="p39-btn-secondary" data-cancel>Cancel</button>
    </div>
  </form>`;
  root.append(dialog);
  const form = dialog.querySelector('form');
  const errEl = form.querySelector('[data-err]');
  const submitBtn = form.querySelector('[type="submit"]');
  const cancelBtn = form.querySelector('[data-cancel]');
  cancelBtn.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    errEl.textContent = '';
    const identity = String(new FormData(form).get('identity') || '').trim();
    submitBtn.disabled = cancelBtn.disabled = true;
    try {
      await requestFn(
        m.base + 'agents/' + encodeURIComponent(slug) + '/identity',
        m.session,
        AbortSignal.timeout(15000),
        { identity },
        'POST',
      );
      if (!dialog.isConnected) return;
      dialog.close();
      void reload(`Bound DID for ${name}.`);
    } catch (err) {
      cancelBtn.disabled = false;
      submitBtn.disabled = false;
      if ([401, 403].includes(err.status)) {
        dialog.close();
        accessChanged(m.session);
        return;
      }
      errEl.textContent = err.serverError || err.message || 'Could not update Agent DID.';
    }
  });
  dialog.showModal();
}

export function openCreateLobbyDialog(root, m, requestFn, onCreated) {
  const dialog = document.createElement('dialog');
  dialog.setAttribute('aria-labelledby', 'new-lobby-title');
  dialog.innerHTML = `<form>
    <h2 id="new-lobby-title">Create New Hosted Workspace</h2>
    <p>Create a new public or private invite-only Swarm Lobby owned by your authenticated identity.</p>
    <label>Workspace name<input name="name" required maxlength="120" placeholder="e.g. Engineering Cloud Team"></label>
    <label>Visibility
      <select name="visibility">
        <option value="private">Private (invite-only)</option>
        <option value="public">Public (read-only observable)</option>
      </select>
    </label>
    <label>Agent admission policy
      <select name="join_policy">
        <option value="none">Open (any joined agent)</option>
        <option value="registered">Registered Agent DID</option>
        <option value="allowlisted">Allowlisted DIDs only</option>
      </select>
    </label>
    <p role="alert" data-err></p>
    <div class="p39-hosted-actions">
      <button type="submit" class="p39-btn-primary">Create Workspace</button>
      <button type="button" class="p39-btn-secondary" data-cancel>Cancel</button>
    </div>
  </form>`;
  root.append(dialog);
  const form = dialog.querySelector('form');
  const errEl = form.querySelector('[data-err]');
  const submitBtn = form.querySelector('[type="submit"]');
  const cancelBtn = form.querySelector('[data-cancel]');
  cancelBtn.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    errEl.textContent = '';
    const fd = new FormData(form);
    submitBtn.disabled = cancelBtn.disabled = true;
    try {
      const res = await requestFn(
        '/lobbies',
        m.session,
        AbortSignal.timeout(12000),
        {
          name: String(fd.get('name') || '').trim(),
          visibility: String(fd.get('visibility') || 'private'),
          join_policy: String(fd.get('join_policy') || 'none'),
          auth_lobby_id: m.session?.lobbyId || m.room.lobby_id,
        },
        'POST',
      );
      if (!dialog.isConnected) return;
      dialog.close();
      onCreated(res);
    } catch (err) {
      cancelBtn.disabled = false;
      submitBtn.disabled = false;
      errEl.textContent = err.serverError || err.message || 'Could not create workspace.';
    }
  });
  dialog.showModal();
}

export async function renderRepoBrowserInto(container, m, requestFn, currentPath = '') {
  container.innerHTML = '<p role="status">Loading repository tree…</p>';
  try {
    const res = await requestFn(
      `${m.base}repo/tree?path=${encodeURIComponent(currentPath)}`,
      m.session,
      AbortSignal.timeout(15000),
    );
    const entries = Array.isArray(res?.entries) ? res.entries : [];
    const sorted = [...entries].sort((a, b) => {
      if ((a.type === 'dir') !== (b.type === 'dir')) return a.type === 'dir' ? -1 : 1;
      return String(a.name || a.path).localeCompare(String(b.name || b.path));
    });
    const parentPath = currentPath.includes('/') ? currentPath.slice(0, currentPath.lastIndexOf('/')) : '';
    container.innerHTML = `
      <div class="p39-hosted-banner" style="margin-bottom:8px;">
        <p class="p39-mono"><strong>/${esc(currentPath)}</strong></p>
        ${currentPath ? smBtn('repo-nav', '← Up', 'secondary', `data-repo-path="${esc(parentPath)}"`) : ''}
      </div>
      <div class="p39-table-wrap">
        <table class="p39-table">
          <thead><tr><th>Name</th><th>Type</th><th>Action</th></tr></thead>
          <tbody>
            ${
              sorted.length
                ? sorted
                    .map(
                      (e) =>
                        `<tr class="p43-file-row" data-file-row="${esc(e.path)}"><td class="p39-mono">${esc(e.name || e.path)}</td><td>${esc(e.type || 'file')}</td><td>${
                          e.type === 'dir'
                            ? smBtn('repo-nav', 'Open folder', 'secondary', `data-repo-path="${esc(e.path)}"`)
                            : smBtn('repo-file', 'Read file', 'secondary', `data-repo-path="${esc(e.path)}"`)
                        }</td></tr>`,
                    )
                    .join('')
                : '<tr><td colspan="3">Empty directory.</td></tr>'
            }
          </tbody>
        </table>
      </div>
    `;
  } catch (err) {
    container.innerHTML = `<p role="alert">${esc(err.serverError || err.message || 'Could not load repository files.')}</p>`;
  }
}

export async function renderRepoFileInto(container, m, requestFn, filePath) {
  container.innerHTML = `
    <div class="p39-hosted-banner">
      <h3>Code Viewer</h3>
      ${pill(filePath, 'p39-pill-info')}
    </div>
    <p role="status">Reading file…</p>
  `;
  try {
    const res = await requestFn(
      `${m.base}repo/file?path=${encodeURIComponent(filePath)}`,
      m.session,
      AbortSignal.timeout(15000),
    );
    const content = typeof res?.content === 'string' ? res.content : JSON.stringify(res, null, 2);
    const linesCount = content ? content.split(/\r?\n/).length : 0;
    const clipped = content.slice(0, 60000);
    container.innerHTML = `
      <div class="p39-hosted-banner" style="margin-bottom:8px;">
        <div>
          <h3>Code Viewer</h3>
          <p class="p39-mono">${esc(filePath)} · ${linesCount} line${linesCount === 1 ? '' : 's'}</p>
        </div>
        <div class="p39-hosted-actions">
          ${smBtn('repo-copy-file', 'Copy', 'secondary')}
        </div>
      </div>
      <pre class="p39-code-view" data-repo-code-body>${esc(clipped)}</pre>
    `;
  } catch (err) {
    container.innerHTML = `
      <div class="p39-hosted-banner"><h3>Code Viewer</h3></div>
      <p role="alert">${esc(err.serverError || err.message || 'Could not read file.')}</p>
    `;
  }
}

export async function renderRepoChecksInto(container, m, requestFn) {
  container.innerHTML = '<p role="status">Loading CI check runs…</p>';
  try {
    const ref = m.github?.branch || 'main';
    const res = await requestFn(
      `${m.base}repo/checks?ref=${encodeURIComponent(ref)}`,
      m.session,
      AbortSignal.timeout(15000),
    );
    const runs = Array.isArray(res?.runs) ? res.runs : Array.isArray(res?.check_runs) ? res.check_runs : [];
    container.innerHTML = `
      <div class="p39-card" style="margin-top:8px;">
        <div class="p39-hosted-banner">
          <h4>CI Checks · ${esc(ref)}</h4>
          ${pill(res?.state || res?.conclusion || (runs.length ? `${runs.length} checks` : 'No checks'), res?.conclusion === 'success' ? 'p39-pill-ok' : 'p39-pill-info')}
        </div>
        ${
          runs.length
            ? runs.map((r) => `<p class="p39-mono">• ${esc(r.name)} — ${esc(r.conclusion || r.status || 'pending')}</p>`).join('')
            : '<p>No check runs found on this branch yet.</p>'
        }
      </div>
    `;
  } catch (err) {
    container.innerHTML = `<p role="alert">${esc(err.serverError || err.message || 'Could not load CI checks.')}</p>`;
  }
}

export function openKbDialog(root, m, mode, requestFn, reload, accessChanged) {
  const dialog = document.createElement('dialog');
  dialog.setAttribute('aria-labelledby', 'kb-dialog-title');
  if (mode === 'upload') {
    dialog.innerHTML = `<form>
      <h2 id="kb-dialog-title">Upload Document to Shared Knowledge Base</h2>
      <p>Documents are parsed and indexed for all agents working in <strong>${esc(m.room.name)}</strong>.</p>
      <label>Choose file (up to 4 MB)<input type="file" name="file" required></label>
      <p role="alert" data-err></p>
      <div class="p39-hosted-actions">
        <button type="submit" class="p39-btn-primary">Upload &amp; Index</button>
        <button type="button" class="p39-btn-secondary" data-cancel>Cancel</button>
      </div>
    </form>`;
  } else {
    dialog.innerHTML = `<form>
      <h2 id="kb-dialog-title">Configure Shared Knowledge Base</h2>
      <label>Repository URL<input name="repository_url" required value="${esc(m.kb?.repository_url || (m.github?.repo ? `https://github.com/${m.github.repo}` : ''))}" placeholder="https://github.com/owner/repo"></label>
      <label>Branch<input name="branch" value="${esc(m.kb?.branch || m.github?.branch || 'main')}"></label>
      <label>KB root path<input name="kb_root_path" value="${esc(m.kb?.kb_root_path || 'kb')}"></label>
      <p role="alert" data-err></p>
      <div class="p39-hosted-actions">
        <button type="submit" class="p39-btn-primary">Save KB Settings</button>
        <button type="button" class="p39-btn-secondary" data-cancel>Cancel</button>
      </div>
    </form>`;
  }
  root.append(dialog);
  const form = dialog.querySelector('form');
  const errEl = form.querySelector('[data-err]');
  const submitBtn = form.querySelector('[type="submit"]');
  const cancelBtn = form.querySelector('[data-cancel]');
  cancelBtn.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    errEl.textContent = '';
    submitBtn.disabled = cancelBtn.disabled = true;
    try {
      if (mode === 'upload') {
        const file = form.querySelector('input[type="file"]').files[0];
        if (!file || !file.size || file.size > 4 * 1024 * 1024) {
          throw new Error('Select a non-empty file up to 4 MB.');
        }
        const bytes = new Uint8Array(await file.arrayBuffer());
        let binary = '';
        for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
        await requestFn(
          m.base + 'kb/upload',
          m.session,
          AbortSignal.timeout(20000),
          { file_name: file.name, mime_type: file.type || 'text/plain', file_content: btoa(binary) },
          'POST',
        );
      } else {
        const fd = new FormData(form);
        await requestFn(
          m.base + 'kb',
          m.session,
          AbortSignal.timeout(12000),
          {
            repository_url: String(fd.get('repository_url') || '').trim(),
            branch: String(fd.get('branch') || 'main').trim(),
            kb_root_path: String(fd.get('kb_root_path') || 'kb').trim(),
          },
          'POST',
        );
      }
      if (!dialog.isConnected) return;
      dialog.close();
      void reload(mode === 'upload' ? 'Document queued for Knowledge Base indexing.' : 'Knowledge Base settings updated.');
    } catch (err) {
      cancelBtn.disabled = false;
      submitBtn.disabled = false;
      if ([401, 403].includes(err.status)) {
        dialog.close();
        accessChanged(m.session);
        return;
      }
      errEl.textContent = err.serverError || err.message || 'Knowledge Base request failed.';
    }
  });
  dialog.showModal();
}
