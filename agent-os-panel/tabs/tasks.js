/**
 * Tasks Tab — Kanban board (Queued → Active → Done → Failed)
 */
import { state, fetchJson, postJson, patchJson, registerTab, onWsMessage, escapeHtml, truncate, showModal, closeModal, showAlert, renderMarkdownSafe, agentName, refreshAgentNameMap } from '../app.js';

let tasks = [];
let kanbanFilterText = '';
let kanbanFilterPriority = 'all';
let kanbanDraggedTaskId = '';

const COLUMNS = [
  { id: 'pending', label: 'Queued', color: 'var(--text-muted)' },
  { id: 'in_progress', label: 'Active', color: 'var(--accent)' },
  { id: 'done', label: 'Done', color: 'var(--success)' },
  { id: 'failed', label: 'Failed', color: 'var(--danger)' },
];

const PRIORITY_ORDER = { critical: 0, high: 1, normal: 2, low: 3 };
const NEXT_STATUS = { pending: 'in_progress', in_progress: 'done', done: 'pending', failed: 'pending', blocked: 'pending' };

function renderKanban() {
  const el = document.getElementById('tasks-kanban');
  if (!el) return;

  const q = kanbanFilterText.trim().toLowerCase();
  const filteredTasks = tasks.filter((t) => {
    if (kanbanFilterPriority !== 'all' && (t.priority || 'normal') !== kanbanFilterPriority) return false;
    if (!q) return true;
    return (t.title || '').toLowerCase().includes(q)
      || (t.assigned_to || '').toLowerCase().includes(q)
      || (t.task_id || '').toLowerCase().includes(q);
  });

  const filterBar = `
    <div style="grid-column:1 / -1;display:flex;flex-wrap:wrap;gap:8px;align-items:center;padding:6px 4px 10px;border-bottom:1px solid var(--border);margin-bottom:6px;">
      <input type="search" id="kanban-filter-search" value="${escapeHtml(kanbanFilterText)}" placeholder="Filter tasks by title, agent, or ID…" style="flex:1 1 200px;max-width:320px;padding:5px 8px;font-size:12px;background:var(--bg-base);border:1px solid var(--border);color:var(--text-primary);border-radius:4px;" />
      <select id="kanban-filter-priority" style="padding:5px 8px;font-size:12px;background:var(--bg-base);border:1px solid var(--border);color:var(--text-primary);border-radius:4px;">
        <option value="all" ${kanbanFilterPriority === 'all' ? 'selected' : ''}>All priorities</option>
        <option value="critical" ${kanbanFilterPriority === 'critical' ? 'selected' : ''}>Critical</option>
        <option value="high" ${kanbanFilterPriority === 'high' ? 'selected' : ''}>High</option>
        <option value="normal" ${kanbanFilterPriority === 'normal' ? 'selected' : ''}>Normal</option>
        <option value="low" ${kanbanFilterPriority === 'low' ? 'selected' : ''}>Low</option>
      </select>
      <span style="font-size:11px;color:var(--text-muted);">Drag cards across columns to update status · ${filteredTasks.length}/${tasks.length} shown</span>
    </div>
  `;

  el.innerHTML = filterBar + COLUMNS.map(col => {
    const colTasks = filteredTasks
      .filter(t => {
        if (col.id === 'failed') return t.status === 'failed' || t.status === 'blocked';
        return t.status === col.id;
      })
      .sort((a, b) => (PRIORITY_ORDER[a.priority] ?? 2) - (PRIORITY_ORDER[b.priority] ?? 2));

    return `<div class="kanban-column" data-column-status="${col.id}">
      <div class="kanban-column-header">
        <span style="color:${col.color}">${col.label}</span>
        <span class="badge badge-muted">${colTasks.length}</span>
      </div>
      <div class="kanban-column-body" data-drop-status="${col.id}">
        ${colTasks.length ? colTasks.map(t => `
          <div class="kanban-card priority-${escapeHtml(t.priority || 'normal')}" draggable="true" data-task-id="${escapeHtml(t.task_id)}">
            <div class="title">${escapeHtml(t.title || 'Untitled')}</div>
            <div style="font-size:10px;color:var(--text-muted);font-family:var(--mono);margin:2px 0;">${escapeHtml(t.task_id || '')}</div>
            <div class="meta">
              ${t.assigned_to ? `<span class="badge badge-info">${escapeHtml(agentName(t.assigned_to))}</span>` : ''}
              ${Array.isArray(t.depends_on) && t.depends_on.length ? `<span class="badge badge-warning" title="DAG dependencies: ${escapeHtml(t.depends_on.join(', '))}">DAG: ${t.depends_on.length}</span>` : ''}
              ${t.result_pr_url ? `<a href="${escapeHtml(t.result_pr_url)}" target="_blank" class="badge badge-success" title="Pull Request opened for review" data-ui-action="stop-propagation">🔀 PR</a>` : ''}
              ${t.result_ci_revision && t.result_ci_status && t.result_ci_status !== 'none' ? `<span class="badge ${t.result_ci_status === 'passing' ? 'badge-success' : t.result_ci_status === 'failing' ? 'badge-danger' : 'badge-warning'}" title="CI ${escapeHtml(t.result_ci_status)} for task commit ${escapeHtml(t.result_ci_revision)}">${t.result_ci_status === 'passing' ? '✓ CI' : t.result_ci_status === 'failing' ? '✗ CI' : '● CI'}</span>` : ''}
              ${t.priority && t.priority !== 'normal' ? `<span class="badge ${t.priority === 'critical' ? 'badge-danger' : t.priority === 'high' ? 'badge-warning' : 'badge-muted'}">${escapeHtml(t.priority)}</span>` : ''}
              ${t.category ? `<span style="color:var(--text-muted);font-size:10px">${escapeHtml(t.category)}</span>` : ''}
            </div>
            <div style="margin-top:6px;display:flex;gap:4px;flex-wrap:wrap;">
              <button class="btn btn-sm btn-secondary" data-action="advance" data-task-id="${escapeHtml(t.task_id)}" data-status="${NEXT_STATUS[t.status] || 'pending'}">
                ${t.status === 'done' ? 'Reopen' : t.status === 'pending' ? 'Start' : t.status === 'in_progress' ? 'Complete' : 'Reopen'}
              </button>
              <button class="btn btn-sm btn-secondary" data-action="smart-assign" data-task-id="${escapeHtml(t.task_id)}" title="Recommend best specialist via Phase 6 SmartDispatcher">Auto-Assign</button>
              <button class="btn btn-sm btn-secondary" data-action="detail" data-task-id="${escapeHtml(t.task_id)}">Detail</button>
            </div>
          </div>
        `).join('') : '<div class="empty-state" style="padding:20px;font-size:11px">Empty</div>'}
      </div>
    </div>`;
  }).join('');

  document.getElementById('kanban-filter-search')?.addEventListener('input', (e) => {
    kanbanFilterText = e.target.value;
    renderKanban();
  });
  document.getElementById('kanban-filter-priority')?.addEventListener('change', (e) => {
    kanbanFilterPriority = e.target.value;
    renderKanban();
  });
}

