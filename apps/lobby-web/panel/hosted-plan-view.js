// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 43 / Sprint 43.0.3 & 43.0.4 — Strict-CSP First-Class Operational Views:
 *  - Plan & Sprints (4-Column Kanban, Phases & Gantt CRUD + Opt-In Non-Main Sync, Scheduled & Loop Supervision)
 *  - Files & Code (Split Repo Explorer, Code Viewer, Branch Selector, Live CI Checks, UI Assist)
 *  - Memory & KB (Hosted Living Memory CRUD + Search/Pin/Forget + Opt-In Sanitized Sync + Live KB Query)
 *  - Agents Sub-Tabs (Skills Studio + Identity & DIDs)
 *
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
const pill = (text, tone = '') => `<span class="p39-hosted-pill${tone ? ' ' + tone : ''}">${esc(text)}</span>`;
const smBtn = (action, text, variant = 'secondary', extraAttr = '') => {
  const cls = variant === 'primary'
    ? 'p39-btn-primary p39-btn-sm'
    : variant === 'danger'
      ? 'p39-btn-danger p39-btn-sm'
      : 'p39-btn-secondary p39-btn-sm';
  return `<button type="button" class="${cls}" data-action="${action}"${extraAttr ? ' ' + extraAttr : ''}>${esc(text)}</button>`;
};

function agentNameOf(id, agents = []) {
  const found = agents.find((a) => a.agent_id === id || a.agent_role === id);
  return found ? (found.display_name || found.name || found.agent_role || id) : (id || 'Unassigned');
}

function kanbanBucket(statusRaw) {
  const s = String(statusRaw || '').toLowerCase();
  if (['completed', 'complete', 'done', 'succeeded'].includes(s)) return 'complete';
  if (['review', 'needs_review', 'waiting_review', 'blocked', 'failed'].includes(s)) return 'review';
  if (['in_progress', 'active', 'running', 'working', 'accepted'].includes(s)) return 'in_progress';
  return 'backlog';
}

