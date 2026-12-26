// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 47 / Sprint 47.0.0 (WP-B) — Strict-CSP Hosted Panel Projects Workspace (`DESIGN.md` native).
 *
 * Zero inline event handlers, zero eval, zero javascript: URLs.
 * - Left Pane: Bounded Project list (with Private / Public-Redacted, Status & Boss badges, search, + New Project)
 * - Right Pane: Project Header (Goal, Appointed Boss + runtime, Roster chips, Cost / $0 boundary,
 *   "Hosted cloud · continues server-side" boundary pill, 1-click Pause / Resume / Complete / Archive)
 *   + Progressive Disclosure Sub-views:
 *     1. Root Thread (interactive coordination feed + composer)
 *     2. Child Threads & Work Units (DAG / durable Outbox workers with truthful states, assignee, reviewer, lease/revision)
 *     3. Requests & Approvals (Boss coordination triage vs. Human-only single-use DecisionReceipt boundary)
 *     4. Shared Context & Forge Dataset (extensible slot for WP-C)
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
  const d = new Date(value);
  if (!Number.isFinite(d.getTime())) return '';
  return `<time datetime="${d.toISOString()}">${esc(d.toLocaleString())}</time>`;
}

const pill = (text, tone = '') =>
  `<span class="p39-hosted-pill${tone ? ' ' + tone : ''}">${esc(text)}</span>`;

const smBtn = (action, text, variant = 'secondary', extraAttr = '') => {
  const cls = variant === 'primary'
    ? 'p39-btn-primary p39-btn-sm'
    : variant === 'danger'
      ? 'p39-btn-danger p39-btn-sm'
      : 'p39-btn-secondary p39-btn-sm';
  return `<button type="button" class="${cls}" data-action="${action}"${extraAttr ? ' ' + extraAttr : ''}>${esc(text)}</button>`;
};

function statusTone(status) {
  switch (String(status || '').toLowerCase()) {
    case 'active':
    case 'completed':
    case 'approved':
      return 'p39-pill-ok';
    case 'paused':
    case 'blocked':
    case 'in_review':
    case 'pending':
      return 'p39-pill-warn';
    case 'failed':
    case 'cancelled':
    case 'rejected':
    case 'archived':
      return 'p39-pill-danger';
    default:
      return '';
  }
}