async function loadTaskCiStatus(ref, review) {
  const el = document.getElementById('task-ci-status');
  if (!el) return;
  const params = new URLSearchParams({ ref });
  if (review) {
    params.set('reviewPr', review.prNumber);
    params.set('reviewRepo', review.repository);
  }
  const data = await fetchJson(`/api/lobby/remote/repo/checks?${params}`);
  if (!el.isConnected) return; // modal closed while loading
  const freshness = document.querySelector('[data-review-freshness]');
  if (review && freshness) {
    freshness.textContent = data?.reviewHead
      ? data.reviewHead === review.revision ? 'Review matches the current PR head.' : 'The PR head moved. This review applies only to the recorded commit.'
      : 'Current PR head could not be verified.';
  }
  if (!data || data.error) {
    const err = String(data?.error || '');
    // 403 "Resource not accessible by integration" = the GitHub App lacks the Checks/Actions read
    // permission (older installs predate it). Point the owner at the fix instead of a raw error.
    if (/not accessible by integration/i.test(err) || /\b403\b/.test(err)) {
      el.innerHTML = `<span style="color:var(--color-warning,#eab308);">⚠ Your GitHub App can't read CI yet — it needs the <strong>Checks</strong> &amp; <strong>Actions</strong> (read) permissions. Open your app at <a href="https://github.com/settings/installations" target="_blank" style="color:var(--color-cyan);">GitHub → Installed apps</a>, add those permissions, and accept the update. New apps get them automatically.</span>`;
    } else {
      el.innerHTML = `<span style="color:var(--text-muted);">CI status unavailable${err ? ` — ${escapeHtml(err)}` : ''}</span>`;
    }
    return;
  }
  if (data.status === 'none' || data.total === 0) {
    el.innerHTML = `<span style="color:var(--text-muted);">No CI runs are available for this reference yet.</span>`;
    return;
  }
  const badge = data.conclusion === 'success'
    ? '<span class="badge badge-success">✓ CI passed</span>'
    : data.conclusion === 'failure'
      ? '<span class="badge badge-danger">✗ CI failed</span>'
      : '<span class="badge badge-warning">● CI running</span>';
  const runs = (data.runs || []).map(r => {
    const icon = r.conclusion === 'success' ? '✓' : (r.conclusion && r.conclusion !== 'neutral' && r.conclusion !== 'skipped') ? '✗' : '●';
    const link = r.html_url ? `<a href="${escapeHtml(r.html_url)}" target="_blank" style="color:var(--color-cyan);text-decoration:none;">${escapeHtml(r.name)} ↗</a>` : escapeHtml(r.name);
    return `<div style="font-size:11px;margin-top:2px;">${icon} ${link} <span style="color:var(--text-muted);">(${escapeHtml(r.conclusion || r.status)})</span></div>`;
  }).join('');
  el.innerHTML = `${badge}<div style="margin-top:4px;">${runs}</div>`;
}