export function renderPlanAndSprintsWorkspace(m) {
  const subTab = m.planSubTab || 'kanban';
  const canManage = Boolean(m.permissions?.canStopAll || m.permissions?.canManageIntegrations);
  const canCreate = Boolean(m.permissions?.canCreateTask);
  const tasks = Array.isArray(m.tasks) ? m.tasks : [];
  const agents = Array.isArray(m.agents) ? m.agents : [];
  const phases = Array.isArray(m.gantt?.phases) ? m.gantt.phases : [];
  const schedTasks = Array.isArray(m.scheduled?.tasks) ? m.scheduled.tasks : [];
  const runs = Array.isArray(m.hostedRuns?.runs) ? m.hostedRuns.runs : Array.isArray(m.hostedRuns) ? m.hostedRuns : [];
  const workflows = Array.isArray(m.workflows?.workflows) ? m.workflows.workflows : Array.isArray(m.workflows) ? m.workflows : [];
  const filterText = (m.planFilter || '').trim().toLowerCase();

  const subNav = [
    ['kanban', `Tasks & Board (${tasks.length})`],
    ['gantt', `Phases & Gantt (${phases.length})`],
    ['workflows', `Delivery Workflows (${workflows.length})`],
    ['scheduled', `Scheduled (${schedTasks.length})`],
    ['loop', `Hosted Loop & Runs (${runs.length})`],
  ]
    .map(
      ([id, text]) =>
        `<button type="button" class="p43-subtab${subTab === id ? ' is-active' : ''}" data-action="plan-subtab" data-subtab="${id}" aria-pressed="${subTab === id ? 'true' : 'false'}">${esc(text)}</button>`,
    )
    .join('');

  let bodyHtml = '';

  if (subTab === 'kanban') {
    const layout = m.tasksLayout === 'list' ? 'list' : 'board';
    const statusFilter = m.tasksStatusFilter || 'all';
    const filtered = tasks.filter((t) => {
      if (statusFilter !== 'all') {
        const b = kanbanBucket(t.status);
        if (statusFilter === 'active' && !['backlog', 'in_progress'].includes(b)) return false;
        if (statusFilter === 'review' && b !== 'review') return false;
        if (statusFilter === 'complete' && b !== 'complete') return false;
      }
      if (!filterText) return true;
      return `${t.title || ''} ${t.description || ''} ${t.assigned_to || ''} ${t.status || ''} ${t.thread_id || ''}`
        .toLowerCase()
        .includes(filterText);
    });
    const cols = [
      { id: 'backlog', title: 'Backlog / Planned', items: [] },
      { id: 'in_progress', title: 'In Progress', items: [] },
      { id: 'review', title: 'Needs Review / Blocked', items: [] },
      { id: 'complete', title: 'Complete', items: [] },
    ];
    for (const t of filtered) {
      const b = kanbanBucket(t.status);
      const col = cols.find((c) => c.id === b) || cols[0];
      col.items.push(t);
    }
    const statusChips = [
      ['all', `All (${tasks.length})`],
      ['active', 'Active'],
      ['review', 'Review / Blocked'],
      ['complete', 'Completed'],
    ]
      .map(
        ([id, txt]) =>
          `<button type="button" class="p43-filter-chip${statusFilter === id ? ' is-active' : ''}" data-action="tasks-status-filter" data-status="${id}" aria-pressed="${statusFilter === id ? 'true' : 'false'}">${esc(txt)}</button>`,
      )
      .join('');

    const contentView =
      layout === 'list'
        ? `<div class="p39-table-wrap" data-kanban-board>
            <table class="p39-table">
              <thead>
                <tr><th>Task</th><th>Assignee</th><th>Status</th><th>Thread</th><th>Updated</th><th>Action</th></tr>
              </thead>
              <tbody>
                ${
                  filtered.length
                    ? filtered
                        .map((t) => {
                          const tid = idOf(t);
                          const bucket = kanbanBucket(t.status);
                          const tone = bucket === 'complete' ? 'p39-pill-ok' : bucket === 'review' ? 'p39-pill-warn' : 'p39-pill-info';
                          return `<tr>
                            <td><strong>${tid ? m.link('plan', t.title || 'Task', tid) : esc(t.title || 'Task')}</strong>${t.description ? `<div class="p43-kanban-meta">${esc(String(t.description).slice(0, 110))}</div>` : ''}</td>
                            <td>${esc(agentNameOf(t.assigned_to, agents))}</td>
                            <td>${pill(label(t.status || 'assigned'), tone)}</td>
                            <td class="p39-mono">${t.thread_id ? esc(t.thread_id) : '—'}</td>
                            <td>${hostedTime(t.updated_at || t.created_at) || '—'}</td>
                            <td>${tid ? m.link('plan', 'Inspect →', tid) : '—'}</td>
                          </tr>`;
                        })
                        .join('')
                    : '<tr><td colspan="6">No tasks match the current filter.</td></tr>'
                }
              </tbody>
            </table>
          </div>`
        : `<div class="p43-kanban-grid" data-kanban-board>
            ${cols
              .map(
                (col) => `
                <section class="p43-kanban-col" aria-label="${esc(col.title)}">
                  <header class="p43-kanban-col-head">
                    <h3>${esc(col.title)}</h3>
                    ${pill(String(col.items.length), col.id === 'complete' ? 'p39-pill-ok' : col.id === 'review' ? 'p39-pill-warn' : 'p39-pill-info')}
                  </header>
                  <div class="p43-kanban-cards">
                    ${
                      col.items.length
                        ? col.items
                            .map((t) => {
                              const tid = idOf(t);
                              return `<article class="p43-kanban-card">
                                <h4>${tid ? m.link('plan', t.title || 'Task', tid) : esc(t.title || 'Task')}</h4>
                                <p class="p43-kanban-meta">${esc(agentNameOf(t.assigned_to, agents))}</p>
                                <div class="p43-thread-badges">
                                  ${pill(label(t.status || 'assigned'))}
                                  ${t.thread_id ? pill(`Thread: ${t.thread_id}`, 'p39-hosted-status') : ''}
                                </div>
                                <div class="p43-kanban-time">${hostedTime(t.updated_at || t.created_at)}</div>
                              </article>`;
                            })
                            .join('')
                        : '<p class="p39-empty">No cards</p>'
                    }
                  </div>
                </section>
              `,
              )
              .join('')}
          </div>`;

    bodyHtml = `
      <div class="p43-kanban-toolbar">
        <div class="p39-hosted-actions" style="flex:1 1 280px;">
          <label class="p43-search-label" style="max-width:340px;">
            <span class="p39-sr-only">Filter tasks</span>
            <input type="search" name="filter" data-plan-filter autocomplete="off" placeholder="Filter tasks by title, agent, status…" value="${esc(m.planFilter || '')}">
          </label>
          <div class="p43-filter-chips" role="group" aria-label="Filter tasks by status">${statusChips}</div>
        </div>
        <div class="p43-layout-toggle" role="group" aria-label="Tasks view mode">
          <button type="button" class="p43-filter-chip${layout === 'board' ? ' is-active' : ''}" data-action="tasks-layout" data-layout="board" aria-pressed="${layout === 'board' ? 'true' : 'false'}">Kanban Board</button>
          <button type="button" class="p43-filter-chip${layout === 'list' ? ' is-active' : ''}" data-action="tasks-layout" data-layout="list" aria-pressed="${layout === 'list' ? 'true' : 'false'}">Task List</button>
        </div>
      </div>
      ${contentView}
    `;
  } else if (subTab === 'gantt') {
    bodyHtml = `
      <div class="p39-hosted-banner">
        <div>
          <h3>Phases &amp; Gantt Timeline</h3>
          <p>Authoritative store: <code>HostedState.planning</code> (rev ${esc(String(m.gantt?.revision ?? 0))}). Syncing to <code>agent-os/planning.json</code> is explicit, previewed, and never pushes to protected <code>main</code>.</p>
        </div>
        <div class="p39-hosted-actions">
          ${canManage ? smBtn('new-phase', '+ New Phase / Sprint', 'primary') : ''}
          ${canManage && m.github?.connected && m.github.repo ? smBtn('sync-planning-repo', 'Preview & Sync to Branch', 'secondary') : ''}
        </div>
      </div>
      <div class="p43-phase-list">
        ${
          phases.length
            ? phases
                .map((p) => {
                  const tasksList = Array.isArray(p.tasks) ? p.tasks : [];
                  const total = Number(p.sprintCount ?? tasksList.length);
                  const derivedDone = tasksList.filter((s) => ['complete', 'completed', 'done'].includes(String(s.status || '').toLowerCase())).length;
                  const done = Math.max(Number(p.completedSprints || 0), derivedDone);
                  const pct = total ? Math.min(100, Math.round((done / total) * 100)) : 0;
                  return `<article class="p39-card">
                    <div class="p39-hosted-banner">
                      <div>
                        <h4>${esc(p.name)}</h4>
                        ${p.description ? `<p>${esc(p.description)}</p>` : ''}
                      </div>
                      <div class="p39-hosted-actions">
                        ${canManage && p.source === 'hosted_state' ? smBtn('edit-phase', 'Edit phase', 'secondary', `data-phase-id="${esc(p.id)}"`) : ''}
                        ${p.status ? pill(label(p.status)) : ''}
                        ${pill(total ? `${done}/${total} complete (${pct}%)` : 'No sprints', pct === 100 ? 'p39-pill-ok' : 'p39-pill-info')}
                        ${p.source ? pill(label(p.source)) : ''}
                        ${p.target_date ? pill(`Due ${p.target_date}`) : ''}
                      </div>
                    </div>
                    <div class="p39-progress-track" style="margin:8px 0;"><div class="p39-progress-fill" style="width:${pct}%"></div></div>
                    <div class="p43-sprint-rows">
                      ${(p.tasks || [])
                        .map(
                          (s) => `<div class="p43-sprint-row">
                            <span class="p39-mono">${esc(s.id || '•')}</span>
                            <span>${esc(s.name)}</span>
                            ${pill(label(s.status || 'planned'), s.status === 'complete' || s.status === 'completed' ? 'p39-pill-ok' : s.status === 'in_progress' ? 'p39-pill-info' : '')}
                          </div>`,
                        )
                        .join('')}
                    </div>
                  </article>`;
                })
                .join('')
            : '<p class="p39-empty">No phases defined yet. Click <strong>+ New Phase / Sprint</strong> to create your first milestone.</p>'
        }
      </div>
    `;
  } else if (subTab === 'workflows') {
    const trackBadges = [
      ['express-fix', 'Express Fix'],
      ['prototype', 'Prototype (Non-Production)'],
      ['feature-bolt', 'Feature Bolt'],
      ['production-release', 'Production Release'],
    ]
      .map(([id, text]) => `<span class="p39-hosted-pill" data-track-id="${id}">${esc(text)}</span>`)
      .join(' ');
    bodyHtml = `
      <div class="p39-hosted-banner">
        <div>
          <h3>Adaptive Delivery Workflows</h3>
          <p>Repository-grounded Inception → Signed Plan Approval (<code>DecisionReceipt</code>) → Real Thread &amp; Sprint Fan-Out → Evidence-Backed Operations Gate &amp; Opt-In Sanitized Retrospective.</p>
          <div class="p39-hosted-actions" style="margin-top:0.5rem">${trackBadges}</div>
        </div>
        ${canCreate ? smBtn('new-workflow', '+ New Delivery Workflow', 'primary') : ''}
      </div>
      <div class="p43-gantt-list" data-workflows-list>
        ${
          workflows.length
            ? workflows
                .map((wf) => {
                  if (wf.publicRedacted) {
                    return `<article class="p43-phase-card" data-workflow-id="${esc(wf.workflowId)}" data-public-redacted="true">
                      <div class="p43-phase-head">
                        <div>
                          <h4>Workflow ${esc(wf.workflowId)}</h4>
                          <p class="p39-mono">Track: ${esc(wf.track)} · Stage: ${esc(wf.stage)} · Plan Rev ${esc(wf.planRevision)} · Units: ${esc(wf.completedUnitCount ?? 0)}/${esc(wf.unitCount ?? 0)}</p>
                        </div>
                        <div class="p39-hosted-actions">
                          ${pill(label(wf.stage), wf.stage === 'completed' ? 'p39-pill-ok' : 'p39-pill-info')}
                          ${pill('Public Summary (Redacted)', 'p39-pill-info')}
                        </div>
                      </div>
                    </article>`;
                  }
                  const approvalStatus = wf.planApproval?.status || 'pending';
                  const approvalTone =
                    approvalStatus === 'approved'
                      ? 'p39-pill-ok'
                      : approvalStatus === 'invalidated'
                        ? 'p39-pill-danger'
                        : 'p39-pill-warn';
                  const units = Array.isArray(wf.units) ? wf.units : [];
                  const hasFailedUnits = units.some((u) => u.status === 'failed');
                  const wfAttr = `data-workflow-id="${esc(wf.workflowId)}"`;
                  return `<article class="p43-phase-card" ${wfAttr}>
                    <div class="p43-phase-head">
                      <div>
                        <h4>${esc(wf.title)}</h4>
                        <p class="p39-mono">Track: ${esc(wf.track)} · Stage: ${esc(wf.stage)} · Plan Rev ${esc(wf.planRevision)} · State Rev ${esc(wf.stateRevision ?? 1)} · Visibility: ${esc(wf.visibility || 'private')}</p>
                        ${wf.planApprovalTermsDigest ? `<p class="p39-mono" style="font-size:11px">Approval terms_digest: <code>${esc(wf.planApprovalTermsDigest)}</code></p>` : ''}
                      </div>
                      <div class="p39-hosted-actions">
                        ${wf.track === 'prototype' ? pill('Non-Production Prototype', 'p39-pill-warn') : ''}
                        ${pill(label(wf.stage), wf.stage === 'completed' ? 'p39-pill-ok' : 'p39-pill-info')}
                        ${pill(`Plan: ${approvalStatus}`, approvalTone)}
                      </div>
                    </div>
                    ${wf.inception ? `<div class="p39-muted" style="margin:0.4rem 0">
                      <p>${esc(wf.inception.repoSummary || '')}</p>
                      ${wf.inception.affectedPaths?.length ? `<p class="p39-mono" style="font-size:11px">Paths: ${esc(wf.inception.affectedPaths.join(', '))}</p>` : ''}
                      ${wf.inception.verificationCommands?.length ? `<p class="p39-mono" style="font-size:11px">Verify: ${esc(wf.inception.verificationCommands.join(' && '))}</p>` : ''}
                    </div>` : ''}
                    ${wf.planApproval?.invalidatedReason ? `<p role="alert" class="p39-muted"><strong>Scope Changed:</strong> ${esc(wf.planApproval.invalidatedReason)}</p>` : ''}
                    <div class="p39-hosted-actions" style="margin:0.5rem 0;flex-wrap:wrap">
                      ${canCreate ? smBtn('wf-edit-scope', 'Edit Scope', 'secondary', wfAttr) : ''}
                      ${canManage && approvalStatus !== 'approved' ? smBtn('wf-approve-plan', 'Approve Plan (Receipt)', 'primary', wfAttr) : ''}
                      ${canCreate && approvalStatus === 'approved' ? smBtn('wf-fanout', hasFailedUnits ? 'Retry / Dispatch Units' : 'Dispatch Fan-Out', 'primary', wfAttr) : ''}
                      ${canCreate && approvalStatus === 'approved' ? smBtn('wf-operations', 'Evaluate Operations Gate', 'secondary', wfAttr) : ''}
                    </div>
                    ${units.length ? `<div class="p43-sprint-list" style="margin-top:0.4rem">
                      ${units.map((u) => {
                        const uAttr = `${wfAttr} data-unit-id="${esc(u.unitId)}"`;
                        const uTone = u.status === 'completed' ? 'p39-pill-ok' : u.status === 'failed' || u.status === 'superseded' ? 'p39-pill-danger' : 'p39-pill-info';
                        return `<div class="p43-sprint-row" data-unit-row="${esc(u.unitId)}">
                          <span class="p39-mono">${esc(u.unitId)}</span>
                          <span>${esc(u.title)}${u.linkedThreadId ? ` · Thread <code>${esc(u.linkedThreadId)}</code>` : ''}${u.linkedSprintCardId ? ` · Card <code>${esc(u.linkedSprintCardId)}</code>` : ''}${u.providerId ? ` · ${esc(u.providerId)}` : ''}</span>
                          ${pill(label(u.status), uTone)}
                          ${canCreate ? smBtn('wf-switch-provider', 'Switch Provider', 'secondary', uAttr) : ''}
                          ${canCreate && (u.status === 'dispatched' || u.status === 'in_progress') ? smBtn('wf-complete-unit', 'Verify & Complete', 'secondary', uAttr) : ''}
                        </div>`;
                      }).join('')}
                    </div>` : ''}
                    ${wf.operations ? `<div class="p39-muted" style="margin-top:0.45rem;font-size:12px">
                      <strong>Operations Gate (${esc(wf.operations.commitSha?.slice(0, 8) || 'unverified')}):</strong>
                      ${wf.operations.passed ? 'PASSED' : `BLOCKED — ${esc((wf.operations.blockers || []).join(' '))}`}
                    </div>` : ''}
                    ${wf.retrospective ? `<div class="p39-card" style="margin-top:0.5rem;padding:0.65rem" data-workflow-retro="${esc(wf.workflowId)}">
                      <p><strong>${esc(wf.retrospective.title)}</strong> (${esc(wf.retrospective.decision || (wf.retrospective.accepted ? 'accepted' : 'pending'))} · ${esc(wf.retrospective.redactionsApplied ?? 0)} secret redaction(s))</p>
                      <p class="p39-muted">${esc(wf.retrospective.sanitizedSummary)}</p>
                      ${canManage && wf.retrospective.decision === 'pending' ? `<div class="p39-hosted-actions" style="margin-top:0.4rem">
                        ${smBtn('wf-accept-retro', 'Accept to Living Memory', 'primary', wfAttr)}
                        ${smBtn('wf-reject-retro', 'Reject Retrospective', 'danger', wfAttr)}
                      </div>` : ''}
                    </div>` : ''}
                  </article>`;
                })
                .join('')
            : '<p class="p39-empty">No adaptive delivery workflows started yet. Pick Express Fix, Prototype, Feature Bolt, or Production Release to begin brownfield Inception.</p>'
        }
      </div>
    `;
  } else if (subTab === 'scheduled') {
    bodyHtml = `
      <div class="p39-hosted-banner">
        <div>
          <h3>Scheduled Automations</h3>
          <p>Truthful next-run schedule (UTC + local display), last run receipt, and explicit operational status.</p>
        </div>
        ${canManage && m.github?.connected ? smBtn('setup-scheduled', 'Configure Repo Schedules', 'primary') : ''}
      </div>
      <div class="p39-card-grid-2">
        ${
          schedTasks.length
            ? schedTasks
                .map((t) => {
                  const st = t.status || (t.config?.enabled ? 'scheduled' : 'disabled');
                  const tone = st === 'running' ? 'p39-pill-ok' : st === 'failed' ? 'p39-pill-danger' : st === 'missed' ? 'p39-pill-warn' : 'p39-pill-info';
                  return `<article class="p39-card">
                    <div class="p39-hosted-banner">
                      <h4>${esc(t.name)}</h4>
                      ${pill(label(st), tone)}
                    </div>
                    <p>${esc(t.config?.description || 'Scheduled automation')}</p>
                    <p class="p39-mono">Schedule: ${esc(t.config?.time_utc || 'Unspecified')} UTC · Next run: ${t.next_run_utc ? hostedTime(t.next_run_utc) : 'No scheduled time'}</p>
                    <p class="p39-mono">Last run: ${t.last_run_at ? hostedTime(t.last_run_at) : 'Never run'} ${t.last_receipt_id ? `· Receipt ${esc(t.last_receipt_id)}` : ''}</p>
                  </article>`;
                })
                .join('')
            : '<p class="p39-empty">No scheduled workflows configured yet.</p>'
        }
      </div>
    `;
  } else {
    const policy = m.hostedControls?.policy || null;
    bodyHtml = `
      <div class="p39-hosted-banner">
        <div>
          <h3>Hosted Loop &amp; Autonomous Run Supervision</h3>
          <p>${
            policy
              ? `Concurrency cap: <strong>${esc(policy.concurrency ?? '—')}</strong> · Model per run: <strong>${esc(policy.modelPerRun ?? '—')}</strong> · Deadline: <strong>${policy.deadlineMs ? Math.round(policy.deadlineMs / 1000) + 's' : '—'}</strong>`
              : 'Bounded server-side run supervision with idempotent restart protection.'
          }</p>
        </div>
      </div>
      ${
        runs.length
          ? `<div class="p39-table-wrap"><table class="p39-table"><thead><tr><th>Run ID</th><th>Kind</th><th>State</th><th>Started</th><th>Action</th></tr></thead><tbody>
              ${runs
                .slice(0, 25)
                .map((r) => {
                  const active = !['succeeded', 'failed', 'cancelled'].includes(r.state);
                  return `<tr>
                    <td class="p39-mono">${esc(r.id)}</td>
                    <td>${esc(r.kind || 'workspace')}</td>
                    <td>${pill(label(r.state || 'unknown'), r.state === 'succeeded' ? 'p39-pill-ok' : r.state === 'failed' ? 'p39-pill-danger' : 'p39-pill-info')}</td>
                    <td>${hostedTime(r.started)}</td>
                    <td>${canManage && active ? smBtn('cancel-hosted-run', 'Cancel Run', 'danger', `data-run-id="${esc(r.id)}"`) : '—'}</td>
                  </tr>`;
                })
                .join('')}
            </tbody></table></div>`
          : '<p class="p39-empty">No hosted autonomous runs recorded in this workspace yet.</p>'
      }
    `;
  }

  return `
    <div class="p39-hosted-banner">
      <div>
        <h2>Tasks &amp; Sprints</h2>
        <p>Track workspace tasks across Kanban Board and List views, manage Phases &amp; Gantt timelines, and supervise scheduled/loop runs.</p>
      </div>
      <div class="p39-hosted-actions">
        ${canCreate ? smBtn('new-task', '+ New Task', 'primary') : ''}
      </div>
    </div>
    <div class="p43-subtabs" role="tablist" aria-label="Tasks and Sprints sections">${subNav}</div>
    ${bodyHtml}
  `;
}