export function renderProjectsWorkspace(m) {
  const projects = Array.isArray(m.projects) ? m.projects : [];
  const activeProjectId = m.activeProjectId || projects[0]?.project_id || null;
  const board = m.activeProjectBoard || null;
  const activeProject = board?.project || projects.find((p) => p.project_id === activeProjectId) || null;
  const subView = m.projectSubView || 'root';
  const canManage = Boolean(m.permissions?.canManageThreads || m.permissions?.canStopAll || m.role === 'owner' || m.role === 'admin');
  const canWrite = Boolean(canManage || m.role === 'member');
  const searchVal = m.projectSearch || '';

  const listHtml = projects.length
    ? projects
        .map((p) => {
          const selected = activeProject && p.project_id === activeProject.project_id;
          return `
            <button type="button" class="p43-thread-item${selected ? ' is-selected' : ''}" data-action="select-project" data-project-id="${esc(p.project_id)}" aria-current="${selected ? 'true' : 'false'}">
              <div class="p43-thread-item-top">
                <strong class="p43-thread-title">${esc(p.name)}</strong>
                ${pill(p.status || 'active', statusTone(p.status))}
              </div>
              <p class="p43-thread-preview">${esc(p.goal || '')}</p>
              <div class="p43-thread-badges">
                ${p.visibility === 'public_redacted' ? pill('Public Redacted', 'p39-pill-info') : pill('Private')}
                ${p.redacted ? pill('Read-only Summary') : pill(p.boss_agent_id ? `Boss: ${p.boss_agent_id}` : 'Direct Roster')}
                ${!p.redacted && Array.isArray(p.selected_roster_ids) ? pill(`${p.selected_roster_ids.length} specialists`) : ''}
              </div>
              <div class="p43-thread-meta">rev ${esc(String(p.revision ?? 1))} · ${hostedTime(p.updated_at || p.created_at)}</div>
            </button>
          `;
        })
        .join('')
    : '<p class="p39-empty">No projects yet. Create a Project to coordinate specialists from a single Root Thread with scoped DAG tasks and approvals.</p>';

  let detailHtml = '<div class="p43-thread-empty"><p class="p39-empty">Select a Project on the left or create a new Project to start orchestrating work.</p></div>';

  if (activeProject) {
    const isRedacted = activeProject.redacted === true;
    const isArchived = activeProject.status === 'archived';
    const isPaused = activeProject.status === 'paused';
    const rosterIds = Array.isArray(activeProject.selected_roster_ids) ? activeProject.selected_roster_ids : [];
    const outbox = Array.isArray(board?.outbox) ? board.outbox : [];
    const childThreads = Array.isArray(board?.child_threads) ? board.child_threads : [];
    const requests = Array.isArray(board?.requests) ? board.requests : [];
    const rootMessages = Array.isArray(m.projectRootMessages) ? m.projectRootMessages : [];
    const readiness = board?.completion_readiness || { ready: true, blocking_work_units: [], blocking_requests: [] };
    const totalEstCost = outbox.reduce((acc, o) => acc + (Number(o.estimated_cost_usd) || 0), 0);
    const activeCount = outbox.filter((o) => o.status === 'active' || o.status === 'in_review').length;
    const pendingReqCount = requests.filter((r) => r.status === 'pending' || r.status === 'quorum_pending').length;

    const headerActions = !isRedacted && canManage
      ? `<div class="p43-header-actions">
          ${!isArchived && !isPaused ? smBtn('project-lifecycle', 'Pause Project', 'secondary', `data-project-id="${esc(activeProject.project_id)}" data-lifecycle="pause" data-rev="${esc(String(activeProject.revision))}"`) : ''}
          ${isPaused ? smBtn('project-lifecycle', 'Resume Project', 'primary', `data-project-id="${esc(activeProject.project_id)}" data-lifecycle="resume" data-rev="${esc(String(activeProject.revision))}"`) : ''}
          ${!isArchived && activeProject.status !== 'completed' ? smBtn('project-lifecycle', 'Complete', 'secondary', `data-project-id="${esc(activeProject.project_id)}" data-lifecycle="complete" data-rev="${esc(String(activeProject.revision))}"`) : ''}
          ${!isArchived ? smBtn('project-lifecycle', 'Archive', 'danger', `data-project-id="${esc(activeProject.project_id)}" data-lifecycle="archive" data-rev="${esc(String(activeProject.revision))}"`) : ''}
          ${smBtn('project-export', 'Export JSON', 'secondary', `data-project-id="${esc(activeProject.project_id)}"`)}
        </div>`
      : '';

    const subTabs = !isRedacted
      ? `<div class="p43-subtabs" role="tablist" aria-label="Project sections">
          ${[
            ['root', 'Root Thread'],
            ['dag', `Tasks & Outbox (${outbox.length})`],
            ['children', `Child Threads (${childThreads.length})`],
            ['requests', `Requests (${pendingReqCount})`],
          ]
            .map(
              ([id, lbl]) =>
                `<button type="button" class="p43-subtab${subView === id ? ' is-active' : ''}" data-action="project-subview" data-subview="${id}" aria-pressed="${subView === id ? 'true' : 'false'}">${esc(lbl)}</button>`,
            )
            .join('')}
        </div>`
      : '';

    let bodyHtml = '';
    if (isRedacted) {
      bodyHtml = `<div class="p39-card" role="region" aria-label="Public redacted project summary">
        <p class="p39-note"><strong>Public Redacted View · Browse only · $0.</strong> Private project members, threads, tasks, context items, and approvals remain strictly hidden to unauthorized viewers.</p>
      </div>`;
    } else if (subView === 'dag') {
      const workerCards = outbox.length
        ? outbox
            .map((o) => {
              const ev = o.evidence;
              const costBadge = o.estimated_cost_usd > 0 ? `$${Number(o.estimated_cost_usd).toFixed(4)} (${o.billing_mode})` : `$0 · ${o.billing_mode}`;
              return `
                <article class="p39-card p47-outbox-card" data-operation-id="${esc(o.operation_id)}">
                  <div class="p39-hosted-banner">
                    <div>
                      <strong>${esc(o.work_unit_id)}</strong>
                      ${pill(o.status, statusTone(o.status))}
                      ${pill(o.deliverable_kind)}
                      ${o.local_only ? pill('Local Only Lock', 'p39-pill-info') : ''}
                    </div>
                    <span class="p43-thread-meta">rev ${esc(String(o.assignment_revision))} · ${esc(costBadge)}</span>
                  </div>
                  <div class="p43-thread-badges">
                    ${pill(`Assignee: ${o.assignee_agent_id}`, 'p39-pill-info')}
                    ${o.reviewer_agent_id ? pill(`Reviewer: ${o.reviewer_agent_id}`) : ''}
                    ${pill(`Runtime: ${o.provider_profile || 'roster'}`)}
                    ${pill('Hosted cloud · continues server-side')}
                    ${o.requires_worktree ? pill(o.worktree_branch ? `Branch: ${o.worktree_branch}` : 'Isolated worktree required') : pill('No worktree (text/review)')}
                  </div>
                  ${o.blocked_reason ? `<p class="p39-note">Blocked: <strong>${esc(o.blocked_reason)}</strong></p>` : ''}
                  ${ev ? `<p class="p39-output">Evidence (${esc(String(ev.output_digest ?? '').slice(0, 12))}): ${esc(ev.summary)}${ev.verified_tests_passed ? ' · Tests verified' : ''}${ev.review_verdict ? ` · Review: ${esc(ev.review_verdict)}` : ''}</p>` : ''}
                </article>
              `;
            })
            .join('')
        : '<p class="p39-empty">No work units dispatched yet. Dispatch a bounded task from the toolbar above.</p>';

      bodyHtml = `
        <div class="p39-toolbar">
          <div class="p39-toolbar-group">
            ${canWrite && !isArchived && !isPaused ? smBtn('project-dispatch-unit', '+ Dispatch Work Unit', 'primary', `data-project-id="${esc(activeProject.project_id)}"`) : ''}
            ${canManage && !isArchived ? smBtn('project-reconcile', 'Reconcile Outbox', 'secondary', `data-project-id="${esc(activeProject.project_id)}"`) : ''}
          </div>
          <span class="p43-thread-meta">${readiness.ready ? 'Completion gate: Ready' : `Completion gate: ${readiness.blocking_work_units.length} unit(s), ${readiness.blocking_requests.length} req(s) blocking`}</span>
        </div>
        <div class="p47-outbox-grid">${workerCards}</div>
      `;
    } else if (subView === 'children') {
      const childList = childThreads.length
        ? childThreads
            .map(
              (ct) => `
                <article class="p39-card">
                  <div class="p39-hosted-banner">
                    <strong>${esc(ct.title || ct.name || ct.thread_id)}</strong>
                    <div>
                      ${pill(ct.status || 'active', statusTone(ct.status))}
                      ${pill(`depth ${ct.thread_depth ?? 1}`)}
                      ${smBtn('open-project-thread', 'Open Thread', 'secondary', `data-thread-id="${esc(ct.thread_id)}"`)}
                    </div>
                  </div>
                  <p class="p43-thread-preview">${esc(ct.goal || ct.description || '')}</p>
                  <div class="p43-thread-badges">
                    ${(ct.assigned_agents || []).map((a) => pill(a, 'p39-pill-info')).join('') || pill('Unassigned (non-broadcast)')}
                    ${ct.linked_task_id ? pill(`Task: ${ct.linked_task_id}`) : ''}
                  </div>
                </article>
              `,
            )
            .join('')
        : '<p class="p39-empty">No child threads yet. Child threads are created automatically on task dispatch or manually below.</p>';
      bodyHtml = `
        <div class="p39-toolbar">
          ${canWrite && !isArchived ? smBtn('project-new-child-thread', '+ New Child Thread', 'primary', `data-project-id="${esc(activeProject.project_id)}"`) : ''}
        </div>
        <div class="p47-outbox-grid">${childList}</div>
      `;
    } else if (subView === 'requests') {
      const reqCards = requests.length
        ? requests
            .map(
              (r) => `
                <article class="p39-card">
                  <div class="p39-hosted-banner">
                    <div>
                      <strong>${esc(r.title)}</strong>
                      ${pill(r.category, 'p39-pill-info')}
                      ${pill(r.status, statusTone(r.status))}
                    </div>
                    ${hostedTime(r.created_at)}
                  </div>
                  <p class="p39-output">${esc(r.description || '')}</p>
                  <div class="p43-thread-badges">
                    ${pill(`Agent: ${r.agent_id}`)}
                    ${r.child_thread_id ? pill(`Thread: ${r.child_thread_id}`) : ''}
                    ${r.terms_digest ? pill(`Terms: ${String(r.terms_digest).slice(0, 12)}`) : ''}
                    ${r.decision_receipt ? pill('Signed DecisionReceipt', 'p39-pill-ok') : ''}
                  </div>
                  ${
                    r.status === 'pending' && canManage && !isArchived
                      ? `<div class="p43-header-actions p47-req-actions">
                          ${smBtn('project-triage-request', 'Reject', 'danger', `data-project-id="${esc(activeProject.project_id)}" data-request-id="${esc(r.request_id)}" data-decision="rejected"`)}
                          ${smBtn('project-triage-request', 'Defer', 'secondary', `data-project-id="${esc(activeProject.project_id)}" data-request-id="${esc(r.request_id)}" data-decision="deferred"`)}
                        </div>`
                      : ''
                  }
                </article>
              `,
            )
            .join('')
        : '<p class="p39-empty">No project requests pending or recorded. Human-only actions (scope, publish, spend, Forge training/export) escalate here with bound DecisionReceipts.</p>';
      bodyHtml = `<div class="p47-outbox-grid">${reqCards}</div>`;
    } else {
      // Default centerpiece: Interactive Root Project Thread
      const msgFeed = rootMessages.length
        ? rootMessages
            .map(
              (msg) => `
                <article class="p43-msg-card">
                  <div class="p39-hosted-banner">
                    <strong>${esc(msg.from_agent_id || 'Workspace')}</strong>
                    ${hostedTime(msg.created_at)}
                  </div>
                  <p class="p39-output">${esc(msg.content)}</p>
                </article>
              `,
            )
            .join('')
        : '<p class="p39-empty">Project Root Thread is ready. State your goal or coordinate specialists below — child task handoffs appear here concisely.</p>';
      const composer = canWrite && !isArchived
        ? `<form class="p43-composer" data-project-root-composer data-thread-id="${esc(activeProject.root_thread_id)}">
            <label class="p39-sr-only" for="p47-root-input">Message Project Root Thread</label>
            <textarea id="p47-root-input" name="content" rows="2" placeholder="Give your Project Boss or team a concrete goal or follow-up..."></textarea>
            <div class="p43-composer-bar">
              <span class="p43-thread-meta">Root Thread · ${esc(activeProject.root_thread_id)}</span>
              <button type="submit" class="p39-btn-primary p39-btn-sm">Send to Root Thread</button>
            </div>
            <p class="p39-form-err" data-composer-err role="alert"></p>
          </form>`
        : isArchived
          ? '<p class="p39-note" role="status">This Project is archived and read-only. Historical messages and audit receipts remain preserved.</p>'
          : '';
      bodyHtml = `<div class="p43-msg-feed" aria-live="polite">${msgFeed}</div>${composer}`;
    }

    detailHtml = `
      <div class="p43-thread-detail">
        <header class="p43-thread-header">
          <div class="p43-thread-header-top">
            <div>
              <h2>${esc(activeProject.name)}</h2>
              <p class="p43-thread-goal">${esc(activeProject.goal || '')}</p>
            </div>
            ${headerActions}
          </div>
          <div class="p43-thread-badges">
            ${pill(activeProject.status, statusTone(activeProject.status))}
            ${activeProject.visibility === 'public_redacted' ? pill('Public Redacted', 'p39-pill-info') : pill('Private Project')}
            ${!isRedacted ? pill(activeProject.boss_agent_id ? `Project Boss: ${activeProject.boss_agent_id}` : 'No Project Boss (Direct)', 'p39-pill-info') : ''}
            ${!isRedacted ? pill(`${activeCount} active worker${activeCount === 1 ? '' : 's'} / cap ${activeProject.limits?.maxActiveWorkers ?? 4}`) : ''}
            ${!isRedacted ? pill(totalEstCost > 0 ? `Est. $${totalEstCost.toFixed(4)}` : 'Browse / Local · $0') : pill('Browse only · $0')}
            ${pill('Hosted cloud · continues server-side')}
          </div>
          ${
            !isRedacted && rosterIds.length
              ? `<div class="p43-thread-badges" aria-label="Selected project specialists">${rosterIds.map((id) => pill(id)).join('')}</div>`
              : ''
          }
        </header>
        ${subTabs}
        ${bodyHtml}
      </div>
    `;
  }

  return `
    <section class="p43-threads-layout p47-projects-layout" aria-label="Projects workspace" data-testid="hosted-projects-workspace">
      <aside class="p43-thread-list-pane" aria-label="Projects list">
        <div class="p43-list-toolbar">
          <input type="search" class="p43-search-input" data-project-search value="${esc(searchVal)}" placeholder="Search projects..." aria-label="Search projects" />
          ${canManage ? smBtn('new-project', '+ New Project', 'primary') : ''}
        </div>
        <div class="p43-thread-list" role="list">${listHtml}</div>
      </aside>
      <div class="p43-thread-detail-pane">${detailHtml}</div>
    </section>
  `;
}