function showTaskDetail(taskId) {
  const t = tasks.find(t => t.task_id === taskId);
  if (!t) return;
  const rawStatus = t._raw_status || t.status;
  const supervisedRun = t.shared_workspace_run || (t.workspace_supervision_available ? t.workspace_run?.id : undefined);
  showModal(`
    <h2>${escapeHtml(t.title)}</h2>
    <div class="form-group">
      <label>Status</label>
      <div><span class="badge badge-info">${escapeHtml(rawStatus)}</span></div>
    </div>
    <div class="form-group">
      <label>Description</label>
      <div style="font-size:13px;white-space:pre-wrap">${escapeHtml(t.description || '(none)')}</div>
    </div>
    ${lobbyMode === 'local' ? `
    <fieldset class="form-group" data-local-task-runs>
      <legend>Local agent runs</legend>
      <div data-local-run-history></div>
      <p role="status" data-local-run-status>Loading runs…</p>
      <label>Runtime
        <select data-local-run-runtime>
          <option value="codex-cli">Codex</option>
          <option value="claude-cli">Claude</option>
          <option value="gemini-cli">Gemini</option>
        </select>
      </label>
      <label style="display:inline-flex;align-items:center;gap:6px;font-size:12px;margin:0 8px;">
        <input type="checkbox" data-local-run-worktree checked /> Isolate in Git worktree
      </label>
      <button type="button" class="btn btn-secondary btn-sm" data-local-run-start hidden>Run task</button>
      <button type="button" class="btn btn-secondary btn-sm" data-local-run-retry hidden>Start new attempt</button>
      <button type="button" class="btn btn-secondary btn-sm" data-local-run-resume hidden>Resume interrupted run</button>
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px;">
        <button type="button" class="btn btn-secondary btn-sm" data-worktree-diff>View Worktree Diff</button>
        <button type="button" class="btn btn-primary btn-sm" data-worktree-merge hidden>Merge Worktree</button>
        <button type="button" class="btn btn-danger btn-sm" data-worktree-discard hidden>Discard Worktree</button>
      </div>
      <div data-worktree-diff-view style="margin-top:8px;"></div>
    </fieldset>` : ''}
    ${t.workspace_run ? `<p>Workspace run <code>${escapeHtml(t.workspace_run.id)}</code> · ${escapeHtml(t.workspace_run.state)}
      · Source <code>${escapeHtml(t.workspace_run.sourceRevision)}</code></p>
      ${t.workspace_run.profileId ? `<p>Profile ${escapeHtml(t.workspace_run.profileId)} · Region ${escapeHtml(t.workspace_run.region)}
        · Cleanup ${escapeHtml(t.workspace_run.cleanup)}</p>` : ''}
      <button type="button" class="btn btn-secondary btn-sm" data-workspace-evidence>Load workspace evidence</button>
      <p role="status" data-workspace-status></p><div data-workspace-artifacts></div>` : ''}
    ${supervisedRun ? `<details data-workspace-supervision><summary>Private run supervision</summary>
      <p role="status" data-supervision-status></p><div data-supervision-content></div>
    </details>` : ''}
    ${t.result_pr_url ? `
    <div class="form-group">
      <label>Pull Request</label>
      <a href="${escapeHtml(t.result_pr_url)}" target="_blank" class="btn btn-primary btn-sm" style="text-decoration:none;">🔀 Review this task's changes on GitHub ↗</a>
      ${t.result_ci_revision && rawStatus === 'completed' && lobbyMode === 'swarm' ? '<button type="button" class="btn btn-secondary btn-sm" data-request-review>Request independent review</button>' : ''}
    </div>` : ''}
    ${t.review ? `<p>Review of task <code>${escapeHtml(t.review.taskId)}</code> for
      <code>${escapeHtml(t.review.revision)}</code></p><p role="status" data-review-freshness>Verifying PR head…</p>` : ''}
    ${t.review || t.result_ci_revision || t.result_branch ? `
    <div class="form-group">
      <label>CI (build &amp; test)</label>
      ${t.review || t.result_ci_revision
        ? `<p>Checks for commit <code>${escapeHtml(t.review?.revision || t.result_ci_revision)}</code></p>`
        : `<p>Current branch checks for <code>${escapeHtml(t.result_branch)}</code>. This task predates commit-specific evidence.</p>`}
      <div id="task-ci-status" style="font-size:12px;color:var(--text-muted);">Checking…</div>
    </div>` : ''}
    ${t.result ? `
    <div class="form-group">
      <label>Result (agent report)</label>
      <div style="font-size:12px;max-height:320px;overflow:auto;background:var(--bg-surface);border:1px solid var(--border);border-radius:6px;padding:12px;line-height:1.5;">${renderMarkdownSafe(t.result)}</div>
    </div>` : ''}
    ${t.progress ? `
    <div class="form-group">
      <label>Progress</label>
      <div style="font-size:12px;white-space:pre-wrap;">${escapeHtml(String(t.progress))}</div>
    </div>` : ''}
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px 16px;">
      <div class="form-group"><label>Assigned To</label><div style="font-size:12px;">${escapeHtml(agentName(t.assigned_to) || 'unassigned')}</div></div>
      <div class="form-group"><label>Assigned By</label><div style="font-size:12px;">${escapeHtml(agentName(t.assigned_by))}</div></div>
      <div class="form-group"><label>Priority</label><div style="font-size:12px;">${escapeHtml(t.priority || 'normal')}</div></div>
      <div class="form-group"><label>Category</label><div style="font-size:12px;">${escapeHtml(t.category || 'general')}</div></div>
      <div class="form-group"><label>Created</label><div style="font-size:12px;">${escapeHtml(t.created_at || t.assigned_at || '?')}</div></div>
      <div class="form-group"><label>Task ID</label><div style="font-size:10px;font-family:var(--mono);">${escapeHtml(t.task_id)}</div></div>
    </div>
    <details class="form-group" data-task-trace style="margin-top:8px;">
      <summary style="cursor:pointer;font-size:12px;font-weight:600;">Run Trace &amp; Cost Attribution</summary>
      <div data-task-trace-body style="margin-top:8px;font-size:12px;color:var(--text-muted);">Expand to load trace timeline, recalled skills, and token/cost attribution…</div>
    </details>
    <details class="form-group" data-task-handoffs style="margin-top:6px;">
      <summary style="cursor:pointer;font-size:12px;font-weight:600;">Maker-Checker Handoff Reviews</summary>
      <div data-task-handoffs-body style="margin-top:8px;font-size:12px;color:var(--text-muted);">Expand to inspect typed handoffs for this task…</div>
    </details>
    ${t.dependencies?.length || t.depends_on?.length ? `<div class="form-group"><label>Dependencies (DAG)</label><div>${escapeHtml((t.depends_on || t.dependencies).join(', '))}${t.dag_state ? ` <span class="badge badge-info">${escapeHtml(t.dag_state)}</span>` : ''}</div></div>` : ''}
    <div class="form-actions">
      <button class="btn btn-danger btn-sm" data-action="delete-modal" data-task-id="${escapeHtml(t.task_id)}">Delete</button>
      ${['done', 'failed', 'completed', 'cancelled'].includes(rawStatus) || t.status === 'done' || t.status === 'failed' ? `
        <button class="btn btn-secondary btn-sm" data-action="reopen-modal" data-task-id="${escapeHtml(t.task_id)}">${t.output_mode === 'workspace' ? 'Reopen for workspace launch' : 'Reopen & Re-run'}</button>` : ''}
      <span style="flex:1"></span>
      <button class="btn btn-secondary" data-ui-action="hide-modal-overlay">Close</button>
    </div>
  `);

  const ciRef = t.review?.revision || t.result_ci_revision || t.result_branch;
  if (ciRef) loadTaskCiStatus(ciRef, t.review);
  document.querySelector('[data-request-review]')?.addEventListener('click', () => showCreateModal(t));
  const localRuns = document.querySelector('[data-local-task-runs]');
  if (localRuns) showLocalTaskRuns(localRuns, t.task_id);
  const traceDrawer = document.querySelector('[data-task-trace]');
  if (traceDrawer) {
    traceDrawer.addEventListener('toggle', async () => {
      if (!traceDrawer.open) return;
      const bodyEl = traceDrawer.querySelector('[data-task-trace-body]');
      if (!bodyEl) return;
      bodyEl.textContent = 'Loading run trace…';
      const traceUrl = (lobbyMode === 'swarm' ? '/api/lobby/remote/tasks/' : '/api/tasks/') + encodeURIComponent(t.task_id) + '/trace';
      const res = await fetchJson(traceUrl);
      if (res?.error || !res?.trace) {
        bodyEl.textContent = res?.error || 'Trace unavailable for this task.';
        return;
      }
      const tr = res.trace;
      const bud = res.budget;
      const skillsHtml = tr.recalledSkills?.length
        ? tr.recalledSkills.map(s => `<span class="badge badge-info" style="margin-right:4px;">${escapeHtml(s)}</span>`).join('')
        : '<span style="color:var(--text-muted);">None recorded</span>';
      const budgetBar = bud?.utilizationPct != null
        ? `<div style="margin:6px 0;"><div style="font-size:11px;">Lobby period budget: ${escapeHtml(bud.totalTokens)} / ${escapeHtml(bud.periodLimitTokens)} tok (${escapeHtml(bud.utilizationPct)}%) · ~$${escapeHtml(bud.estimatedCostUsd)}</div>
           <div style="height:6px;background:var(--bg-elevated);border-radius:3px;overflow:hidden;margin-top:3px;"><div style="height:100%;width:${Math.min(100, Number(bud.utilizationPct) || 0)}%;background:var(--color-cyan);"></div></div></div>`
        : '';
      const timelineHtml = (tr.timeline || []).length
        ? `<ol style="margin:6px 0 0 16px;padding:0;">${tr.timeline.map(ev => `<li style="margin-bottom:4px;"><code>${escapeHtml(ev.kind)}</code> ${escapeHtml(ev.summary)} <span style="font-size:10px;color:var(--text-muted);">${escapeHtml(ev.at)}</span></li>`).join('')}</ol>`
        : '<div style="margin-top:6px;">No trace events recorded yet.</div>';
      bodyEl.innerHTML = `
        <div><strong>Tokens:</strong> ${Number(tr.tokens?.total || 0)} · <strong>Est. Cost:</strong> $${Number(tr.tokens?.estimatedCostUsd || 0).toFixed(5)}</div>
        <div style="margin-top:4px;"><strong>Recalled Skills:</strong> ${skillsHtml}</div>
        ${budgetBar}
        ${timelineHtml}
      `;
    });
  }
  const supervision = document.querySelector('[data-workspace-supervision]');
  if (supervision) showRunSupervision(supervision, supervisedRun);

  const handoffsDrawer = document.querySelector('[data-task-handoffs]');
  if (handoffsDrawer) {
    handoffsDrawer.addEventListener('toggle', async () => {
      if (!handoffsDrawer.open) return;
      const bodyEl = handoffsDrawer.querySelector('[data-task-handoffs-body]');
      if (!bodyEl) return;
      bodyEl.textContent = 'Loading handoffs…';
      const res = await fetchJson(`/api/coordination/handoffs?taskId=${encodeURIComponent(t.task_id)}`).catch(() => null);
      const list = res?.handoffs || [];
      if (!list.length) {
        bodyEl.textContent = 'No typed Maker-Checker handoffs submitted for this task yet.';
        return;
      }
      bodyEl.innerHTML = list.map((h) => `
        <div style="padding:6px 8px;border:1px solid var(--border);border-radius:6px;margin-bottom:6px;">
          <div><strong>${escapeHtml(h.fromAgent)}</strong> → <strong>${escapeHtml(h.toAgent)}</strong> <span class="badge badge-info">${escapeHtml(h.status)}</span></div>
          <div style="margin-top:3px;">${escapeHtml(h.summary || '')}</div>
          ${h.status === 'pending_review' ? `
            <div style="margin-top:6px;display:flex;gap:6px;">
              <button class="btn btn-primary btn-sm" data-handoff-approve="${escapeHtml(h.handoffId)}">Approve Handoff</button>
            </div>
          ` : ''}
        </div>
      `).join('');
      bodyEl.querySelectorAll('[data-handoff-approve]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          await postJson(`/api/coordination/handoffs/${encodeURIComponent(btn.dataset.handoffApprove)}/review`, {
            reviewerAgent: 'panel-reviewer',
            decision: 'approved',
          });
          bodyEl.textContent = 'Handoff approved.';
        });
      });
    });
  }
  const evidence = document.querySelector('[data-workspace-evidence]');
  evidence?.addEventListener('click', async () => {
    const status = document.querySelector('[data-workspace-status]');
    const output = document.querySelector('[data-workspace-artifacts]');
    evidence.disabled = true;
    status.textContent = 'Loading workspace evidence…';
    try {
      const result = await fetchJson('/api/lobby/remote/hosted-runs/' + encodeURIComponent(t.workspace_run.id));
      const artifacts = result?.run?.artifacts;
      output.innerHTML = artifacts ? [
        Number.isInteger(artifacts.exitCode) ? `<p>Exit code ${artifacts.exitCode}</p>` : '',
        artifacts.patchUnavailable === 'size_limit' ? '<p>Patch exceeds the artifact size limit.</p>' : '',
        artifacts.patchUnavailable === 'credential_redacted' ? '<p>Patch withheld because it contains a provider credential.</p>' : '',
        ...[['logs', 'Logs'], ['tests', 'Test results'], ['patch', 'Patch']].filter(([key]) => artifacts[key])
          .map(([key, label]) => `<details><summary>${label}</summary><pre>${escapeHtml(artifacts[key])}</pre></details>`),
      ].join('') : '';
      if (artifacts?.patch) {
        const download = document.createElement('button');
        download.type = 'button';
        download.className = 'btn btn-secondary btn-sm';
        download.textContent = 'Download patch';
        download.addEventListener('click', () => {
          const href = URL.createObjectURL(new Blob([artifacts.patch], { type: 'text/x-diff' }));
          const link = document.createElement('a');
          link.href = href;
          link.download = 'workspace-' + t.workspace_run.id + '.patch';
          link.click();
          setTimeout(() => URL.revokeObjectURL(href), 1000);
        });
        output.prepend(download);
      }
      status.textContent = result?.error || (artifacts ? 'Workspace evidence loaded.' : 'Workspace evidence is unavailable.');
    } finally {
      evidence.disabled = false;
    }
  });

  document.querySelector('[data-action="delete-modal"]')?.addEventListener('click', async () => {
    if (confirm('Delete this task?')) {
      const base = lobbyMode === 'swarm' ? '/api/lobby/remote/tasks' : '/api/tasks';
      await postJson(`${base}/${encodeURIComponent(t.task_id)}/delete`, {});
      closeModal();
      await refresh();
    }
  });

  document.querySelector('[data-action="reopen-modal"]')?.addEventListener('click', async () => {
    const base = lobbyMode === 'swarm' ? '/api/lobby/remote/tasks' : '/api/tasks';
    // In swarm mode 'assigned' re-delivers the task to the assignee (the server re-sends
    // lobby-task-assigned); locally 'pending' re-queues the work item.
    await patchJson(`${base}/${encodeURIComponent(t.task_id)}`, { status: lobbyMode === 'swarm' ? 'assigned' : 'pending' });
    closeModal();
    await refresh();
  });
}