export function renderFilesAndCodeWorkspace(m) {
  const gh = m.github || {};
  const canManage = Boolean(m.permissions?.canStopAll || m.permissions?.canManageIntegrations);
  return `
    <div class="p39-hosted-banner">
      <div>
        <h2>Files &amp; Code</h2>
        <p>Browse connected GitHub repository files, inspect live CI check runs, and set up UI Assist. Local disk editing and interactive terminal PTY require the Desktop app.</p>
      </div>
      <div class="p39-hosted-actions">
        ${gh.connected ? smBtn('repo-browse', 'Reload Repo Tree', 'primary') + smBtn('repo-checks', 'Live CI Checks') : m.link('integrations', 'Connect GitHub →')}
        ${gh.connected && canManage ? smBtn('repo-ui-assist', 'Install UI Assist Embed') : ''}
      </div>
    </div>
    ${
      gh.connected
        ? `<div class="p39-card" style="padding:12px 16px;">
            <div class="p39-hosted-banner">
              <div class="p39-hosted-actions">
                <strong>Connected Repository:</strong> <span class="p39-mono">${esc(gh.repo)}</span>
                ${pill(`Branch: ${gh.branch || 'main'}`, 'p39-pill-info')}
                ${gh.session?.pr_url ? `<a class="p39-hosted-pill p39-pill-ok" href="${esc(gh.session.pr_url)}" target="_blank" rel="noopener noreferrer">Active PR #${esc(gh.session.pr_number || '')}</a>` : ''}
              </div>
              ${canManage ? smBtn('repo-scaffold-ci', 'Scaffold CI') : ''}
            </div>
          </div>
          <div data-repo-checks-panel></div>
          <div class="p43-files-split">
            <section class="p39-card" data-repo-explorer>
              <p class="p39-empty">Loading repository tree for <code class="p39-mono">${esc(gh.repo)}</code>…</p>
            </section>
            <section class="p39-card p43-code-viewer-pane" data-repo-file-preview>
              <h3>Code Viewer</h3>
              <p class="p39-empty">Select any file from the repository tree on the left to preview its contents here.</p>
            </section>
          </div>`
        : `<aside class="p39-hosted-notice is-info"><span>No GitHub repository connected yet. Connect a GitHub repository in Integrations to browse files, inspect CI check runs, and install UI Assist.</span>${m.link('integrations', 'Open Integrations →')}</aside>`
    }
  `;
}

