/**
 * Gantt Tab — Phase → Sprint → Task hierarchy visualization
 * With action menu for creating tasks, requesting reviews.
 */
import { fetchJson, postJson, registerTab, escapeHtml, showModal, closeModal } from '../app.js';

let ganttData = { phases: [] };
let expandedPhases = new Set();
let expandedSprints = new Set();
let actionMenuTarget = null;
let ganttFilterText = '';
let ganttStatusFilter = 'all';

function renderGantt() {
  const el = document.getElementById('gantt-content');
  if (!el) return;

  if (!Array.isArray(ganttData?.phases) || !ganttData.phases.length) {
    if (typeof window !== 'undefined' && window.AGENT_OS_HOSTED) {
      el.innerHTML = ganttData.repo
        ? `<div class="empty-state" style="padding:32px;line-height:1.6;">
             No phases planned yet for <strong>${escapeHtml(ganttData.repo)}</strong>.<br>
             Define phases and sprints in <code>agent-os/planning.json</code> in your repository
             (seeded by Initialize) — or create tasks in the Tasks tab: live lobby tasks appear here automatically.
           </div>`
        : `<div class="empty-state" style="padding:32px;line-height:1.6;">
             ⚠ No GitHub repository connected — the project timeline reads <code>agent-os/planning.json</code>
             from your working repo. Connect the GitHub App in the <strong>Lobby</strong> tab first.
           </div>`;
      return;
    }
    el.innerHTML = '<div class="empty-state">No phase data found in docs/product/phases/</div>';
    return;
  }

  // Summary stats + DAG & filter toolbar (Phase 8.2)
  const totalSprints = ganttData.phases.reduce((s, p) => s + (p.sprintCount || 0), 0);
  const completedPhases = ganttData.phases.filter(p => p.status === 'complete').length;
  const completedSprints = ganttData.phases.reduce((s, p) => s + (p.completedSprints || 0), 0);
  const dag = ganttData.dagSummary || {};
  const q = ganttFilterText.trim().toLowerCase();
  const visiblePhases = ganttData.phases.filter((p) => {
    if (ganttStatusFilter !== 'all') {
      if (ganttStatusFilter === 'complete' && p.status !== 'complete') return false;
      if (ganttStatusFilter === 'active' && p.status === 'complete') return false;
    }
    if (!q) return true;
    if ((p.name || '').toLowerCase().includes(q) || (p.id || '').toLowerCase().includes(q)) return true;
    return (p.sprints || []).some((s) => (s.title || s.id || '').toLowerCase().includes(q));
  });

  let html = `
    <div style="padding:8px 12px;font-size:12px;color:var(--text-secondary);border-bottom:1px solid var(--border);display:flex;flex-wrap:wrap;gap:12px;align-items:center;">
      ${ganttData.repo || ganttData.workspaceName ? `<span title="Workspace / Repo source">📁 ${escapeHtml(ganttData.repo || ganttData.workspaceName)}</span>` : ''}
      <span>${ganttData.phases.length} phases</span>
      <span>${totalSprints} sprints</span>
      <span style="color:var(--success)">${completedPhases} complete</span>
      ${dag.totalWaves ? `<span class="badge badge-info" style="font-size:10px;">${dag.totalWaves} DAG wave${dag.totalWaves === 1 ? '' : 's'}</span>` : ''}
      ${dag.blockedCount ? `<span class="badge badge-warning" style="font-size:10px;">${dag.blockedCount} blocked</span>` : ''}
      ${dag.hasCycle ? `<span class="badge badge-danger" style="font-size:10px;">⚠ DAG cycle</span>` : ''}
      <div style="margin-left:auto;display:flex;gap:6px;align-items:center;">
        <input type="search" id="gantt-filter-input" value="${escapeHtml(ganttFilterText)}" placeholder="Filter phases or sprints…" style="padding:4px 8px;font-size:11px;background:var(--bg-base);border:1px solid var(--border);color:var(--text-primary);border-radius:4px;" />
        <select id="gantt-status-filter" style="padding:4px 6px;font-size:11px;background:var(--bg-base);border:1px solid var(--border);color:var(--text-primary);border-radius:4px;">
          <option value="all" ${ganttStatusFilter === 'all' ? 'selected' : ''}>All statuses</option>
          <option value="active" ${ganttStatusFilter === 'active' ? 'selected' : ''}>Active / Planned</option>
          <option value="complete" ${ganttStatusFilter === 'complete' ? 'selected' : ''}>Complete</option>
        </select>
      </div>
    </div>
    <div class="gantt-container">
  `;

  for (const phase of visiblePhases) {
    const phaseExpanded = expandedPhases.has(phase.id);
    const sprints = phase.sprints || [];
    const phaseStatus = phase.status || 'unknown';
    const phaseTotal = phase.sprintCount || sprints.length;
    const phaseDone = phaseStatus === 'complete' ? phaseTotal : (phase.completedSprints ?? sprints.filter(s => s.status === 'complete').length);
    const phasePct = phaseStatus === 'complete' ? 100 : (phaseTotal ? Math.round(phaseDone / phaseTotal * 100) : 0);

    html += `
      <div class="gantt-row" data-phase="${phase.id}">
        <div class="gantt-label phase expandable ${phaseExpanded ? 'expanded' : ''}" data-toggle="phase" data-id="${phase.id}">
          ${escapeHtml(phase.name)} <span style="color:var(--text-muted);font-size:11px">(${phaseDone}/${phaseTotal} sprints)</span>
        </div>
        <div class="gantt-bar-area" style="display:flex;align-items:center;gap:6px;">
          <div class="gantt-bar ${phaseStatus}" style="width:${Math.max(phasePct, 5)}%;position:relative;">
            ${phasePct}%
          </div>
          <button class="btn btn-sm btn-secondary" data-action="menu" data-target="${phase.id}" data-type="phase" style="font-size:10px;padding:1px 6px;">...</button>
        </div>
      </div>
    `;

    if (phaseExpanded) {
      for (const sprint of sprints) {
        const sprintExpanded = expandedSprints.has(sprint.id);
        const sprintPct = sprint.taskCount ? Math.round(sprint.tasksDone / sprint.taskCount * 100) : 0;

        html += `
          <div class="gantt-row" data-sprint="${sprint.id}">
            <div class="gantt-label sprint ${sprint.tasks?.length ? 'expandable' : ''} ${sprintExpanded ? 'expanded' : ''}" data-toggle="sprint" data-id="${sprint.id}">
              ${escapeHtml(sprint.title || sprint.id)}
            </div>
            <div class="gantt-bar-area" style="display:flex;align-items:center;gap:6px;">
              <div class="gantt-bar ${escapeHtml(sprint.status || 'unknown')}" style="width:${Math.max(sprintPct || (sprint.status === 'complete' ? 100 : 10), 5)}%">
                ${sprint.taskCount ? `${escapeHtml(sprint.tasksDone)}/${escapeHtml(sprint.taskCount)}` : escapeHtml(sprint.status || '?')}
              </div>
              <button class="btn btn-sm btn-secondary" data-action="menu" data-target="${escapeHtml(sprint.id)}" data-type="sprint" data-file="${escapeHtml(sprint.file || '')}" style="font-size:10px;padding:1px 6px;">...</button>
            </div>
          </div>
        `;

        if (sprintExpanded && sprint.tasks?.length) {
          for (const task of sprint.tasks) {
            const isBlocked = Array.isArray(task.blockedBy) && task.blockedBy.length > 0;
            html += `
              <div class="gantt-row">
                <div class="gantt-label task" style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                  <span style="color:${task.done ? 'var(--success)' : isBlocked ? 'var(--warning)' : 'var(--text-muted)'}">${task.done ? '\u2713' : isBlocked ? '\u26A0' : '\u25CB'}</span>
                  <span>${escapeHtml(task.title)}</span>
                  ${task.wave ? `<span class="badge badge-info" style="font-size:9px;">Wave ${task.wave}</span>` : ''}
                  ${isBlocked ? `<span class="badge badge-warning" style="font-size:9px;" title="Blocked by ${escapeHtml(task.blockedBy.join(', '))}">blocked</span>` : ''}
                  ${task.assignedTo ? `<span class="badge badge-muted" style="font-size:9px;">${escapeHtml(task.assignedTo)}</span>` : ''}
                </div>
                <div class="gantt-bar-area">
                  <div class="gantt-bar ${task.done ? 'complete' : isBlocked ? 'blocked' : 'planned'}" style="width:${task.done ? 100 : isBlocked ? 30 : 20}%">
                    ${task.done ? 'Done' : isBlocked ? 'Blocked' : 'Todo'}
                  </div>
                </div>
              </div>
            `;
          }
        }
      }
    }
  }

  html += '</div>';
  el.innerHTML = html;

  document.getElementById('gantt-filter-input')?.addEventListener('input', (e) => {
    ganttFilterText = e.target.value;
    renderGantt();
  });
  document.getElementById('gantt-status-filter')?.addEventListener('change', (e) => {
    ganttStatusFilter = e.target.value;
    renderGantt();
  });
}