function showRunSupervision(panel, runId) {
  const url = '/api/lobby/remote/hosted-runs/' + encodeURIComponent(runId) + '/supervision';
  const status = panel.querySelector('[data-supervision-status]');
  const content = panel.querySelector('[data-supervision-content]');
  const visible = () => panel.isConnected && panel.open && document.getElementById('modal-overlay').style.display !== 'none';
  const actions = { enable: 'Enable supervision', grant: 'Share status', revoke: 'Remove viewer',
    transfer: 'Transfer control', cancel: 'Cancel workspace run', 'share-tests': 'Share test results',
    'hide-tests': 'Stop sharing test results', 'request-review': 'Request evidence review',
    approve: 'Approve evidence', reject: 'Reject evidence' };
  let snapshot;
  let pending = false;
  const actionButton = action => `<button class="btn btn-secondary btn-sm" type="button" data-supervision-action="${action}">${actions[action]}</button>`;
  const load = async (action, target, requestId) => {
    if (pending || !visible()) return;
    pending = true;
    const data = action ? await postJson(url, { action, target, requestId }) : await fetchJson(url);
    pending = false;
    if (!visible()) return;
    if (!data?.run) {
      if (!action) {
        content.replaceChildren();
        snapshot = undefined;
      }
      status.textContent = data?.error || 'Unable to load run supervision.';
      return;
    }
    status.textContent = action ? 'Run supervision updated.' : '';
    const next = JSON.stringify(data);
    if (snapshot === next) return;
    snapshot = next;
    const run = data.run;
    const candidates = new Map((data.candidates || []).map(member => [member.id, member.role]));
    for (const viewer of run.viewers || []) if (!candidates.has(viewer)) candidates.set(viewer, 'viewer');
    content.innerHTML = `<div data-evidence-request="${escapeHtml(run.evidenceReview?.id || '')}"><p>${escapeHtml(run.state)} · Cleanup ${escapeHtml(run.cleanup)}
      · Profile ${escapeHtml(run.profileId)} · Region ${escapeHtml(run.region)}</p>
      <p>Source <code>${escapeHtml(run.revision)}</code>${run.exitCode === null ? '' : ' · Exit code ' + Number(run.exitCode)}
      ${run.patchAvailable ? ' · Patch available to workspace reviewers' : ''}</p>
      ${run.controller ? `<p>Controller <code>${escapeHtml(run.controller)}</code></p>` : ''}
      ${run.canEnable ? actionButton('enable') : ''}
      ${run.canControl && candidates.size ? `
        <label>Member <select data-supervision-target>${[...candidates].map(([id, role]) =>
          `<option value="${escapeHtml(id)}">${escapeHtml(id)} (${escapeHtml(role)})</option>`).join('')}</select></label>
        ${actionButton('grant')} ${actionButton('revoke')} ${actionButton('transfer')}` : ''}
      ${run.canCancel ? actionButton('cancel') : ''}
      ${run.canControl ? actionButton(run.shareTests ? 'hide-tests' : 'share-tests') : ''}
      ${run.testResults ? `<details><summary>Shared test results</summary><pre>${escapeHtml(run.testResults)}</pre></details>` : ''}
      ${run.canRequestReview ? actionButton('request-review') : ''}
      ${run.evidenceReview ? `<p>Evidence review ${escapeHtml(run.evidenceReview.status)}.</p>` : ''}
      ${run.canControl && run.evidenceReview?.status === 'pending' ? actionButton('approve') + actionButton('reject') : ''}
      <ol>${run.events.map(event => `<li>${escapeHtml(event.action.replaceAll('_', ' '))} by
        ${escapeHtml(event.actor)}${event.target ? ' → ' + escapeHtml(event.target) : ''}
        <time datetime="${new Date(event.at).toISOString()}">${escapeHtml(new Date(event.at).toLocaleString())}</time></li>`).join('')}</ol></div>`;
  };
  let timer;
  const poll = async () => {
    if (!visible()) return;
    await load();
    if (visible()) timer = setTimeout(poll, 3000);
  };
  panel.addEventListener('toggle', () => {
    clearTimeout(timer);
    if (panel.open) void poll();
  });
  panel.addEventListener('click', async event => {
    const button = event.target.closest('[data-supervision-action]');
    if (!button || pending) return;
    const action = button.dataset.supervisionAction;
    const target = panel.querySelector('[data-supervision-target]')?.value;
    if (action === 'transfer' && !window.confirm('Transfer control to the selected member?')) return;
    if (action === 'cancel' && !window.confirm('Cancel this workspace run and queue cleanup?')) return;
    await load(action, target, panel.querySelector('[data-evidence-request]')?.dataset.evidenceRequest);
  });
}