export function renderMemoryAndKbWorkspace(m) {
  const subTab = m.memorySubTab || 'living';
  const memories = Array.isArray(m.memories) ? m.memories : [];
  const kb = m.kb || null;
  const kbJobs = Array.isArray(m.kbJobs) ? m.kbJobs : [];
  const kbResults = Array.isArray(m.kbQueryResults) ? m.kbQueryResults : null;
  const canManage = Boolean(m.permissions?.canManageMemory || m.permissions?.canStopAll);

  const subNav = [
    ['living', `Living Memory (${memories.length})`],
    ['kb', `Knowledge Base & Query (${kbJobs.length} jobs)`],
  ]
    .map(
      ([id, text]) =>
        `<button type="button" class="p43-subtab${subTab === id ? ' is-active' : ''}" data-action="memory-subtab" data-subtab="${id}" aria-pressed="${subTab === id ? 'true' : 'false'}">${esc(text)}</button>`,
    )
    .join('');

  let bodyHtml = '';
  if (subTab === 'living') {
    bodyHtml = `
      <aside class="p39-hosted-notice is-info">
        <span><strong>Privacy &amp; Authority Boundary:</strong> Living Memory is stored in <code>HostedState.memories</code> (informational context only — never grants tool, repo, or spend permissions). Secrets are rejected fail-closed; syncing to <code>agent-os/shared-memory/LESSONS.md</code> is explicit, sanitized, previewed, and never pushes to <code>main</code>.</span>
      </aside>
      <div class="p39-hosted-banner">
        <label class="p43-search-label">
          <span class="p39-sr-only">Search Living Memory</span>
          <input type="search" data-memory-search placeholder="Search memories, tags, scope…" value="${esc(m.memorySearch || '')}">
        </label>
        <div class="p39-hosted-actions">
          ${canManage ? smBtn('new-memory', '+ Add Memory Note', 'primary') : ''}
          ${canManage && m.github?.connected && m.github.repo ? smBtn('sync-memory-repo', 'Preview & Sync to Branch', 'secondary') : ''}
        </div>
      </div>
      <div class="p43-phase-list">
        ${
          memories.length
            ? memories
                .map(
                  (mem) => `<article class="p39-card">
                    <div class="p39-hosted-banner">
                      <div>
                        <h4>${esc(mem.title)}</h4>
                        <div class="p43-thread-badges">
                          ${mem.pinned ? pill('Pinned', 'p39-pill-ok') : ''}
                          ${pill(mem.scope || 'workspace', 'p39-pill-info')}
                          ${pill(`rev ${mem.revision ?? 1}`)}
                          ${(mem.tags || []).map((t) => pill('#' + t)).join('')}
                        </div>
                      </div>
                      <div class="p39-hosted-actions">
                        ${canManage ? smBtn('toggle-pin-memory', mem.pinned ? 'Unpin' : 'Pin', 'secondary', `data-memory-id="${esc(mem.id)}" data-pinned="${mem.pinned ? '1' : '0'}" data-rev="${esc(String(mem.revision ?? 1))}"`) : ''}
                        ${canManage ? smBtn('forget-memory', 'Forget', 'danger', `data-memory-id="${esc(mem.id)}"`) : ''}
                      </div>
                    </div>
                    <p class="p39-output" style="margin-top:8px;">${esc(mem.content)}</p>
                    <p class="p43-composer-hint">Updated ${hostedTime(mem.updated_at || mem.created_at)} · Source: ${esc(mem.provenance || 'manual')}</p>
                  </article>`,
                )
                .join('')
            : '<p class="p39-empty">No Living Memory entries yet. Click <strong>+ Add Memory Note</strong> to capture architectural decisions or lessons.</p>'
        }
      </div>
      ${
        m.repoLessonsPreview
          ? `<details class="p39-disclosure"><summary>Connected Repo <code>agent-os/shared-memory/LESSONS.md</code> (read-only preview)</summary><pre class="p39-code-view">${esc(m.repoLessonsPreview)}</pre></details>`
          : ''
      }
    `;
  } else {
    bodyHtml = `
      <div class="p39-card">
        <div class="p39-hosted-banner">
          <div>
            <h3>Shared Knowledge Base</h3>
            <p>${
              kb
                ? `Repo: <code>${esc(kb.repository_url)}</code> (${esc(kb.branch || 'main')} · <code>${esc(kb.kb_root_path || 'kb')}</code>)`
                : 'Upload documents (up to 4 MB) or connect a KB repository to make project docs searchable.'
            }</p>
          </div>
          <div class="p39-hosted-actions">
            ${canManage ? smBtn('kb-config', kb ? 'Edit KB Repo' : 'Configure KB Repo') : ''}
            ${canManage ? smBtn('kb-upload', 'Upload Document', 'primary') : ''}
            ${canManage ? smBtn('kb-sync', 'Sync Now') : ''}
          </div>
        </div>
        <form class="p43-kb-query-form" data-kb-query-form style="margin-top:12px;">
          <label style="flex:1;">
            <span class="p39-sr-only">Search Knowledge Base</span>
            <input type="search" name="q" placeholder="Query indexed KB documents, attachments, and lessons…" value="${esc(m.kbQuery || '')}">
          </label>
          <button type="submit" class="p39-btn-primary p39-btn-sm">Search KB</button>
        </form>
        ${
          kbResults !== null
            ? `<div class="p43-phase-list" style="margin-top:10px;">
                ${
                  kbResults.length
                    ? kbResults
                        .map(
                          (r) => `<article class="p43-msg-card">
                            <div class="p39-hosted-banner">
                              <strong>${esc(r.title)}</strong>
                              ${pill(r.source, 'p39-pill-info')}
                            </div>
                            <p>${esc(r.snippet)}</p>
                            <p class="p39-mono" style="font-size:12px;">Citation: ${esc(r.citation)}</p>
                          </article>`,
                        )
                        .join('')
                    : '<p class="p39-empty">No Knowledge Base matches for that query.</p>'
                }
              </div>`
            : ''
        }
      </div>
      <div class="p39-card" style="margin-top:12px;">
        <h3>Ingestion &amp; Sync Jobs</h3>
        ${
          kbJobs.length
            ? `<div class="p39-table-wrap"><table class="p39-table"><thead><tr><th>Job ID</th><th>Source</th><th>Status</th><th>Updated</th></tr></thead><tbody>
                ${kbJobs
                  .slice(0, 15)
                  .map(
                    (j) => `<tr><td class="p39-mono">${esc(j.id)}</td><td>${esc(j.source_provider || 'upload')}</td><td>${pill(label(j.status), j.status === 'committed' ? 'p39-pill-ok' : j.status === 'failed' ? 'p39-pill-danger' : 'p39-pill-info')}</td><td>${hostedTime(j.updated_at || j.created_at)}</td></tr>`,
                  )
                  .join('')}
              </tbody></table></div>`
            : '<p class="p39-empty">No KB sync jobs recorded yet.</p>'
        }
      </div>
    `;
  }

  return `
    <div class="p39-hosted-banner">
      <div>
        <h2>Memory &amp; Knowledge Base</h2>
        <p>Curate workspace Living Memory with opt-in sanitized branch sync, and search or upload Knowledge Base documents.</p>
      </div>
    </div>
    <div class="p43-subtabs" role="tablist" aria-label="Memory and KB sections">${subNav}</div>
    ${bodyHtml}
  `;
}