function showActionMenu(target, type, file, x, y) {
  // Remove existing menu
  document.getElementById('gantt-action-menu')?.remove();

  const menu = document.createElement('div');
  menu.id = 'gantt-action-menu';
  menu.className = 'action-menu';
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;

  const items = [
    { label: 'Create Task', action: 'create-task' },
    { label: 'Launch in Live Loop Mode', action: 'launch-loop' },
    { label: 'Plan Sprint', action: 'plan-sprint' },
    { label: 'Request Code Review', action: 'request-code-review' },
    { label: 'Request UX Review', action: 'request-ux-review' },
  ];

  menu.innerHTML = items.map(i =>
    `<button data-menu-action="${i.action}" data-target="${target}" data-type="${type}" data-file="${file || ''}">${i.label}</button>`
  ).join('');

  document.body.appendChild(menu);

  // Position adjustments to prevent viewport overflow
  const rect = menu.getBoundingClientRect();
  if (x + rect.width > window.innerWidth) {
    menu.style.left = `${Math.max(16, window.innerWidth - rect.width - 16)}px`;
  }
  if (y + rect.height > window.innerHeight) {
    menu.style.top = `${Math.max(16, window.innerHeight - rect.height - 16)}px`;
  }

  // Close on outside click
  setTimeout(() => {
    document.addEventListener('click', function close(e) {
      if (!menu.contains(e.target)) {
        menu.remove();
        document.removeEventListener('click', close);
      }
    });
  }, 0);
}