function showLocalTaskRuns(panel, taskId) {
  const url = '/api/tasks/' + encodeURIComponent(taskId) + '/runs';
  const history = panel.querySelector('[data-local-run-history]');
  const status = panel.querySelector('[data-local-run-status]');
  const runtime = panel.querySelector('[data-local-run-runtime]');
  const worktreeToggle = panel.querySelector('[data-local-run-worktree]');
  const start = panel.querySelector('[data-local-run-start]');
  const retry = panel.querySelector('[data-local-run-retry]');
  const resume = panel.querySelector('[data-local-run-resume]');
  const diffBtn = panel.querySelector('[data-worktree-diff]');
  const mergeBtn = panel.querySelector('[data-worktree-merge]');
  const discardBtn = panel.querySelector('[data-worktree-discard]');
  const diffView = panel.querySelector('[data-worktree-diff-view]');
  const labels = {
    started: 'Run started', 'session-ready': 'Runtime session available', 'output-received': 'Runtime output received',
    completed: 'Run completed', failed: 'Runtime failed', interrupted: 'Relay restarted during this run',
    resumed: 'Run resumed',
  };
  let latest;
  let pending = false;
  let previousHistory;
  const isOpen = () => panel.isConnected && document.getElementById('modal-overlay').style.display !== 'none';
  const render = (runs) => {
    latest = runs.at(-1);
    const snapshot = JSON.stringify(runs);
    if (snapshot !== previousHistory) history.innerHTML = runs.map(run => `<details ${run === latest ? 'open' : ''}>
      <summary>${escapeHtml(run.runtime)} · ${escapeHtml(run.state)} · <code>${escapeHtml(run.id)}</code></summary>
      <p>Workspace <code>${escapeHtml(run.workspace)}</code></p>
      <ol>${run.events.map(event => `<li value="${Number(event.sequence)}">${escapeHtml(labels[event.type] || event.type)}
        <time datetime="${escapeHtml(event.at)}">${escapeHtml(new Date(event.at).toLocaleString())}</time></li>`).join('')}</ol>
    </details>`).join('');
    previousHistory = snapshot;
    start.hidden = Boolean(latest);
    retry.hidden = !latest || latest.state === 'running';
    resume.hidden = !latest?.canResume;
    status.textContent = latest?.state === 'running' ? 'The local relay is running this task.' : '';
  };
  const read = async (action) => {
    if (pending || !isOpen()) return;
    pending = true;
    [start, retry, resume].forEach(button => { button.disabled = true; });
    const data = action
      ? await postJson(url, { action, runtime: runtime.value, expectedRunId: latest?.id, useWorktree: Boolean(worktreeToggle?.checked) })
      : await fetchJson(url);
    pending = false;
    if (!isOpen()) return;
    [start, retry, resume].forEach(button => { button.disabled = false; });
    if (Array.isArray(data?.runs)) render(data.runs);
    else status.textContent = data?.error || 'Unable to read local runs.';
  };
  start.addEventListener('click', () => read('start'));
  retry.addEventListener('click', () => read('retry'));
  resume.addEventListener('click', () => read('resume'));
  const loadDiff = async () => {
    if (!diffView) return;
    status.textContent = 'Loading worktree diff…';
    const d = await fetchJson('/api/tasks/' + encodeURIComponent(taskId) + '/diff');
    if (d?.error) { status.textContent = d.error; return; }
    if (!d?.exists) {
      diffView.innerHTML = '<div style="font-size:12px;color:var(--text-muted);">No active worktree for this task yet.</div>';
      if (mergeBtn) mergeBtn.hidden = true;
      if (discardBtn) discardBtn.hidden = true;
      status.textContent = '';
      return;
    }
    if (mergeBtn) mergeBtn.hidden = false;
    if (discardBtn) discardBtn.hidden = false;
    diffView.innerHTML = `
      <div style="font-size:11px;color:var(--text-muted);margin-bottom:6px;">
        Branch <code>${escapeHtml(d.branch || '')}</code> · ${Number(d.aheadCommits || 0)} commit(s) ahead · ${(d.dirtyFiles || []).length} dirty file(s)${d.redacted ? ' · secrets redacted' : ''}
      </div>
      <pre class="skill-diff-pre">${escapeHtml(d.diff || '(No diff yet)')}</pre>
    `;
    status.textContent = '';
  };
  diffBtn?.addEventListener('click', loadDiff);
  mergeBtn?.addEventListener('click', async () => {
    if (!window.confirm('Merge this task worktree into the current branch and remove the worktree?')) return;
    status.textContent = 'Merging worktree…';
    const r = await postJson('/api/tasks/' + encodeURIComponent(taskId) + '/worktree', { action: 'merge', squash: true });
    status.textContent = r?.ok ? `Merged (${r.mergedCommit?.slice(0, 7) || 'ok'}) and cleaned up.` : (r?.error || 'Merge failed.');
    await loadDiff();
  });
  discardBtn?.addEventListener('click', async () => {
    if (!window.confirm('Discard this task worktree and its branch?')) return;
    status.textContent = 'Discarding worktree…';
    const r = await postJson('/api/tasks/' + encodeURIComponent(taskId) + '/worktree', { action: 'discard' });
    status.textContent = r?.ok ? 'Worktree discarded.' : (r?.error || 'Discard failed.');
    await loadDiff();
  });
  const poll = async () => {
    if (!isOpen()) return;
    await read();
    if (isOpen()) setTimeout(poll, 2000);
  };
  void poll();
}