export function renderSkillsStudioSection(m) {
  const skills = Array.isArray(m.skills?.skills) ? m.skills.skills : Array.isArray(m.skills) ? m.skills : [];
  const bundled = Array.isArray(m.skills?.bundled) ? m.skills.bundled : [];
  const canManage = Boolean(m.permissions?.canStopAll || m.permissions?.canManageIntegrations);
  return `
    <div class="p39-hosted-banner">
      <div>
        <h3>Skills Studio</h3>
        <p>${skills.length} custom workspace skill(s) · ${bundled.length} bundled canonical Agent OS skills available.</p>
      </div>
      ${canManage ? smBtn('new-skill', '+ New Workspace Skill', 'primary') : ''}
    </div>
    <div class="p39-card-grid-2" style="margin-top:10px;">
      <section class="p39-card">
        <h4>Custom Workspace Skills (${skills.length})</h4>
        ${
          skills.length
            ? skills
                .map(
                  (s) => `<article class="p43-msg-card" style="margin-top:8px;">
                    <div class="p39-hosted-banner">
                      <strong>${esc(s.title || s.name || s.slug || s.id)}</strong>
                      ${pill(s.status || 'draft', s.status === 'active' ? 'p39-pill-ok' : 'p39-pill-info')}
                    </div>
                    <p class="p39-mono">${esc(s.slug || s.id || '')} · v${esc(String(s.version ?? 1))}</p>
                  </article>`,
                )
                .join('')
            : '<p class="p39-empty">No custom skills created yet. Click <strong>+ New Workspace Skill</strong> to author one.</p>'
        }
      </section>
      <section class="p39-card">
        <h4>Bundled Canonical Skills (${bundled.length})</h4>
        <div class="p43-sprint-rows" style="max-height:360px;overflow-y:auto;">
          ${
            bundled.length
              ? bundled
                  .slice(0, 60)
                  .map(
                    (b) => `<div class="p43-sprint-row">
                      <span class="p39-mono">${esc(typeof b === 'string' ? b : b.slug || b.name || b.id)}</span>
                      <span>${esc(typeof b === 'string' ? 'Bundled skill' : b.title || b.description || '')}</span>
                    </div>`,
                  )
                  .join('')
              : '<p class="p39-empty">Bundled skill index loads when connected as Owner/Admin.</p>'
          }
        </div>
      </section>
    </div>
  `;
}

