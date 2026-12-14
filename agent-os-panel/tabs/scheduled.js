/**
 * Scheduled Tab — Management of 3 scheduled tasks (graph update, PR review, fix sprint)
 * Now includes: Edit Prompt modal, auto-scheduler status indicator.
 */
import { fetchJson, postJson, putJson, registerTab, formatDate, escapeHtml, showModal, closeModal, onWsMessage } from '../app.js';

let tasks = [];
let customRules = [];
let automationHistory = [];
let backgroundState = { pausedAll: false, pendingApprovals: 0, jobs: [], runs: [] };
let lobbyMode = 'local';
let repoConfigured = true;
let workingRepo = ''; // owner/repo of the lobby's connected GitHub integration (hosted mode)

function utcToLocal(timeUtc) {
  if (!timeUtc) return '';
  const [h, m] = timeUtc.split(':').map(Number);
  const d = new Date();
  d.setUTCHours(h, m, 0, 0);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function nextRunTime(timeUtc) {
  if (!timeUtc) return 'unknown';
  const now = new Date();
  const [h, m] = timeUtc.split(':').map(Number);
  const next = new Date(now);
  next.setUTCHours(h, m, 0, 0);
  if (next <= now) next.setUTCDate(next.getUTCDate() + 1);
  return next.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function timeUntilNext(timeUtc) {
  if (!timeUtc) return '';
  const now = new Date();
  const [h, m] = timeUtc.split(':').map(Number);
  const next = new Date(now);
  next.setUTCHours(h, m, 0, 0);
  if (next <= now) next.setUTCDate(next.getUTCDate() + 1);
  const diffMs = next - now;
  const hours = Math.floor(diffMs / 3600000);
  const mins = Math.floor((diffMs % 3600000) / 60000);
  return `${hours}h ${mins}m`;
}

function renderTasks() {
  const el = document.getElementById('scheduled-content');
  if (!el) return;

  let bannerHtml = '';
  if (lobbyMode === 'swarm' && !repoConfigured) {
    const repoLabel = workingRepo ? `<strong>${escapeHtml(workingRepo)}</strong>` : 'your connected GitHub repository';
    const noRepoNote = workingRepo ? '' : ' <em>(No repository connected yet — connect the GitHub App in the Lobby tab first.)</em>';
    bannerHtml = `
      <div style="background:rgba(255,165,0,0.1); border:1px solid var(--color-yellow); border-radius:8px; padding:16px; margin:12px; display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px;">
        <div>
          <strong style="color:var(--color-yellow); font-size:14px; display:block; margin-bottom:4px;">Daily Scheduled Tasks Not Set Up</strong>
          <span style="font-size:12px; color:var(--color-text-soft);">Initialize config.json and specialist prompts in ${repoLabel} so the swarm can run them daily.${noRepoNote}</span>
        </div>
        <button class="btn btn-primary btn-sm" id="btn-setup-scheduled" style="white-space:nowrap;" ${workingRepo ? '' : 'disabled title="Connect a GitHub repository in the Lobby tab first"'}>Add to Repository (Sponsored)</button>
      </div>
    `;
  }

  const backgroundAgentsHtml = lobbyMode === 'local' ? `
    <div style="padding:12px 12px 0;">
      <div class="card" id="background-agents-card" style="padding:14px;border-left:3px solid ${backgroundState.pausedAll ? 'var(--color-red)' : 'var(--color-green)'};">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px;">
          <div>
            <strong style="font-size:14px;">Always-On Background Agents (${(backgroundState.jobs || []).length})</strong>
            <span class="badge ${backgroundState.pausedAll ? 'badge-danger' : 'badge-success'}" style="margin-left:6px;font-size:10px;">${backgroundState.pausedAll ? 'PAUSED ALL (KILL SWITCH)' : 'ACTIVE'}</span>
            ${backgroundState.pendingApprovals > 0 ? `<span class="badge badge-warning" style="margin-left:4px;font-size:10px;">Pending Approvals: ${backgroundState.pendingApprovals}</span>` : ''}
          </div>
          <div style="display:flex;gap:6px;">
            <button type="button" class="btn ${backgroundState.pausedAll ? 'btn-primary' : 'btn-danger'} btn-sm" id="btn-bg-kill-switch">
              ${backgroundState.pausedAll ? 'Resume All Background Agents' : 'Pause All Background Agents'}
            </button>
          </div>
        </div>
        ${(backgroundState.jobs || []).length ? (backgroundState.jobs || []).map((j) => {
          const pct = j.spendCapUsd > 0 ? Math.min(100, Math.round((j.spentUsd / j.spendCapUsd) * 100)) : 0;
          return `
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:6px 0;border-top:1px solid var(--border);font-size:12px;">
              <div>
                <strong>${escapeHtml(j.name)}</strong>
                <span class="badge ${j.enabled ? 'badge-success' : 'badge-muted'}" style="margin-left:4px;font-size:10px;">${j.enabled ? 'Enabled' : 'Paused'}</span>
                <span class="badge badge-info" style="margin-left:4px;font-size:10px;">${escapeHtml(j.trigger?.kind || 'cron')}</span>
                <span style="margin-left:6px;color:var(--text-muted);font-size:11px;">Spend: $${Number(j.spentUsd || 0).toFixed(2)} / $${Number(j.spendCapUsd || 0).toFixed(2)} (${pct}%)</span>
              </div>
              <button type="button" class="btn btn-secondary btn-sm bg-job-toggle" data-job-id="${escapeHtml(j.jobId)}">${j.enabled ? 'Pause' : 'Resume'}</button>
            </div>
          `;
        }).join('') : '<div style="font-size:11px;color:var(--text-muted);">No persistent background agents configured yet. Jobs persist checkpoints in SQLite WAL and enforce spend caps + verifier gates.</div>'}
        ${(backgroundState.runs || []).length ? `
          <div style="margin-top:8px;padding-top:8px;border-top:1px solid var(--border);font-size:11px;color:var(--text-muted);">
            Recent checkpoints: ${(backgroundState.runs || []).slice(0, 4).map((r) => `<code>${escapeHtml(r.jobName)} · step ${r.checkpointStep} · ${escapeHtml(r.status)}${r.verdict ? (r.verdict.passed ? ' ✓' : ' ✗') : ''}</code>`).join(' · ')}
          </div>
        ` : ''}
      </div>
    </div>
  ` : '';

  const customAutomationsHtml = lobbyMode === 'local' ? `
    <div style="padding:12px 12px 0;">
      <div class="card" style="padding:14px;border-left:3px solid var(--color-cyan);">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
          <strong style="font-size:14px;">Custom Cron &amp; Event Automations (${customRules.length})</strong>
          <button class="btn btn-secondary btn-sm" id="auto-test-event-btn">Test-Fire budget_alert</button>
        </div>
        <form id="auto-rule-create-form" style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-bottom:10px;">
          <input name="name" placeholder="Rule name (e.g. Nightly Security Scan)" required style="flex:1 1 160px;padding:6px 8px;font-size:12px;background:var(--bg-base);border:1px solid var(--border);color:var(--text-primary);border-radius:4px;" />
          <select name="triggerKind" style="padding:6px 8px;font-size:12px;background:var(--bg-base);border:1px solid var(--border);color:var(--text-primary);border-radius:4px;">
            <option value="cron">Cron (UTC)</option>
            <option value="event">Event</option>
          </select>
          <input name="triggerValue" value="0 3 * * *" placeholder="0 3 * * * or loop_paused" required style="flex:1 1 140px;padding:6px 8px;font-size:12px;background:var(--bg-base);border:1px solid var(--border);color:var(--text-primary);border-radius:4px;" />
          <input name="targetAgent" value="security" placeholder="Agent slug" style="width:110px;padding:6px 8px;font-size:12px;background:var(--bg-base);border:1px solid var(--border);color:var(--text-primary);border-radius:4px;" />
          <input name="promptTemplate" placeholder="Prompt template (supports {{key}})" required style="flex:2 1 200px;padding:6px 8px;font-size:12px;background:var(--bg-base);border:1px solid var(--border);color:var(--text-primary);border-radius:4px;" />
          <button type="submit" class="btn btn-primary btn-sm">+ Add Rule</button>
        </form>
        ${customRules.length ? customRules.map((r) => `
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:6px 0;border-top:1px solid var(--border);font-size:12px;">
            <div>
              <strong>${escapeHtml(r.name)}</strong>
              <span class="badge ${r.enabled ? 'badge-success' : 'badge-muted'}" style="margin-left:4px;font-size:10px;">${r.enabled ? 'Enabled' : 'Paused'}</span>
              <span class="badge badge-info" style="margin-left:4px;font-size:10px;">${escapeHtml(r.trigger?.kind === 'cron' ? `cron: ${r.trigger.expression}` : `event: ${r.trigger?.eventType}`)}</span>
              <span style="color:var(--text-muted);font-size:11px;margin-left:4px;">→ ${escapeHtml(r.targetAgent)}</span>
            </div>
            <div style="display:flex;gap:4px;">
              <button class="btn btn-secondary btn-sm auto-rule-toggle" data-id="${escapeHtml(r.id)}" data-enabled="${!r.enabled}">${r.enabled ? 'Pause' : 'Enable'}</button>
              <button class="btn btn-danger btn-sm auto-rule-delete" data-id="${escapeHtml(r.id)}">Delete</button>
            </div>
          </div>
        `).join('') : '<div style="font-size:11px;color:var(--text-muted);">No custom cron or event automation rules yet. Create one above.</div>'}
        ${automationHistory.length ? `
          <div style="margin-top:8px;padding-top:8px;border-top:1px solid var(--border);font-size:11px;color:var(--text-muted);">
            Recent runs: ${automationHistory.slice(0, 4).map((h) => `<code>${escapeHtml(h.ruleName)} (${escapeHtml(h.status)})</code>`).join(' · ')}
          </div>
        ` : ''}
      </div>
    </div>
  ` : '';

  if (!tasks.length) {
    el.innerHTML = bannerHtml + backgroundAgentsHtml + customAutomationsHtml + '<div class="empty-state">No legacy daily scheduled tasks configured</div>';
    wireCustomAutomations(el);
    wireBackgroundControls(el);
    return;
  }

  el.innerHTML = bannerHtml + backgroundAgentsHtml + customAutomationsHtml + `<div style="padding:12px;display:grid;grid-template-columns:repeat(auto-fill,minmax(360px,1fr));gap:12px;">
    ${tasks.map(t => {
      const cfg = t.config || {};
      const st = t.state || {};
      const enabled = cfg.enabled !== false;
      const statusBadge = t.running
        ? '<span class="badge badge-warning">Running</span>'
        : enabled
          ? '<span class="badge badge-success">Enabled</span>'
          : '<span class="badge badge-muted">Disabled</span>';

      return `<div class="card">
        <div class="card-header">
          <span class="card-title">${escapeHtml(t.name)}</span>
          ${statusBadge}
        </div>
        <div class="card-meta">${escapeHtml(cfg.description || '')}</div>
        <div style="margin-top:10px;font-size:12px;color:var(--text-secondary);">
          <div>Schedule: <strong>${utcToLocal(cfg.time_utc) || '??:??'}</strong> daily <span style="color:var(--text-muted)">(${cfg.time_utc || '??:??'} UTC)</span></div>
          <div>Next run: ${nextRunTime(cfg.time_utc)} <span style="color:var(--text-muted)">(in ${timeUntilNext(cfg.time_utc)})</span></div>
          ${st.last_run ? `<div>Last run: ${formatDate(st.last_run)} — <span class="badge ${st.status === 'success' ? 'badge-success' : st.status === 'failed' ? 'badge-danger' : 'badge-warning'}">${st.status || 'unknown'}</span>${st.exit_code != null && st.exit_code !== 0 ? ` <span style="color:var(--text-muted);font-size:11px">(exit ${st.exit_code})</span>` : ''}${st.triggered_by ? ` <span style="color:var(--text-muted);font-size:11px">(${st.triggered_by})</span>` : ''}</div>` : '<div>Last run: never</div>'}
          ${st.error_snippet ? `<div style="margin-top:4px;color:var(--danger);font-size:11px;font-family:var(--mono);white-space:pre-wrap;background:rgba(239,68,68,0.05);padding:6px;border-radius:4px;">${escapeHtml(st.error_snippet.slice(0, 300))}</div>` : ''}
          ${st.resolution_note ? `<div style="margin-top:4px;color:var(--text-muted)">${escapeHtml(st.resolution_note.slice(0, 150))}</div>` : ''}
        </div>
        <div class="card-actions">
          <button class="btn btn-primary btn-sm" data-action="trigger" data-name="${t.name}" ${t.running ? 'disabled' : ''}>
            ${t.running ? 'Running...' : 'Run Now'}
          </button>
          <button class="btn btn-secondary btn-sm" data-action="edit-prompt" data-name="${t.name}">
            Edit Prompt
          </button>
          <button class="btn btn-secondary btn-sm" data-action="toggle" data-name="${t.name}">
            ${enabled ? 'Disable' : 'Enable'}
          </button>
          <button class="btn btn-secondary btn-sm" data-action="edit-schedule" data-name="${t.name}" data-time="${cfg.time_utc || ''}">
            Edit Time
          </button>
          <button class="btn btn-secondary btn-sm" data-action="view-logs" data-name="${t.name}">
            Logs
          </button>
        </div>
      </div>`;
    }).join('')}
  </div>`;
  wireCustomAutomations(el);
}

function wireCustomAutomations(el) {
  el.querySelector('#auto-rule-create-form')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const fd = new FormData(ev.target);
    const kind = String(fd.get('triggerKind') || 'cron');
    const val = String(fd.get('triggerValue') || '').trim();
    const trigger = kind === 'event'
      ? { kind: 'event', eventType: val || 'budget_alert' }
      : { kind: 'cron', expression: val || '0 3 * * *' };
    await postJson('/api/automations/rules', {
      name: String(fd.get('name') || '').trim(),
      trigger,
      targetAgent: String(fd.get('targetAgent') || 'backend').trim(),
      promptTemplate: String(fd.get('promptTemplate') || '').trim(),
    });
    await refresh();
  });
  el.querySelector('#auto-test-event-btn')?.addEventListener('click', async () => {
    await postJson('/api/automations/trigger', { eventType: 'budget_alert', payload: { source: 'panel-test' } });
    await refresh();
  });
  el.querySelectorAll('.auto-rule-toggle').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await postJson('/api/automations/rules', { action: 'toggle', id: btn.dataset.id, enabled: btn.dataset.enabled === 'true' });
      await refresh();
    });
  });
  el.querySelectorAll('.auto-rule-delete').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await postJson('/api/automations/rules', { action: 'delete', id: btn.dataset.id });
      await refresh();
    });
  });
}

