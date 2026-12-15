// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * T3-Inspired Panel Thread Workbench, Inline Diff-to-PR & 4 Permission Modes UI Module
 * (`apps/panel/js/thread-workbench.js` — Phase 34 / AO-34A).
 *
 * Zero-dependency browser ESM helpers for rendering:
 *  - Isolated Git worktree thread list & mid-thread provider/model handoff selector
 *  - Parallel Multi-Model Compare launcher (Claude / Codex / Gemini side-by-side worktrees)
 *  - 4 plain-English Permission Mode pills (Supervised, Auto-Edits, Policy-Auto, Full Access)
 *  - Inline `+ / -` Diff Viewer & 1-Click Commit -> Push -> Open PR drawer (DecisionReceipt-gated)
 */

export const PANEL_PERMISSION_MODES = [
  { id: 'supervised', label: 'Supervised', hint: 'Ask before edits & commands' },
  { id: 'auto-accept-edits', label: 'Auto-Edits', hint: 'Auto-apply worktree edits; gate shell & PRs' },
  { id: 'policy-auto', label: 'Policy-Auto', hint: 'Auto-run edits & allowlisted tests; gate PRs & spends' },
  { id: 'full-access', label: 'Full Access', hint: 'Full worktree autonomy (DecisionReceipts stay enforced)' },
];

function esc(raw) {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderPermissionModeBarHtml(activeMode = 'supervised') {
  const buttons = PANEL_PERMISSION_MODES.map((m) => {
    const active = m.id === activeMode ? ' active' : '';
    const pressed = m.id === activeMode ? 'true' : 'false';
    return `<button type="button" class="btn btn-sm${active}" data-permission-mode="${esc(m.id)}" aria-pressed="${pressed}" title="${esc(m.hint)}">${esc(m.label)}</button>`;
  }).join('');
  return `<div class="workbench-perm-bar" role="group" aria-label="Thread Permission Mode">${buttons}</div>`;
}

export function renderDiffToPrDrawerHtml(thread) {
  const files = Array.isArray(thread?.diffFiles) ? thread.diffFiles : [];
  const additions = files.reduce((sum, f) => sum + Number(f.additions || 0), 0);
  const deletions = files.reduce((sum, f) => sum + Number(f.deletions || 0), 0);
  const rows = files.map((f) => `
    <div class="workbench-diff-file">
      <div class="workbench-diff-head">
        <code>${esc(f.path)}</code>
        <span class="workbench-diff-stats"><span class="diff-add">+${Number(f.additions || 0)}</span> <span class="diff-del">-${Number(f.deletions || 0)}</span></span>
      </div>
      <pre class="workbench-diff-patch">${esc(f.patch || '')}</pre>
    </div>`).join('');

  return `
    <section class="workbench-diff-drawer" data-thread-id="${esc(thread?.threadId || '')}">
      <header class="workbench-diff-header">
        <div>
          <strong>Worktree Diff · <code>${esc(thread?.branch || 'main')}</code></strong>
          <span class="workbench-diff-meta">${files.length} file(s) · +${additions} / -${deletions}</span>
        </div>
        <button type="button" class="btn btn-primary btn-sm" data-one-click-pr="${esc(thread?.threadId || '')}"${files.length === 0 ? ' disabled' : ''}>Commit, Push &amp; Open PR (Receipt-Gated)</button>
      </header>
      <div class="workbench-diff-body">${rows || '<p class="muted">No worktree changes recorded yet.</p>'}</div>
    </section>`;
}