export function renderIdentityDidSection(m) {
  const agents = Array.isArray(m.agents) ? m.agents : [];
  const catalog = Array.isArray(m.catalog) ? m.catalog : [];
  const canManage = Boolean(m.permissions?.canStopAll || m.permissions?.canManageIntegrations);
  const rows = [];
  const seen = new Set();
  for (const a of agents) {
    const slug = a.agent_role || a.agent_id;
    seen.add(slug);
    rows.push({
      slug,
      name: a.display_name || a.name || slug,
      identity: a.identity_ref || null,
      status: a.identity_status || (a.identity_ref ? 'bound' : 'unverified'),
      online: true,
    });
  }
  for (const c of catalog.slice(0, 40)) {
    const slug = c.slug || c.id;
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    rows.push({
      slug,
      name: c.name || slug,
      identity: c.identity || null,
      status: c.identity ? 'bound' : 'unverified',
      online: false,
    });
  }
  return `
    <div class="p39-hosted-banner">
      <div>
        <h3>Agent Identity &amp; DIDs</h3>
        <p>Inspect verified vs unverified Agent DIDs and bind Concordium / W3C DIDs directly to specialist definitions.</p>
      </div>
    </div>
    <div class="p39-table-wrap" style="margin-top:10px;">
      <table class="p39-table">
        <thead><tr><th>Agent</th><th>Status</th><th>DID Reference</th><th>Action</th></tr></thead>
        <tbody>
          ${rows
            .map(
              (r) => `<tr>
                <td><strong>${esc(r.name)}</strong><div class="p39-mono" style="color:var(--p41-grey);">${esc(r.slug)}</div></td>
                <td>${pill(label(r.status), r.identity ? 'p39-pill-ok' : 'p39-pill-warn')}</td>
                <td class="p39-mono">${esc(r.identity || 'Not bound')}</td>
                <td>${canManage ? smBtn('set-agent-id', 'Bind / Set DID', 'secondary', `data-agent-slug="${esc(r.slug)}" data-agent-name="${esc(r.name)}" data-current-id="${esc(r.identity || '')}"`) : '—'}</td>
              </tr>`,
            )
            .join('')}
        </tbody>
      </table>
    </div>
  `;
}