async function showCreateModal(reviewSource) {
  // Assignees are the LIVE roster (who can actually receive the task), not the agent-definition
  // catalog — a task assigned to a definition slug goes nowhere. Default to the Boss. Fall back to
  // local agent definitions only in Local Mode where the roster proxy may be empty.
  let agentOptions = '';
  try {
    const rosterData = await fetchJson('/api/lobby/remote/agents');
    const roster = (rosterData?.agents || []).filter(a =>
      a.status !== 'disconnected' && a.participant_type !== 'human' && a.agent_role !== 'panel' &&
      (!reviewSource || (a.agent_id !== reviewSource.assigned_to && a.runtime === 'api')));
    if (roster.length) {
      agentOptions = roster.map(a =>
        `<option value="${escapeHtml(a.agent_id)}" ${a.is_boss ? 'selected' : ''}>${escapeHtml(a.display_name || a.agent_id)}${a.is_boss ? ' ★ Boss' : ''}</option>`
      ).join('');
    }
  } catch { /* fall through to local definitions */ }
  if (!agentOptions && !reviewSource) {
    agentOptions = state.agents.map(a => `<option value="${escapeHtml(a.slug)}">${escapeHtml(a.name)}</option>`).join('');
  }
  showModal(`
    <h2>${reviewSource ? 'Request independent review' : 'Create Task'}</h2>
    <div class="form-group">
      <label for="new-task-title">Title</label>
      <input type="text" id="new-task-title" placeholder="Task title" value="${reviewSource ? escapeHtml('Review ' + reviewSource.title) : ''}" />
    </div>
    <div class="form-group">
      <label for="new-task-desc">Description</label>
      <textarea id="new-task-desc" placeholder="Details..."></textarea>
    </div>
    <div class="form-group">
      <label for="new-task-agent">Assign To</label>
      <select id="new-task-agent"><option value="">Unassigned</option>${agentOptions}</select>
    </div>
    ${window.AGENT_OS_HOSTED && !reviewSource ? '<div class="form-group"><label><input type="checkbox" id="new-task-workspace"> Run in a cloud workspace from Apps</label></div>' : ''}
    <div class="form-group">
      <label for="new-task-priority">Priority</label>
      <select id="new-task-priority">
        <option value="normal">Normal</option>
        <option value="critical">Critical</option>
        <option value="high">High</option>
        <option value="low">Low</option>
      </select>
    </div>
    <div class="form-group">
      <label for="new-task-category">Category</label>
      <select id="new-task-category">
        <option value="implementation">Implementation</option>
        <option value="bug-fix">Bug Fix</option>
        <option value="review">Review</option>
        <option value="documentation">Documentation</option>
        <option value="general">General</option>
      </select>
    </div>
    <div class="form-actions">
      <button class="btn btn-secondary" data-ui-action="close-modal">Cancel</button>
      <button class="btn btn-primary" id="create-task-btn">Create</button>
    </div>
  `, { keyboardDialog: true });

  document.getElementById('create-task-btn')?.addEventListener('click', async () => {
    const title = document.getElementById('new-task-title')?.value?.trim();
    if (!title) return;
    const payload = {
      title,
      description: document.getElementById('new-task-desc')?.value || '',
      assigned_to: document.getElementById('new-task-agent')?.value || '',
      priority: document.getElementById('new-task-priority')?.value || 'normal',
      category: document.getElementById('new-task-category')?.value || 'general',
    };
    if (reviewSource) {
      if (!payload.assigned_to) {
        showAlert('Select a reviewer', 'Choose a running hosted reviewer with a different runtime or model.');
        return;
      }
      payload.review_of = reviewSource.task_id;
      payload.output_mode = 'text';
      payload.category = 'review';
    }
    if (document.getElementById('new-task-workspace')?.checked) {
      if (!payload.assigned_to) {
        showAlert('Assign a Task Agent', 'Select an agent before creating a workspace task.');
        return;
      }
      payload.output_mode = 'workspace';
    }
    // Swarm Mode creates a coordination task on the lobby (delivered to the assignee over WS);
    // Local Mode keeps the panel-server work-item endpoint. Surface failures instead of silently
    // closing — the old behavior swallowed a 404 and looked like a no-op.
    const res = lobbyMode === 'swarm'
      ? await postJson('/api/lobby/remote/tasks', payload)
      : await postJson('/api/tasks', payload);
    if (!res || res.error) {
      showAlert('Failed to Create Task', res?.error || 'The task endpoint did not respond. Check the lobby connection and try again.');
      return;
    }
    closeModal();
    await refresh();
  });
}