// Simple markdown renderer for prompt preview
function renderPromptMarkdown(md) {
  let html = escapeHtml(md);
  html = html.replace(/^### (.+)$/gm, '<h3 style="margin:12px 0 6px;font-size:14px;">$1</h3>');
  html = html.replace(/^## (.+)$/gm, '<h2 style="margin:16px 0 8px;font-size:16px;border-bottom:1px solid var(--border);padding-bottom:4px;">$1</h2>');
  html = html.replace(/^# (.+)$/gm, '<h1 style="margin:16px 0 8px;font-size:18px;">$1</h1>');
  html = html.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/\*(.+?)\*/g, '<em>$1</em>');
  html = html.replace(/`([^`]+)`/g, '<code style="background:var(--bg-surface);padding:1px 4px;border-radius:3px;font-size:11px;">$1</code>');
  html = html.replace(/^&gt; (.+)$/gm, '<blockquote style="border-left:3px solid var(--accent);padding-left:10px;color:var(--text-secondary);margin:6px 0;">$1</blockquote>');
  html = html.replace(/^\d+\.\s+(.+)$/gm, '<div style="margin-left:16px;">• $1</div>');
  html = html.replace(/^[-*]\s+(.+)$/gm, '<div style="margin-left:16px;">• $1</div>');
  html = html.replace(/^---$/gm, '<hr style="border:none;border-top:1px solid var(--border);margin:8px 0;">');
  html = html.replace(/\n\n/g, '</p><p style="margin:6px 0;">');
  html = '<p style="margin:6px 0;">' + html + '</p>';
  return html;
}

let promptPreviewMode = false;
let promptContent = '';

async function openPromptEditor(name) {
  const data = await fetchJson(`/api/scheduled/${name}/prompt`);
  if (!data || data.error) {
    showModal(`<h2>Error</h2><p>${escapeHtml(data?.error || 'Failed to load prompt')}</p>
      <div class="form-actions"><button class="btn btn-secondary" onclick="document.getElementById('modal-overlay').style.display='none'">Close</button></div>`);
    return;
  }
  promptPreviewMode = false;
  promptContent = data.content || '';

  function renderPromptModal() {
    showModal(`
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;">
        <div>
          <h2 style="margin:0;font-size:16px;">Edit Prompt: ${escapeHtml(name)}</h2>
          <div style="font-size:11px;color:var(--text-muted);margin-top:4px;">${escapeHtml(data.path || '')}</div>
        </div>
        <button class="btn btn-secondary btn-sm" id="prompt-toggle">${promptPreviewMode ? '✏️ Edit' : '👁 Preview'}</button>
      </div>
      <div class="form-group">
        ${promptPreviewMode
          ? `<div id="prompt-preview" style="min-height:400px;max-height:60vh;overflow-y:auto;padding:12px;background:var(--bg-base);border:1px solid var(--border);border-radius:4px;font-size:13px;line-height:1.6;">${renderPromptMarkdown(promptContent)}</div>`
          : `<textarea id="prompt-editor" style="width:100%;min-height:400px;max-height:60vh;font-family:var(--mono);font-size:12px;background:var(--bg-base);color:var(--text-primary);border:1px solid var(--border);border-radius:4px;padding:10px;resize:vertical;line-height:1.5;">${escapeHtml(promptContent)}</textarea>`
        }
      </div>
      <div class="form-actions">
        <button class="btn btn-secondary" onclick="document.getElementById('modal-overlay').style.display='none'">Cancel</button>
        ${!promptPreviewMode ? `<button class="btn btn-primary" id="prompt-save">Save</button>` : ''}
      </div>
    `, { wide: true });

    document.getElementById('prompt-toggle')?.addEventListener('click', () => {
      const textarea = document.getElementById('prompt-editor');
      if (textarea) promptContent = textarea.value;
      promptPreviewMode = !promptPreviewMode;
      renderPromptModal();
    });

    document.getElementById('prompt-save')?.addEventListener('click', async () => {
      const content = document.getElementById('prompt-editor')?.value;
      if (content == null) return;
      promptContent = content;
      const result = await putJson(`/api/scheduled/${name}/prompt`, { content });
      if (result?.ok) {
        closeModal();
      } else {
        alert('Save failed: ' + (result?.error || 'unknown'));
      }
    });
  }

  renderPromptModal();
}

async function refresh() {
  const modeData = await fetchJson('/api/mode');
  lobbyMode = modeData?.mode || 'local';

  if (lobbyMode === 'swarm') {
    try {
      const g = await fetchJson('/api/lobby/remote/integrations/github');
      workingRepo = (g?.connected && g.repo) ? g.repo : '';
    } catch { workingRepo = ''; }
    const data = await fetchJson('/api/lobby/remote/scheduled');
    if (data && !data.error) {
      repoConfigured = data.repoConfigured !== false;
      tasks = data.tasks || [];
      if (!repoConfigured && tasks.length === 0) {
        tasks = [
          {
            name: "graph-update",
            config: { enabled: false, description: "Update dependency graph via graph-update.sh to keep codebase intelligence current", time_utc: "03:00" }
          },
          {
            name: "pr-quality-review",
            config: { enabled: false, description: "Review merged PRs using Agent OS specialist agents, generate fix-sprint specs for issues found.", time_utc: "04:00" }
          },
          {
            name: "fix-sprint-executor",
            config: { enabled: false, description: "Execute pending fix-sprints, commit to branch, open PR for human review", time_utc: "05:00" }
          }
        ];
      }
    } else {
      repoConfigured = false;
      tasks = [
        {
          name: "graph-update",
          config: { enabled: false, description: "Update dependency graph via graph-update.sh to keep codebase intelligence current", time_utc: "03:00" }
        },
        {
          name: "pr-quality-review",
          config: { enabled: false, description: "Review merged PRs using Agent OS specialist agents, generate fix-sprint specs for issues found.", time_utc: "04:00" }
        },
        {
          name: "fix-sprint-executor",
          config: { enabled: false, description: "Execute pending fix-sprints, commit to branch, open PR for human review", time_utc: "05:00" }
        }
      ];
    }
  } else {
    repoConfigured = true;
    const [data, rulesData, histData] = await Promise.all([
      fetchJson('/api/scheduled').catch(() => null),
      fetchJson('/api/automations/rules').catch(() => null),
      fetchJson('/api/automations/history').catch(() => null),
    ]);
    if (data) tasks = data.tasks || [];
    customRules = rulesData?.rules || [];
    automationHistory = histData?.history || [];
  }
  renderTasks();
}

function init() {
  refresh();

  // Live updates from scheduler
  onWsMessage('scheduled-trigger', refresh);
  onWsMessage('scheduled-start', refresh);
  onWsMessage('scheduled-done', refresh);

  document.getElementById('scheduled-content')?.addEventListener('click', async (e) => {
    if (e.target && e.target.id === 'btn-setup-scheduled') {
      const btn = e.target;
      btn.disabled = true;
      btn.textContent = 'Setting up...';
      const res = await postJson('/api/lobby/remote/scheduled/setup', {});
      if (res && res.ok) {
        alert('Successfully added daily scheduled tasks config and prompts to your repository!');
      } else {
        alert('Failed to set up scheduled tasks: ' + (res?.error || 'Unknown error'));
      }
      await refresh();
      return;
    }

    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const name = btn.dataset.name;

    if (btn.dataset.action === 'trigger') {
      btn.disabled = true;
      btn.textContent = 'Starting...';
      await postJson(`/api/scheduled/${name}/trigger`, {});
      setTimeout(refresh, 1000);
    }

    if (btn.dataset.action === 'toggle') {
      await postJson(`/api/scheduled/${name}/toggle`, {});
      await refresh();
    }

    if (btn.dataset.action === 'edit-prompt') {
      openPromptEditor(name);
    }

    if (btn.dataset.action === 'edit-schedule') {
      const currentTime = btn.dataset.time || '04:00';
      showModal(`
        <h2>Edit Schedule: ${escapeHtml(name)}</h2>
        <div class="form-group">
          <label>Time (UTC, e.g. 04:00)</label>
          <input type="time" id="modal-time" value="${currentTime}" />
        </div>
        <div class="form-actions">
          <button class="btn btn-secondary" onclick="document.getElementById('modal-overlay').style.display='none'">Cancel</button>
          <button class="btn btn-primary" id="modal-save">Save</button>
        </div>
      `);
      document.getElementById('modal-save')?.addEventListener('click', async () => {
        const time = document.getElementById('modal-time')?.value;
        if (time) {
          await postJson(`/api/scheduled/${name}/schedule`, { time_utc: time });
          closeModal();
          await refresh();
        }
      });
    }

    if (btn.dataset.action === 'view-logs') {
      const data = await fetchJson(`/api/scheduled/${name}/logs`);
      const lines = data?.lines?.join('\n') || '(no logs)';
      const stateJson = data?.state ? JSON.stringify(data.state, null, 2) : '(no state)';
      showModal(`
        <h2>Logs: ${escapeHtml(name)}</h2>
        <div class="form-group">
          <label>Last Run State</label>
          <div class="log-viewer">${escapeHtml(stateJson)}</div>
        </div>
        <div class="form-group">
          <label>Output (last 100 lines)</label>
          <div class="log-viewer">${escapeHtml(lines)}</div>
        </div>
        <div class="form-actions">
          <button class="btn btn-secondary" onclick="document.getElementById('modal-overlay').style.display='none'">Close</button>
        </div>
      `);
    }
  });
}

registerTab('scheduled', { init, onActivate: refresh });

function wireBackgroundControls(container) {
  container.querySelector('#btn-bg-kill-switch')?.addEventListener('click', async () => {
    const endpoint = backgroundState.pausedAll ? '/api/background/resume-all' : '/api/background/pause-all';
    await postJson(endpoint, {});
    await loadBackgroundState();
    renderTasks();
  });
  container.querySelectorAll('.bg-job-toggle').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.jobId;
      if (!id) return;
      await postJson(`/api/background/jobs/${encodeURIComponent(id)}/toggle`, {});
      await loadBackgroundState();
      renderTasks();
    });
  });
}

async function loadBackgroundState() {
  if (typeof window !== 'undefined' && window.AGENT_OS_HOSTED) return;
  try {
    const data = await fetchJson('/api/background/jobs');
    if (data?.ok) {
      backgroundState = data;
      if (window.__TAURI__?.core?.invoke) {
        void window.__TAURI__.core.invoke('set_tray_daemon_status', {
          backgroundPaused: Boolean(data.pausedAll),
          pendingApprovals: Number(data.pendingApprovals || 0),
        }).catch(() => {});
      }
    }
  } catch {
    // non-fatal
  }
}

void loadBackgroundState();
