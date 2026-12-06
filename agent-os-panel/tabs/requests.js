/**
 * Requests Tab — Human approval workflow (promoted from lobby sub-tab).
 * Shows pending requests with Approve/Reject/Defer + decision notes.
 */
import { state, fetchJson, postJson, registerTab, escapeHtml, formatDate, onWsMessage } from '../app.js';

let requests = [];
let unifiedInbox = { items: [], totalPending: 0, countsBySource: {} };
let activeSourceFilter = 'all';
let error = '';
let refreshVersion = 0;

function requestsPath() {
  return state.mode === 'swarm'
    ? '/api/lobby/remote/requests'
    : '/api/v1/agent-lobby/lobbies/local/requests';
}

function renderRequests() {
  const el = document.getElementById('requests-content');
  if (!el) return;

  const pending = requests.filter(r => r.status === 'pending' || !r.status);
  const decided = requests.filter(r => r.status && r.status !== 'pending');
  const unifiedItems = (unifiedInbox.items || []).filter((item) =>
    activeSourceFilter === 'all' ? true : item.source === activeSourceFilter,
  );
  const totalCount = Math.max(pending.length, unifiedInbox.totalPending || 0);

  // Update count badge
  const countEl = document.getElementById('requests-count');
  if (countEl) countEl.textContent = totalCount ? `${totalCount} pending` : '';

  const sources = [
    { id: 'all', label: `All (${unifiedInbox.totalPending || 0})` },
    { id: 'lobby', label: `Lobby (${unifiedInbox.countsBySource?.lobby || 0})` },
    { id: 'loop', label: `Loops (${unifiedInbox.countsBySource?.loop || 0})` },
    { id: 'skill', label: `Skills (${unifiedInbox.countsBySource?.skill || 0})` },
    { id: 'handoff', label: `Handoffs (${unifiedInbox.countsBySource?.handoff || 0})` },
    { id: 'sandbox', label: `Sandbox (${unifiedInbox.countsBySource?.sandbox || 0})` },
    { id: 'finops', label: `FinOps (${unifiedInbox.countsBySource?.finops || 0})` },
  ];

  const unifiedSection = state.mode !== 'swarm' ? `
    <div style="margin-bottom:16px;padding:12px;border:1px solid var(--border);border-radius:8px;background:var(--bg-surface);">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:8px;">
        <strong style="font-size:13px;">Unified Human-in-the-Loop Approvals Inbox</strong>
        <div style="display:flex;flex-wrap:wrap;gap:4px;">
          ${sources.map((s) => `
            <button type="button" class="btn btn-sm ${activeSourceFilter === s.id ? 'btn-primary' : 'btn-secondary'}" data-unified-filter="${s.id}" style="font-size:10px;padding:2px 7px;">${escapeHtml(s.label)}</button>
          `).join('')}
        </div>
      </div>
      ${unifiedItems.length ? unifiedItems.map((item) => `
        <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;padding:8px;border-top:1px solid var(--border);">
          <div>
            <span class="badge badge-info" style="font-size:9px;text-transform:uppercase;margin-right:6px;">${escapeHtml(item.source)}</span>
            <strong style="font-size:12px;">${escapeHtml(item.title)}</strong>
            <span style="font-size:11px;color:var(--text-muted);margin-left:6px;">by ${escapeHtml(item.agent)}</span>
            ${item.summary ? `<div style="font-size:11px;color:var(--text-secondary);margin-top:2px;">${escapeHtml(item.summary)}</div>` : ''}
          </div>
          <div style="display:flex;gap:6px;flex-shrink:0;">
            ${item.source === 'sandbox'
              ? `<button class="btn btn-secondary btn-sm" onclick="document.getElementById('btn-open-sandbox-diff')?.click()">Inspect Diff</button>`
              : item.source === 'finops'
                ? `<button class="btn btn-secondary btn-sm" onclick="document.getElementById('btn-open-ops-cockpit')?.click()">Open FinOps</button>`
                : `
                  <button class="btn btn-success btn-sm" data-unified-decide="approved" data-source="${escapeHtml(item.source)}" data-source-id="${escapeHtml(item.sourceId)}" data-action-label="${escapeHtml(item.actionLabel || '')}">Approve</button>
                  <button class="btn btn-danger btn-sm" data-unified-decide="rejected" data-source="${escapeHtml(item.source)}" data-source-id="${escapeHtml(item.sourceId)}" data-action-label="${escapeHtml(item.actionLabel || '')}">Reject</button>
                `}
          </div>
        </div>
      `).join('') : '<div style="font-size:12px;color:var(--text-muted);padding:6px 0;">All clear — no pending approvals in this filter.</div>'}
    </div>
  ` : '';

  el.innerHTML = `<div style="padding:12px;">
    ${error ? `<p role="alert">${escapeHtml(error)}</p>` : ''}
    ${unifiedSection}
    ${pending.length ? `
      <div style="font-size:12px;font-weight:600;color:var(--text-muted);text-transform:uppercase;margin-bottom:8px;">Pending (${pending.length})</div>
      ${pending.map(r => `
        <div class="card" style="margin-bottom:10px;border-left:3px solid var(--warning);">
          <div style="display:flex;justify-content:space-between;align-items:start;">
            <div>
              <strong style="font-size:14px;">${escapeHtml(r.title || 'Request')}</strong>
              <div style="font-size:11px;color:var(--text-muted);margin-top:2px;">
                from <strong>${escapeHtml(r.agent_display_name || r.agent_id || r.from || '?')}</strong>
                <span class="badge badge-muted" style="margin-left:4px">${escapeHtml(r.category || 'general')}</span>
                <span style="margin-left:8px">${formatDate(r.created_at)}</span>
              </div>
            </div>
            <span class="badge badge-warning">Pending</span>
          </div>
          ${r.description ? `<div style="font-size:12px;color:var(--text-secondary);margin-top:8px;white-space:pre-wrap;">${escapeHtml(r.description.slice(0, 400))}</div>` : ''}
          ${r.context ? `<div style="font-size:11px;color:var(--text-muted);margin-top:4px;font-family:var(--mono);">${escapeHtml((typeof r.context === 'object' ? Object.entries(r.context).map(([k, v]) => `${k}: ${v}`).join(' · ') : String(r.context)).slice(0, 200))}</div>` : ''}
          ${r.decision_notes ? `<div style="font-size:11px;color:var(--color-cyan,#38bdf8);margin-top:6px;">🧭 ${escapeHtml(r.decision_notes)}</div>` : ''}
          <div style="margin-top:10px;">
            <input type="text" id="request-notes-${r.request_id || r.id}" placeholder="Decision notes (optional)" style="width:100%;background:var(--bg-base);border:1px solid var(--border);color:var(--text-primary);padding:8px 10px;border-radius:4px;font-size:12px;margin-bottom:8px;" />
            <div style="display:flex;gap:8px;">
              <button class="btn btn-success btn-sm" data-action="decide" data-id="${r.request_id || r.id}" data-decision="approved">Approve</button>
              <button class="btn btn-danger btn-sm" data-action="decide" data-id="${r.request_id || r.id}" data-decision="rejected">Reject</button>
              <button class="btn btn-secondary btn-sm" data-action="decide" data-id="${r.request_id || r.id}" data-decision="deferred">Defer</button>
            </div>
          </div>
        </div>
      `).join('')}
    ` : '<div class="empty-state" style="padding:40px;">No pending approval requests</div>'}

    ${decided.length ? `
      <div style="font-size:12px;font-weight:600;color:var(--text-muted);text-transform:uppercase;margin:20px 0 8px;">Decided (${decided.length})</div>
      ${decided.map(r => `
        <div class="card" style="margin-bottom:6px;opacity:0.6;">
          <div style="display:flex;justify-content:space-between;">
            <div>
              <strong style="font-size:13px;">${escapeHtml(r.title || 'Request')}</strong>
              <span style="font-size:11px;color:var(--text-muted);margin-left:8px;">from ${escapeHtml(r.agent_display_name || r.from || '?')}</span>
            </div>
            <span class="badge ${r.status === 'approved' ? 'badge-success' : r.status === 'rejected' ? 'badge-danger' : 'badge-muted'}">${r.status}${r.decided_by && r.decided_by !== 'panel' ? ` · ${escapeHtml(r.decided_by)}` : ''}</span>
          </div>
          ${r.decision_notes ? `<div style="font-size:11px;color:var(--text-muted);margin-top:2px;">Notes: ${escapeHtml(r.decision_notes)}</div>` : ''}
        </div>
      `).join('')}
    ` : ''}
  </div>`;
}