export function openNewPhaseDialog(root, m, requestFn, reload, accessChanged, phase = null) {
  const statusOptions = (values, selected) => values.map(v =>
    `<option value="${v}" ${v === selected ? 'selected' : ''}>${esc(label(v))}</option>`).join('');
  const dialog = document.createElement('dialog');
  dialog.setAttribute('aria-labelledby', 'new-phase-title');
  dialog.innerHTML = `<form class="p43-dialog-form">
    <h2 id="new-phase-title">${phase ? 'Edit' : 'Create'} Phase &amp; Sprints</h2>
    <p>Stored authoritatively in <code>HostedState.planning</code>. Sync to a non-protected repo branch separately when ready.</p>
    <label>Phase title<input name="name" required maxlength="140" value="${esc(phase?.name || '')}" placeholder="e.g. Phase 43 — Unified Threads" ></label>
    <label>Description<textarea name="description" rows="2" maxlength="400">${esc(phase?.description || '')}</textarea></label>
    <label>Target date (optional)<input name="target_date" type="date" value="${esc(phase?.target_date || '')}"></label>
    <label>Phase status<select name="status">${statusOptions(['planned','active','complete'], phase?.status || 'active')}</select></label>
    <label>Completion evidence<input name="completion_evidence" maxlength="400" value="${esc(phase?.completion_evidence || '')}"></label>
    ${(phase?.tasks || []).map((task, i) => `
      <fieldset><legend>Sprint ${i+1}</legend>
        <label>Name<input required name="name-${i}" maxlength="140" value="${esc(task.name)}"></label>
        <label>Status<select name="status-${i}">${statusOptions(['planned','in_progress','needs_review','complete'], task.status)}</select></label>
        <label>Completion evidence<input name="proof-${i}" maxlength="400" value="${esc(task.completion_evidence || '')}"></label>
      </fieldset>`).join('')}
    <label>New sprint names (one per line, optional)<textarea name="sprints_lines" rows="3" placeholder="Sprint 1: Core protocol&#10;Sprint 2: Hosted UI"></textarea></label>
    <p role="alert" data-err></p>
    <div class="p39-hosted-actions">
      <button type="submit" class="p39-btn-primary">${phase ? 'Save changes' : 'Create Phase'}</button>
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
    const current = (phase?.tasks || []).map((task, i) => ({
      ...task, name: String(fd.get('name-' + i)).trim(), status: fd.get('status-' + i),
      completion_evidence: String(fd.get('proof-' + i)).trim() || null,
    }));
    const additions = String(fd.get('sprints_lines') || '')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map(name => ({ id: 'sprint-' + crypto.randomUUID(), name, status: 'planned' }));
    const sprints = [...current, ...additions];
    if (sprints.length > 64) {
      errEl.textContent = 'A phase supports up to 64 sprints.';
      return;
    }
    submitBtn.disabled = cancelBtn.disabled = true;
    try {
      await requestFn(
        m.base + 'gantt/phases' + (phase ? '/' + encodeURIComponent(phase.id) : ''),
        m.session,
        AbortSignal.timeout(12000),
        {
          name: String(fd.get('name') || '').trim(),
          description: String(fd.get('description') || '').trim(),
          target_date: String(fd.get('target_date') || '').trim() || null,
          status: fd.get('status'),
          completion_evidence: String(fd.get('completion_evidence') || '').trim() || null,
          expected_revision: m.gantt.revision,
          sprints,
        },
        phase ? 'PATCH' : 'POST',
      );
      if (!dialog.isConnected) return;
      dialog.close();
      void reload(phase ? 'Phase updated.' : 'Phase created.');
    } catch (err) {
      cancelBtn.disabled = submitBtn.disabled = false;
      if ([401, 403].includes(err.status)) {
        dialog.close();
        accessChanged(m.session);
        return;
      }
      errEl.textContent = err.serverError || err.message || 'Could not create phase.';
    }
  });
  dialog.showModal();
}

export function openNewMemoryDialog(root, m, requestFn, reload, accessChanged) {
  const dialog = document.createElement('dialog');
  dialog.setAttribute('aria-labelledby', 'new-mem-title');
  dialog.innerHTML = `<form class="p43-dialog-form">
    <h2 id="new-mem-title">Add Living Memory Note</h2>
    <p>Informational context only — never paste API keys, tokens, or secrets (rejected fail-closed).</p>
    <label>Title<input name="title" required maxlength="140" placeholder="e.g. Bounded pagination invariant"></label>
    <label>Scope<select name="scope"><option value="workspace">Workspace-wide</option></select></label>
    <label>Tags (comma-separated)<input name="tags" placeholder="architecture, security, ui"></label>
    <label>Lesson / decision<textarea name="content" rows="4" required maxlength="4000"></textarea></label>
    <label class="p43-checkbox-label"><input type="checkbox" name="pinned"><span>Pin to top of Living Memory</span></label>
    <p role="alert" data-err></p>
    <div class="p39-hosted-actions">
      <button type="submit" class="p39-btn-primary">Save Memory Note</button>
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
    const tags = String(fd.get('tags') || '').split(',').map((t) => t.trim()).filter(Boolean);
    submitBtn.disabled = cancelBtn.disabled = true;
    try {
      await requestFn(
        m.base + 'memory',
        m.session,
        AbortSignal.timeout(12000),
        {
          title: String(fd.get('title') || '').trim(),
          scope: String(fd.get('scope') || 'workspace'),
          tags,
          content: String(fd.get('content') || '').trim(),
          pinned: form.querySelector('[name="pinned"]').checked,
        },
        'POST',
      );
      if (!dialog.isConnected) return;
      dialog.close();
      void reload('Saved memory note in HostedState.memories.');
    } catch (err) {
      cancelBtn.disabled = submitBtn.disabled = false;
      if ([401, 403].includes(err.status)) {
        dialog.close();
        accessChanged(m.session);
        return;
      }
      errEl.textContent = err.serverError || err.message || 'Could not save memory note.';
    }
  });
  dialog.showModal();
}