export function openNewProjectDialog(root, m, request, onSuccess, onAccessChanged) {
  root.querySelector('[data-project-dialog]')?.remove();
  const roster = Array.isArray(m.agents) ? m.agents : [];
  const defaultRoster = roster.slice(0, 4).map((a) => a.agent_id || a.agent_role).filter(Boolean).join(', ') || 'backend, frontend, security';
  const dialog = document.createElement('dialog');
  dialog.setAttribute('aria-labelledby', 'p47-new-proj-title');
  dialog.setAttribute('data-project-dialog', 'create');
  dialog.innerHTML = `
    <form class="p43-dialog-form" data-new-project-form>
      <h2 id="p47-new-proj-title">Create New Project</h2>
      <p class="p39-note">Projects stay <strong>Private</strong> by default (even inside public Lobbies) and atomically create one Root coordination Thread.</p>
      <label>Project name
        <input type="text" name="name" required maxlength="100" placeholder="e.g. API v2 Hardening" />
      </label>
      <label>Goal
        <textarea name="goal" required rows="2" maxlength="500" placeholder="Concrete deliverable and verification goal"></textarea>
      </label>
      <label>Selected roster agent IDs (comma-separated canonical IDs)
        <input type="text" name="roster" value="${esc(defaultRoster)}" />
      </label>
      <label>Project Boss agent ID (optional — must be in selected roster)
        <input type="text" name="boss" placeholder="Leave blank for Direct Specialist mode" />
      </label>
      <p class="p39-form-err" data-dialog-err role="alert"></p>
      <div class="p39-hosted-actions">
        <button type="submit" class="p39-btn-primary">Create Project</button>
        <button type="button" class="p39-btn-secondary" data-close-modal>Cancel</button>
      </div>
    </form>
  `;
  root.append(dialog);
  dialog.querySelector('[data-close-modal]')?.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  dialog.querySelector('[data-new-project-form]')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const form = ev.currentTarget;
    const errEl = dialog.querySelector('[data-dialog-err]');
    const submitBtn = form.querySelector('[type="submit"]');
    if (submitBtn?.disabled) return;
    const fd = new FormData(form);
    const name = String(fd.get('name') || '').trim();
    const goal = String(fd.get('goal') || '').trim();
    const rosterList = String(fd.get('roster') || '').split(',').map((s) => s.trim()).filter(Boolean);
    const boss = String(fd.get('boss') || '').trim() || null;
    if (errEl) errEl.textContent = '';
    if (submitBtn) submitBtn.disabled = true;
    try {
      const res = await request(
        m.base + 'projects',
        m.session,
        AbortSignal.timeout(12000),
        {
          name,
          goal,
          visibility: 'private',
          selected_roster_ids: rosterList,
          boss_agent_id: boss,
          idempotency_key: `ui-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        },
        'POST',
      );
      dialog.close();
      onSuccess?.(res?.project);
    } catch (err) {
      if (submitBtn) submitBtn.disabled = false;
      if ([401, 403].includes(err?.status)) {
        dialog.close();
        onAccessChanged?.(m.session);
        return;
      }
      if (errEl) errEl.textContent = err?.serverError || (err instanceof Error ? err.message : String(err));
    }
  });
  dialog.showModal();
}

export function openDispatchProjectUnitDialog(root, m, project, request, onSuccess, onAccessChanged) {
  root.querySelector('[data-project-dialog]')?.remove();
  const rosterIds = Array.isArray(project?.selected_roster_ids) ? project.selected_roster_ids : [];
  const defaultAssignee = rosterIds[0] || '';
  const dialog = document.createElement('dialog');
  dialog.setAttribute('aria-labelledby', 'p47-dispatch-title');
  dialog.setAttribute('data-project-dialog', 'dispatch');
  dialog.innerHTML = `
    <form class="p43-dialog-form" data-dispatch-unit-form>
      <h2 id="p47-dispatch-title">Dispatch Project Work Unit</h2>
      <p class="p39-note">Creates a durable outbox record, linked Child Thread, and tracked Task before dispatch. Isolated worktrees are created only for <code>code_repo</code> units.</p>
      <label>Work Unit ID
        <input type="text" name="work_unit_id" required maxlength="64" placeholder="e.g. unit-api-hardening" />
      </label>
      <label>Title
        <input type="text" name="title" required maxlength="140" placeholder="Concrete deliverable summary" />
      </label>
      <label>Deliverable Kind
        <select name="deliverable_kind">
          <option value="docs_text">Docs / Text (zero worktree)</option>
          <option value="code_repo">Code / Repo (isolated worktree)</option>
          <option value="review">Independent Review</option>
        </select>
      </label>
      <label>Assignee Agent ID (must be in project roster: ${esc(rosterIds.join(', ') || 'none')})
        <input type="text" name="assignee_agent_id" required value="${esc(defaultAssignee)}" />
      </label>
      <label>Independent Reviewer Agent ID (optional — distinct from assignee)
        <input type="text" name="reviewer_agent_id" placeholder="Leave blank if no separate reviewer" />
      </label>
      <p class="p39-form-err" data-dialog-err role="alert"></p>
      <div class="p39-hosted-actions">
        <button type="submit" class="p39-btn-primary">Dispatch Work Unit</button>
        <button type="button" class="p39-btn-secondary" data-close-modal>Cancel</button>
      </div>
    </form>
  `;
  root.append(dialog);
  dialog.querySelector('[data-close-modal]')?.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  dialog.querySelector('[data-dispatch-unit-form]')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const form = ev.currentTarget;
    const errEl = dialog.querySelector('[data-dialog-err]');
    const submitBtn = form.querySelector('[type="submit"]');
    if (submitBtn?.disabled) return;
    const fd = new FormData(form);
    const workUnitId = String(fd.get('work_unit_id') || '').trim();
    const title = String(fd.get('title') || '').trim();
    const kind = String(fd.get('deliverable_kind') || 'docs_text');
    const assignee = String(fd.get('assignee_agent_id') || '').trim();
    const reviewer = String(fd.get('reviewer_agent_id') || '').trim() || null;
    if (errEl) errEl.textContent = '';
    if (submitBtn) submitBtn.disabled = true;
    try {
      const res = await request(
        m.base + 'projects/' + encodeURIComponent(project.project_id) + '/dispatch',
        m.session,
        AbortSignal.timeout(15000),
        {
          idempotency_key: `ui-disp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          node: {
            work_unit_id: workUnitId,
            title,
            description: title,
            deliverable_kind: kind,
            assignee_agent_id: assignee,
            reviewer_agent_id: reviewer,
            depends_on: [],
            acceptance_checks: kind === 'code_repo' ? ['npm run typecheck'] : ['Reviewed output'],
            billing_mode: 'free_local',
            local_only: false,
          },
        },
        'POST',
      );
      dialog.close();
      onSuccess?.(res?.outbox);
    } catch (err) {
      if (submitBtn) submitBtn.disabled = false;
      if ([401, 403].includes(err?.status)) {
        dialog.close();
        onAccessChanged?.(m.session);
        return;
      }
      if (errEl) errEl.textContent = err?.serverError || (err instanceof Error ? err.message : String(err));
    }
  });
  dialog.showModal();
}