async function handleMenuAction(action, target, type, file) {
  document.getElementById('gantt-action-menu')?.remove();

  if (action === 'create-task') {
    showModal(`
      <h2>Create Task for ${escapeHtml(target)}</h2>
      <div class="form-group">
        <label>Title</label>
        <input type="text" id="gantt-task-title" placeholder="Task title" />
      </div>
      <div class="form-group">
        <label>Description</label>
        <textarea id="gantt-task-desc" placeholder="Details...">${type}: ${target}</textarea>
      </div>
      <div class="form-group">
        <label>Priority</label>
        <select id="gantt-task-priority">
          <option value="normal">Normal</option>
          <option value="high">High</option>
          <option value="critical">Critical</option>
        </select>
      </div>
      <div class="form-actions">
        <button class="btn btn-secondary" data-ui-action="hide-modal-overlay">Cancel</button>
        <button class="btn btn-primary" id="gantt-create-btn">Create</button>
      </div>
    `);
    document.getElementById('gantt-create-btn')?.addEventListener('click', async () => {
      const title = document.getElementById('gantt-task-title')?.value?.trim();
      if (!title) return;
      await postJson('/api/tasks', {
        title,
        description: document.getElementById('gantt-task-desc')?.value || '',
        priority: document.getElementById('gantt-task-priority')?.value || 'normal',
        category: 'implementation',
      });
      closeModal();
    });
  }

  if (action === 'launch-loop') {
    await postJson('/api/loops/v2/runs', {
      goal: `Execute ${type} ${target}`,
      command: 'npm test',
      maxIterations: 5,
      maxBudgetUsd: 1.0,
    });
    document.querySelector('button[data-tab="loop"]')?.click();
    return;
  }

  if (action === 'plan-sprint') {
    await postJson('/api/tasks', {
      title: `Sprint Planning: ${target}`,
      description: `Sprint planning requested from Gantt chart.\nTarget: ${type} ${target}\n${file ? `File: ${file}` : ''}`,
      assigned_to: 'planning',
      priority: 'high',
      category: 'planning',
    });
    await postJson('/api/messages', {
      from: 'panel', to: 'planning', type: 'request',
      content: `Sprint planning requested for ${type} ${target}`,
    });
  }

  if (action === 'request-code-review') {
    await postJson('/api/tasks', {
      title: `Code Review: ${target}`,
      description: `Code review requested from Gantt chart.\nTarget: ${type} ${target}\n${file ? `File: ${file}` : ''}`,
      assigned_to: 'code-review',
      priority: 'high',
      category: 'review',
    });
    await postJson('/api/messages', {
      from: 'panel', to: 'code-review', type: 'request',
      content: `Code review requested for ${type} ${target}`,
    });
  }

  if (action === 'request-ux-review') {
    await postJson('/api/tasks', {
      title: `UX Review: ${target}`,
      description: `UX review requested from Gantt chart.\nTarget: ${type} ${target}\n${file ? `File: ${file}` : ''}`,
      assigned_to: 'ux',
      priority: 'high',
      category: 'review',
    });
    await postJson('/api/messages', {
      from: 'panel', to: 'ux', type: 'request',
      content: `UX review requested for ${type} ${target}`,
    });
  }
}