export function openNewSkillDialog(root, m, requestFn, reload, accessChanged) {
  const dialog = document.createElement('dialog');
  dialog.setAttribute('aria-labelledby', 'new-skill-title');
  dialog.innerHTML = `<form class="p43-dialog-form">
    <h2 id="new-skill-title">Create Workspace Skill</h2>
    <label>Slug (lowercase letters/digits/hyphens)<input name="slug" required pattern="[a-z][a-z0-9\\-]{1,63}" placeholder="e.g. release-checklist"></label>
    <label>Title<input name="title" required maxlength="120" placeholder="Release Verification Checklist"></label>
    <label>Instructions (SKILL.md body)<textarea name="body" rows="5" required placeholder="Describe exact verification steps and invariants…"></textarea></label>
    <p role="alert" data-err></p>
    <div class="p39-hosted-actions">
      <button type="submit" class="p39-btn-primary">Create Skill</button>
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
      await requestFn(
        m.base + 'skills',
        m.session,
        AbortSignal.timeout(12000),
        {
          action: 'create',
          slug: String(fd.get('slug') || '').trim(),
          title: String(fd.get('title') || '').trim(),
          body: String(fd.get('body') || '').trim(),
        },
        'POST',
      );
      if (!dialog.isConnected) return;
      dialog.close();
      void reload('Workspace skill created.');
    } catch (err) {
      cancelBtn.disabled = submitBtn.disabled = false;
      if ([401, 403].includes(err.status)) {
        dialog.close();
        accessChanged(m.session);
        return;
      }
      errEl.textContent = err.serverError || err.message || 'Could not create skill.';
    }
  });
  dialog.showModal();
}

export async function previewBranchSync(root, model, kind, requestFn, refresh, isCurrent) {
  const path = model.base + (kind === 'planning' ? 'gantt/phases' : 'memory') + '/sync-repo';
  const branch = 'agent-os/' + kind + '-sync-' + Date.now();
  const preview = await requestFn(path, model.session, AbortSignal.timeout(15000), { dry_run: true, branch }, 'POST');
  if (!isCurrent()) return;
  if (!preview.dry_run || !preview.content_sha256 || preview.target_branch !== branch) throw new Error('Incomplete preview');
  const dialog = document.createElement('dialog');
  dialog.setAttribute('aria-label', 'Review branch sync');
  dialog.innerHTML = `<div class="p43-dialog-form">
    <h2>Review branch sync</h2>
    <p>${esc(model.github.repo)} · ${esc(branch)}</p>
    <p>Write the following snapshot to <code>${esc(preview.file_path)}</code> on a new branch. Review any replacements before merging.</p>
    <pre class="p39-code-view">${esc(preview.preview)}</pre>
    <p role="alert"></p>
    <div class="p39-hosted-actions">
      <button type="button" class="p39-btn-primary" data-confirm>Commit to new branch</button>
      <button type="button" class="p39-btn-secondary" data-cancel>Cancel</button>
    </div>
  </div>`;
  const submit = dialog.querySelector('[data-confirm]');
  const cancel = dialog.querySelector('[data-cancel]');
  cancel.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  dialog.addEventListener('cancel', e => { if (cancel.disabled) e.preventDefault(); });
  submit.addEventListener('click', async () => {
    submit.disabled = cancel.disabled = true;
    try {
      await requestFn(path, model.session, AbortSignal.timeout(30000), {
        branch, dry_run: false, confirm_commit: true, expected_git_sha: preview.current_git_sha,
        expected_content_sha256: preview.content_sha256, expected_repo: model.github.repo,
        expected_base_branch: model.github.branch || 'main',
      }, 'POST');
      if (!dialog.isConnected) return;
      dialog.close();
      void refresh('Committed snapshot on ' + branch + '.');
    } catch (err) {
      cancel.disabled = false;
      dialog.querySelector('[role=alert]').textContent = err.serverError || 'Could not confirm sync. Check the branch before retrying.';
    }
  });
  root.append(dialog);
  dialog.showModal();
}