export function openNewProjectChildThreadDialog(root, m, project, request, onSuccess, onAccessChanged) {
  root.querySelector('[data-project-dialog]')?.remove();
  const rosterIds = Array.isArray(project?.selected_roster_ids) ? project.selected_roster_ids : [];
  const dialog = document.createElement('dialog');
  dialog.setAttribute('aria-labelledby', 'p47-child-thread-title');
  dialog.setAttribute('data-project-dialog', 'child-thread');
  dialog.innerHTML = `
    <form class="p43-dialog-form" data-child-thread-form>
      <h2 id="p47-child-thread-title">Create Project Child Thread</h2>
      <p class="p39-note">Creates a scoped child thread inside <strong>${esc(project.name)}</strong> with depth ≤ ${esc(String(project.limits?.maxChildThreadDepth ?? 2))}.</p>
      <label>Title
        <input type="text" name="title" required maxlength="120" placeholder="e.g. Security Review" />
      </label>
      <label>Goal
        <textarea name="goal" rows="2" maxlength="400" placeholder="Concrete focus for this child thread"></textarea>
      </label>
      <label>Assigned Roster Agents (comma-separated)
        <input type="text" name="assigned" value="${esc(rosterIds.slice(0, 2).join(', '))}" />
      </label>
      <p class="p39-form-err" data-dialog-err role="alert"></p>
      <div class="p39-hosted-actions">
        <button type="submit" class="p39-btn-primary">Create Child Thread</button>
        <button type="button" class="p39-btn-secondary" data-close-modal>Cancel</button>
      </div>
    </form>
  `;
  root.append(dialog);
  dialog.querySelector('[data-close-modal]')?.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  dialog.querySelector('[data-child-thread-form]')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const form = ev.currentTarget;
    const errEl = dialog.querySelector('[data-dialog-err]');
    const submitBtn = form.querySelector('[type="submit"]');
    if (submitBtn?.disabled) return;
    const fd = new FormData(form);
    const title = String(fd.get('title') || '').trim();
    const goal = String(fd.get('goal') || '').trim();
    const assigned = String(fd.get('assigned') || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (errEl) errEl.textContent = '';
    if (submitBtn) submitBtn.disabled = true;
    try {
      const res = await request(
        m.base + 'projects/' + encodeURIComponent(project.project_id) + '/threads',
        m.session,
        AbortSignal.timeout(12000),
        { title, goal, assigned_agents: assigned },
        'POST',
      );
      dialog.close();
      onSuccess?.(res?.thread);
    } catch (err) {
      if (submitBtn) submitBtn.disabled = false;
      if ([401, 403].includes(err?.status)) {
        dialog.close();
        onAccessChanged?.(m.session);
        return;
      }
      if (errEl) errEl.textContent = err?.serverError || (err instanceof Error ? err.message : String(err));
    }
  });
  dialog.showModal();
}

export async function exportProjectBoundedJson(m, projectId, request) {
  const res = await request(
    m.base + 'projects/' + encodeURIComponent(projectId) + '/export?limit=100',
    m.session,
    AbortSignal.timeout(15000),
  );
  const blob = new Blob([JSON.stringify(res, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `project-${projectId}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return res;
}