async function refresh() {
  const data = await fetchJson('/api/gantt/phases');
  if (data) {
    ganttData = data;
    renderGantt();
  }
}

function init() {
  refresh();

  document.getElementById('gantt-content')?.addEventListener('click', (e) => {
    // Toggle expand/collapse
    const toggle = e.target.closest('[data-toggle]');
    if (toggle) {
      const type = toggle.dataset.toggle;
      const id = toggle.dataset.id;
      const set = type === 'phase' ? expandedPhases : expandedSprints;
      if (set.has(id)) set.delete(id); else set.add(id);
      renderGantt();
      return;
    }

    // Action menu
    const menuBtn = e.target.closest('[data-action="menu"]');
    if (menuBtn) {
      const rect = menuBtn.getBoundingClientRect();
      showActionMenu(menuBtn.dataset.target, menuBtn.dataset.type, menuBtn.dataset.file, rect.right, rect.bottom);
      e.stopPropagation();
      return;
    }

    // Menu action
    const menuAction = e.target.closest('[data-menu-action]');
    if (menuAction) {
      handleMenuAction(menuAction.dataset.menuAction, menuAction.dataset.target, menuAction.dataset.type, menuAction.dataset.file);
      return;
    }
  });

  // Expand all / collapse all buttons
  document.getElementById('gantt-expand-all')?.addEventListener('click', () => {
    ganttData.phases.forEach(p => expandedPhases.add(p.id));
    renderGantt();
  });
  document.getElementById('gantt-collapse-all')?.addEventListener('click', () => {
    expandedPhases.clear();
    expandedSprints.clear();
    renderGantt();
  });
}

registerTab('gantt', { init, onActivate: refresh });