async function refresh() {
  const version = ++refreshVersion;
  const [data, unifiedData] = await Promise.all([
    fetchJson(requestsPath()).catch(() => null),
    state.mode === 'swarm' ? Promise.resolve(null) : fetchJson('/api/approvals/unified').catch(() => null),
  ]);
  if (version !== refreshVersion) return;
  requests = Array.isArray(data?.requests) ? data.requests : [];
  if (unifiedData?.ok) {
    unifiedInbox = unifiedData;
  }
  error = Array.isArray(data?.requests) ? '' : data?.error || 'Could not load requests.';
  renderRequests();
}

function init() {
  refresh();

  // Delegated click handler for unified inbox filters & decisions + legacy lobby decisions
  document.getElementById('requests-content')?.addEventListener('click', async (e) => {
    const filterBtn = e.target.closest('[data-unified-filter]');
    if (filterBtn) {
      activeSourceFilter = filterBtn.dataset.unifiedFilter || 'all';
      renderRequests();
      return;
    }

    const unifiedBtn = e.target.closest('[data-unified-decide]');
    if (unifiedBtn) {
      unifiedBtn.disabled = true;
      await postJson('/api/approvals/unified/decide', {
        source: unifiedBtn.dataset.source,
        sourceId: unifiedBtn.dataset.sourceId,
        decision: unifiedBtn.dataset.unifiedDecide,
        actionLabel: unifiedBtn.dataset.actionLabel || undefined,
      });
      await refresh();
      return;
    }

    const btn = e.target.closest('[data-action="decide"]');
    if (!btn) return;
    const id = btn.dataset.id;
    const decision = btn.dataset.decision;
    const notesEl = document.getElementById(`request-notes-${id}`);
    const notes = notesEl?.value || '';

    btn.disabled = true;
    const result = await postJson(`${requestsPath()}/${encodeURIComponent(id)}/decide`, {
      decision,
      decision_notes: notes,
    });
    if (!result?.ok) {
      error = result?.error || 'Could not save the request decision.';
      renderRequests();
      return;
    }
    await refresh();
  });

  // Real-time WS listener for new requests. In Local Mode the panel-server re-broadcasts hand-raises
  // and requests as 'lobby-request'; in Hosted Mode the panel receives the lobby's raw
  // 'lobby-request-created' directly — listen for both so a raised hand appears immediately.
  onWsMessage('lobby-request', () => { refresh(); });
  onWsMessage('lobby-request-created', () => { refresh(); });
  onWsMessage('lobby-request-updated', () => { refresh(); }); // boss recommendation attached
  onWsMessage('lobby-request-decided', () => { refresh(); });

  // Auto-refresh every 10s
  setInterval(refresh, 10000);
}

registerTab('requests', { init, onActivate: refresh });