let lobbyMode = 'local';

// Map a lobby coordination-task status onto the kanban's four columns. The kanban advance buttons
// speak the local work-item statuses (pending / in_progress / done), so the reverse map below
// translates them back when PATCHing a swarm task.
const SWARM_TO_KANBAN = { assigned: 'pending', accepted: 'pending', completed: 'done', cancelled: 'failed' };
const KANBAN_TO_SWARM = { done: 'completed' };

async function refresh() {
  const modeData = await fetchJson('/api/mode');
  lobbyMode = modeData?.mode || 'local';
  if (lobbyMode === 'swarm') await refreshAgentNameMap();

  let data;
  if (lobbyMode === 'swarm') {
    const token = localStorage.getItem('agent-os-lobby-token');
    const headers = token ? { 'Authorization': `Bearer ${token}` } : {};
    data = await fetchJson('/api/lobby/remote/tasks', { headers });
  } else {
    data = await fetchJson('/api/tasks?limit=200');
  }

  if (data) {
    if (lobbyMode === 'swarm') {
      // Coordination tasks (Boss-/panel-created, delivered to agents) — not the marketplace list.
      tasks = (data.coordination_tasks || []).filter(t => t && t.task_id)
        .map(t => ({ ...t, _raw_status: t.status, status: SWARM_TO_KANBAN[t.status] || t.status }));
    } else {
      tasks = (data.tasks || []).filter(t => t && t.task_id);
    }
    renderKanban();
    // Update stats
    const stats = document.getElementById('tasks-stats');
    if (stats) {
      const done = tasks.filter(t => t.status === 'done').length;
      stats.textContent = `${done}/${tasks.length} done`;
    }
  }
}

function init() {
  refresh();

  // Create button
  document.getElementById('create-task-trigger')?.addEventListener('click', () => showCreateModal());

  // Kanban event delegation. Clicking anywhere on a card (not just the small Detail button)
  // opens the detail modal — reading what happened is the most common action.
  document.getElementById('tasks-kanban')?.addEventListener('click', async (e) => {
    // Links inside a card (e.g. the PR badge) open normally without also opening the detail modal.
    if (e.target.closest('[data-ui-action="stop-propagation"]')) return;
    const btn = e.target.closest('[data-action]');
    if (!btn) {
      const card = e.target.closest('.kanban-card[data-task-id]');
      if (card) showTaskDetail(card.dataset.taskId);
      return;
    }

    if (btn.dataset.action === 'advance') {
      const status = lobbyMode === 'swarm'
        ? (KANBAN_TO_SWARM[btn.dataset.status] || btn.dataset.status)
        : btn.dataset.status;
      const base = lobbyMode === 'swarm' ? '/api/lobby/remote/tasks' : '/api/tasks';
      await patchJson(`${base}/${btn.dataset.taskId}`, { status });
      await refresh();
    }

    if (btn.dataset.action === 'smart-assign') {
      const task = tasks.find((t) => t.task_id === btn.dataset.taskId);
      if (task) {
        const res = await postJson('/api/coordination/dispatch', {
          taskId: task.task_id,
          requiredRole: task.category || 'backend',
          targetPaths: [],
        }).catch(() => null);
        const chosen = res?.decision?.selectedAgentId;
        if (chosen) {
          const base = lobbyMode === 'swarm' ? '/api/lobby/remote/tasks' : '/api/tasks';
          await patchJson(`${base}/${task.task_id}`, { assigned_to: chosen });
          await refresh();
        } else {
          showAlert('SmartDispatcher', 'No matching active specialist found for automatic assignment.');
        }
      }
      return;
    }

    if (btn.dataset.action === 'detail') {
      showTaskDetail(btn.dataset.taskId);
    }
  });

  // HTML5 Drag-and-Drop across Kanban columns (Phase 8.2)
  const kanbanRoot = document.getElementById('tasks-kanban');
  kanbanRoot?.addEventListener('dragstart', (e) => {
    const card = e.target.closest('.kanban-card[data-task-id]');
    if (!card) return;
    kanbanDraggedTaskId = card.dataset.taskId || '';
    e.dataTransfer?.setData('text/plain', kanbanDraggedTaskId);
  });
  kanbanRoot?.addEventListener('dragover', (e) => {
    if (e.target.closest('[data-drop-status]')) {
      e.preventDefault();
    }
  });
  kanbanRoot?.addEventListener('drop', async (e) => {
    const col = e.target.closest('[data-drop-status]');
    if (!col) return;
    e.preventDefault();
    const taskId = e.dataTransfer?.getData('text/plain') || kanbanDraggedTaskId;
    const targetStatus = col.dataset.dropStatus;
    kanbanDraggedTaskId = '';
    if (!taskId || !targetStatus) return;
    const status = lobbyMode === 'swarm'
      ? (KANBAN_TO_SWARM[targetStatus] || targetStatus)
      : targetStatus;
    const base = lobbyMode === 'swarm' ? '/api/lobby/remote/tasks' : '/api/tasks';
    await patchJson(`${base}/${taskId}`, { status });
    await refresh();
  });

  // WS updates — local panel-server names and the lobby's raw swarm names
  onWsMessage('task-created', refresh);
  onWsMessage('task-updated', refresh);
  onWsMessage('tasks', refresh);
  onWsMessage('lobby-task-update', refresh);
  onWsMessage('lobby-task-updated', refresh);
  onWsMessage('lobby-task-assigned', refresh);
}

registerTab('tasks', { init, onActivate: refresh });
