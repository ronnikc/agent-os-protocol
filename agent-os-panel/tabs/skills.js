// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Skill Studio — unified library, structured editor, multi-source importer,
 * AI/deterministic refiner with diff preview, multi-agent & room assignment,
 * and revision history/rollback for Agent OS skills.
 */

import {
  closeModal,
  escapeHtml,
  fetchJson,
  isGuest,
  postJson,
  promptGuestUpgrade,
  showModal,
  state,
} from '../app.js';

let studioSkills = [];
let studioRooms = [{ room_id: 'general', name: 'general' }];
let studioFilter = 'all'; // 'all' | 'active' | 'draft' | 'bundled' | 'retired'
let studioSearch = '';
let studioAgentFilter = '';
let selectedSlug = '';
let rightMode = 'view'; // 'view' | 'create' | 'import' | 'simulate' | 'packs'
let studioPacks = [];
let refinePreview = null;
let diffPreview = null;
let importPreview = null;
let simResult = null;
let simAgent = '';
let simRoom = 'general';
let simTaskText = '';
let onStudioChanged = null;

function skillsEndpoint(includeBundled = false) {
  if (!window.AGENT_OS_HOSTED) return '/api/skills';
  return includeBundled ? '/api/lobby/remote/skills?include_bundled=1' : '/api/lobby/remote/skills';
}

function roomsEndpoint() {
  return window.AGENT_OS_HOSTED ? '/api/lobby/remote/rooms' : '/api/rooms';
}

function renderDiffLines(diffText) {
  if (!diffText) return '<div style="color:var(--text-muted);font-size:11px;">No changes.</div>';
  return `<pre class="skill-diff-pre">${diffText.split('\n').map(line => {
    const cls = line.startsWith('+ ') ? 'diff-add' : (line.startsWith('- ') ? 'diff-del' : 'diff-ctx');
    return `<span class="${cls}">${escapeHtml(line)}</span>`;
  }).join('\n')}</pre>`;
}

function renderLintPanel(lint) {
  if (!lint) return '';
  const scoreCls = !lint.ok ? 'badge-danger' : (lint.score >= 85 ? 'badge-success' : 'badge-warning');
  const issuesHtml = (lint.issues || []).length
    ? `<ul class="skill-lint-list">${lint.issues.map(i =>
        `<li class="lint-${escapeHtml(i.severity)}"><strong>[${escapeHtml(i.severity)}]</strong> ${escapeHtml(i.message)}</li>`
      ).join('')}</ul>`
    : `<div style="font-size:11px;color:var(--color-green);">✓ No lint issues detected.</div>`;
  return `
    <div class="skill-lint-box">
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:6px;">
        <span class="badge ${scoreCls}">Lint ${lint.score}/100</span>
        <span style="font-size:11px;color:var(--text-muted);">~${lint.estimatedTokens} tokens · ${lint.bytes} B</span>
      </div>
      ${issuesHtml}
    </div>
  `;
}

function filteredSkills() {
  const q = studioSearch.trim().toLowerCase();
  return studioSkills.filter(s => {
    if (studioFilter === 'active' && (s.status !== 'active' || s.origin === 'bundled')) return false;
    if (studioFilter === 'draft' && s.status !== 'draft') return false;
    if (studioFilter === 'bundled' && s.origin !== 'bundled') return false;
    if (studioFilter === 'retired' && s.status !== 'retired') return false;
    if (studioAgentFilter && !(s.agents || []).includes(studioAgentFilter) && !(s.agents || []).includes('*')) return false;
    if (q) {
      const hay = `${s.title} ${s.slug} ${(s.keywords || []).join(' ')} ${s.whenToUse || ''} ${(s.agents || []).join(' ')}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function renderListPane() {
  const items = filteredSkills();
  const counts = {
    all: studioSkills.length,
    active: studioSkills.filter(s => s.status === 'active' && s.origin !== 'bundled').length,
    draft: studioSkills.filter(s => s.status === 'draft').length,
    bundled: studioSkills.filter(s => s.origin === 'bundled').length,
    retired: studioSkills.filter(s => s.status === 'retired').length,
  };
  return `
    <div class="skill-studio-sidebar">
      <div style="display:flex;gap:6px;margin-bottom:8px;flex-wrap:wrap;">
        <button type="button" class="btn btn-primary btn-sm" data-studio-action="new-skill">+ New</button>
        <button type="button" class="btn btn-secondary btn-sm" data-studio-action="open-packs">1-Click Packs</button>
        <button type="button" class="btn btn-secondary btn-sm" data-studio-action="open-import">Import</button>
        <button type="button" class="btn btn-secondary btn-sm" data-studio-action="open-simulate">Test Recall</button>
      </div>
      <input type="search" id="skill-studio-search" class="form-input" placeholder="Search skills, keywords, roles..." value="${escapeHtml(studioSearch)}" style="margin-bottom:8px;" />
      ${studioAgentFilter ? `
        <div style="display:flex;justify-content:space-between;align-items:center;font-size:11px;background:rgba(0,229,212,0.08);border:1px solid rgba(0,229,212,0.25);padding:4px 8px;border-radius:6px;margin-bottom:8px;">
          <span>Agent: <strong>${escapeHtml(studioAgentFilter)}</strong></span>
          <button type="button" class="btn btn-sm btn-secondary" data-studio-action="clear-agent-filter" style="padding:1px 6px;">Clear</button>
        </div>
      ` : ''}
      <div class="skill-filter-tabs" role="tablist" aria-label="Skill status filter">
        ${[
          ['all', `All (${counts.all})`],
          ['active', `Active (${counts.active})`],
          ['draft', `Drafts (${counts.draft})`],
          ['bundled', `Bundled (${counts.bundled})`],
          ['retired', `Retired (${counts.retired})`],
        ].map(([key, label]) => `
          <button type="button" class="btn btn-sm ${studioFilter === key ? 'btn-primary' : 'btn-secondary'}" data-studio-filter="${key}">${label}</button>
        `).join('')}
      </div>
      <div class="skill-studio-list">
        ${items.length ? items.map(s => {
          const isSel = rightMode === 'view' && s.slug === selectedSlug;
          const badge = s.origin === 'bundled'
            ? '<span class="badge badge-muted">bundled</span>'
            : `<span class="badge ${s.status === 'active' ? 'badge-success' : (s.status === 'draft' ? 'badge-warning' : 'badge-muted')}">${escapeHtml(s.status)}</span>`;
          const pendingTag = s.pendingRefinement ? '<span class="badge badge-info" title="Pending refinement proposal">⚡ refine</span>' : '';
          const tok = s.lint?.estimatedTokens ?? 0;
          return `
            <button type="button" class="skill-list-item ${isSel ? 'active' : ''}" data-select-skill="${escapeHtml(s.slug)}">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
                <strong style="font-size:12px;text-align:left;">${escapeHtml(s.title)}</strong>
                <div style="display:flex;gap:4px;flex-shrink:0;">${pendingTag}${badge}</div>
              </div>
              <div style="font-size:10px;color:var(--text-muted);display:flex;justify-content:space-between;margin-top:3px;">
                <span>${escapeHtml(s.slug)} · v${s.version || 1}</span>
                <span>~${tok} tok · ${(s.agents || []).length} role(s)</span>
              </div>
            </button>
          `;
        }).join('') : '<div style="padding:16px;font-size:12px;color:var(--text-muted);text-align:center;">No skills match this filter.</div>'}
      </div>
    </div>
  `;
}

function renderAssignmentPickers(selectedAgents = [], selectedRooms = []) {
  const agentSet = new Set(selectedAgents);
  const roomSet = new Set(selectedRooms);
  const roles = (state.agents || []).map(a => ({ slug: a.slug, name: a.name }));
  return `
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin:8px 0;">
      <div>
        <label class="form-label" style="margin-bottom:4px;">Assigned Agents (comma-separated slugs or * for all)</label>
        <input class="form-input" id="skill-edit-agents" value="${escapeHtml(selectedAgents.join(', '))}" placeholder="backend, code-review" />
        <div class="skill-chip-pickers">
          ${roles.slice(0, 12).map(r => `
            <button type="button" class="room-chip ${agentSet.has(r.slug) ? 'active' : ''}" data-toggle-agent="${escapeHtml(r.slug)}" title="${escapeHtml(r.slug)}">${escapeHtml(r.name || r.slug)}</button>
          `).join('')}
        </div>
      </div>
      <div>
        <label class="form-label" style="margin-bottom:4px;">Assigned Rooms (optional room-scoped skills)</label>
        <input class="form-input" id="skill-edit-rooms" value="${escapeHtml(selectedRooms.join(', '))}" placeholder="general, sec-ops" />
        <div class="skill-chip-pickers">
          ${studioRooms.map(r => `
            <button type="button" class="room-chip ${roomSet.has(r.room_id) ? 'active' : ''}" data-toggle-room="${escapeHtml(r.room_id)}">#${escapeHtml(r.name || r.room_id)}</button>
          `).join('')}
        </div>
      </div>
    </div>
  `;
}

function renderPacksPane() {
  const packs = studioPacks.length ? studioPacks : [
    {
      id: 'research-and-writing',
      name: 'Research & Writing Pack',
      audience: 'non-developer',
      description: 'Deep document research, structured briefs, and plain-language summaries.',
      recommendedAgents: ['boss-agent', 'research', 'planning'],
      skillSlugs: ['documentation-sync', 'architecture-decision-records', 'brainstorming'],
    },
    {
      id: 'local-ai-coding',
      name: 'Local AI Coding Pack',
      audience: 'developer',
      description: 'Clean edits, TDD verification, systematic debugging, and PR readiness.',
      recommendedAgents: ['backend', 'frontend', 'code-review', 'debugging'],
      skillSlugs: ['systematic-debugging', 'test-driven-development', 'verification-before-completion'],
    },
    {
      id: 'qa-and-product',
      name: 'Product & QA Pack',
      audience: 'non-developer',
      description: 'UX polish, accessibility checks, acceptance testing, and structured issue triage.',
      recommendedAgents: ['product-qa', 'frontend', 'testing'],
      skillSlugs: ['webapp-testing', 'accessibility-wcag', 'code-review-excellence'],
    },
    {
      id: 'security-and-governance',
      name: 'Security & Governance Pack',
      audience: 'security',
      description: 'Signed approval receipts, secret hygiene, and tamper-evident audit bundles.',
      recommendedAgents: ['security', 'boss-agent'],
      skillSlugs: ['verifiable-decision-receipts', 'governance-audit-bundles', 'security-hardening'],
    },
  ];
  return `
    <div class="skill-studio-main">
      <h3 style="margin:0 0 6px 0;">1-Click Skill Packs</h3>
      <p style="font-size:12px;color:var(--text-muted);margin:0 0 12px 0;">Quickly equip your agents with ready-made skill bundles — no Markdown or YAML required.</p>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
        ${packs.map(p => `
          <div class="skill-subcard" style="display:flex;flex-direction:column;justify-content:space-between;gap:8px;">
            <div>
              <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
                <strong style="font-size:13px;">${escapeHtml(p.name)}</strong>
                <span class="badge badge-info">${escapeHtml(p.audience)}</span>
              </div>
              <p style="font-size:11px;color:var(--text-muted);margin:6px 0;">${escapeHtml(p.description)}</p>
              <div style="font-size:11px;"><strong>Skills:</strong> ${p.skillSlugs.map(s => `<code>${escapeHtml(s)}</code>`).join(', ')}</div>
              <div style="font-size:11px;margin-top:3px;"><strong>Agents:</strong> ${escapeHtml(p.recommendedAgents.join(', '))}</div>
            </div>
            <button type="button" class="btn btn-primary btn-sm" data-studio-action="install-pack" data-pack-id="${escapeHtml(p.id)}">Equip Pack (${p.skillSlugs.length} Skills)</button>
          </div>
        `).join('')}
      </div>
      <div id="skill-studio-status" role="status" style="font-size:12px;min-height:18px;margin-top:10px;"></div>
    </div>
  `;
}

function renderCreatePane() {
  return `
    <div class="skill-studio-main">
      <h3 style="margin:0 0 10px 0;">Quick Add Skill</h3>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
        <label class="form-label">Skill Name (plain English)<input class="form-input" id="skill-new-title" placeholder="e.g. Weekly Status Summary" maxlength="120" /></label>
        <label class="form-label">Skill ID Slug (auto-filled)<input class="form-input" id="skill-new-slug" placeholder="weekly-status-summary" pattern="[a-z][a-z0-9\\-]{1,63}" /></label>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
        <label class="form-label">When should agents use this?<input class="form-input" id="skill-new-when" placeholder="When drafting weekly updates or executive briefs" /></label>
        <label class="form-label">Keywords (optional, comma-separated)<input class="form-input" id="skill-new-keywords" placeholder="status, weekly, summary" /></label>
      </div>
      ${renderAssignmentPickers(studioAgentFilter ? [studioAgentFilter] : ['*'], [])}
      <div style="display:flex;gap:16px;flex-wrap:wrap;margin:4px 0 8px;">
        <label style="display:inline-flex;align-items:center;gap:6px;font-size:12px;">
          <input type="checkbox" id="skill-new-activate-now" ${!window.AGENT_OS_HOSTED ? 'checked' : ''} /> Activate immediately (ready to use now)
        </label>
        <label style="display:inline-flex;align-items:center;gap:6px;font-size:12px;">
          <input type="checkbox" id="skill-new-pinned" /> Pin skill (always prioritize during recall)
        </label>
      </div>
      <label class="form-label">Step-by-step instructions (plain English or Markdown)
        <textarea class="form-input" id="skill-new-body" rows="8" placeholder="## Workflow&#10;1. Summarize wins, blockers, and next steps.&#10;&#10;## Quality Gate&#10;- Keep it under 1 page and cite sources."></textarea>
      </label>
      <div id="skill-studio-status" role="status" style="font-size:12px;min-height:18px;margin:6px 0;"></div>
      <div style="display:flex;gap:8px;justify-content:flex-end;">
        <button type="button" class="btn btn-secondary" data-studio-action="cancel-mode">Cancel</button>
        <button type="button" class="btn btn-primary" data-studio-action="submit-create">Save &amp; Deploy Skill</button>
      </div>
    </div>
  `;
}

function renderImportPane() {
  const prev = importPreview;
  return `
    <div class="skill-studio-main">
      <h3 style="margin:0 0 10px 0;">Import Skill (Multi-Source)</h3>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:10px;">
        <div class="skill-subcard">
          <div style="font-size:12px;font-weight:600;margin-bottom:6px;">Option A — Local Markdown / Skill Bundle</div>
          <input type="file" id="skill-import-files" multiple accept=".md,.txt" class="form-input" />
          <label style="display:flex;align-items:center;gap:6px;font-size:11px;margin-top:6px;">
            <input type="checkbox" id="skill-import-raw-doc" /> Import as raw reference doc (scaffold workflow + attach in references/)
          </label>
          <button type="button" class="btn btn-secondary btn-sm" data-studio-action="preview-local-import" style="margin-top:8px;">Preview Local Files</button>
        </div>
        <div class="skill-subcard">
          <div style="font-size:12px;font-weight:600;margin-bottom:6px;">Option B — Commit-Pinned GitHub Markdown</div>
          <input type="url" id="skill-import-github-url" class="form-input" placeholder="https://github.com/org/repo/blob/<40-sha>/.../SKILL.md" />
          <button type="button" class="btn btn-secondary btn-sm" data-studio-action="preview-github-import" style="margin-top:8px;">Load &amp; Preview</button>
        </div>
      </div>
      ${prev ? `
        <div class="skill-subcard" style="border-color:rgba(0,229,212,0.35);">
          <div style="font-size:12px;font-weight:600;margin-bottom:6px;">Import Preview (${escapeHtml(prev.source || 'local')})</div>
          ${renderLintPanel(prev.lint)}
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:8px;">
            <label class="form-label">Slug<input class="form-input" id="skill-import-slug" value="${escapeHtml(prev.parsed?.slug || '')}" /></label>
            <label class="form-label">Title<input class="form-input" id="skill-import-title" value="${escapeHtml(prev.parsed?.title || '')}" /></label>
          </div>
          <label class="form-label">When to use<input class="form-input" id="skill-import-when" value="${escapeHtml(prev.parsed?.whenToUse || '')}" /></label>
          <label class="form-label">Keywords<input class="form-input" id="skill-import-keywords" value="${escapeHtml((prev.parsed?.keywords || []).join(', '))}" /></label>
          ${prev.references?.length ? `<div style="font-size:11px;color:var(--text-muted);margin-bottom:6px;">Attached references: ${prev.references.map(r => `<code>${escapeHtml(r.name)}</code>`).join(', ')}</div>` : ''}
          <label class="form-label">Imported Body (editable before saving)
            <textarea class="form-input" id="skill-import-body" rows="7">${escapeHtml(prev.parsed?.body || '')}</textarea>
          </label>
          <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:8px;">
            <button type="button" class="btn btn-primary" data-studio-action="save-import">Save Imported Draft</button>
          </div>
        </div>
      ` : '<div style="font-size:12px;color:var(--text-muted);padding:12px;">Load local `.md` files (supports YAML frontmatter or Agent OS headers) or a commit-pinned GitHub URL to preview lint results before saving.</div>'}
      <div id="skill-studio-status" role="status" style="font-size:12px;min-height:18px;margin-top:6px;"></div>
    </div>
  `;
}

function renderDetailPane(skill) {
  if (!skill) {
    return `<div class="skill-studio-main" style="display:flex;align-items:center;justify-content:center;color:var(--text-muted);font-size:13px;">Select a skill on the left, or click <strong>+ New Skill</strong> / <strong>Import</strong>.</div>`;
  }

  if (skill.readOnly) {
    return `
      <div class="skill-studio-main">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px;">
          <div>
            <h3 style="margin:0;">${escapeHtml(skill.title)}</h3>
            <div style="font-size:11px;color:var(--text-muted);">${escapeHtml(skill.slug)} · ${escapeHtml(skill.origin)} (read-only)</div>
          </div>
          ${skill.origin === 'bundled' && !window.AGENT_OS_HOSTED
            ? `<button type="button" class="btn btn-primary btn-sm" data-studio-action="fork-bundled" data-slug="${escapeHtml(skill.slug)}">Fork to Custom Skill</button>`
            : ''}
        </div>
        ${renderLintPanel(skill.lint)}
        <div style="font-size:12px;margin:8px 0;"><strong>When to use:</strong> ${escapeHtml(skill.whenToUse || '—')}</div>
        <div style="font-size:12px;margin-bottom:8px;"><strong>Keywords:</strong> ${(skill.keywords || []).map(k => `<span class="badge badge-muted" style="margin-right:4px;">${escapeHtml(k)}</span>`).join('') || '—'}</div>
        <div style="font-size:12px;margin-bottom:8px;"><strong>Agents:</strong> ${(skill.agents || []).join(', ') || '—'}</div>
        <label class="form-label">SKILL.md Preview
          <textarea class="form-input" readonly rows="12">${escapeHtml(skill.body)}</textarea>
        </label>
        <div id="skill-studio-status" role="status" style="font-size:12px;min-height:18px;margin-top:6px;"></div>
      </div>
    `;
  }

  const revs = skill.revisions || [];
  return `
    <div class="skill-studio-main">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px;">
        <div>
          <h3 style="margin:0;">${escapeHtml(skill.title)} <span class="badge ${skill.status === 'active' ? 'badge-success' : 'badge-warning'}">${escapeHtml(skill.status)}</span></h3>
          <div style="font-size:11px;color:var(--text-muted);">${escapeHtml(skill.slug)} · v${skill.version} · origin: ${escapeHtml(skill.origin)}${skill.source ? ` · ${escapeHtml(skill.source)}` : ''}</div>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          ${skill.status !== 'active'
            ? `<button type="button" class="btn btn-primary btn-sm" data-studio-action="activate-skill">Activate</button>`
            : `<button type="button" class="btn btn-secondary btn-sm" data-studio-action="retire-skill">Retire</button>`}
          <button type="button" class="btn btn-primary btn-sm" data-studio-action="save-edit">Save Revision</button>
        </div>
      </div>

      ${skill.pendingRefinement ? `
        <div class="skill-subcard" style="border-color:rgba(49,140,255,0.45);margin-bottom:10px;">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px;">
            <strong style="font-size:12px;color:var(--color-cyan);">⚡ Pending Refinement Proposal</strong>
            <div style="display:flex;gap:6px;">
              <button type="button" class="btn btn-primary btn-sm" data-studio-action="accept-refinement">Accept Proposal</button>
              <button type="button" class="btn btn-secondary btn-sm" data-studio-action="dismiss-refinement">Dismiss</button>
            </div>
          </div>
          <div style="font-size:11px;color:var(--text-muted);margin-bottom:6px;">Reason: ${escapeHtml(skill.pendingRefinement.reason)}</div>
          ${renderDiffLines(skill.pendingRefinement.diff)}
        </div>
      ` : ''}

      ${renderLintPanel(skill.lint)}

      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:8px;">
        <label class="form-label">Title<input class="form-input" id="skill-edit-title" value="${escapeHtml(skill.title)}" /></label>
        <label class="form-label">Keywords<input class="form-input" id="skill-edit-keywords" value="${escapeHtml((skill.keywords || []).join(', '))}" /></label>
      </div>
      <label class="form-label">When to use<input class="form-input" id="skill-edit-when" value="${escapeHtml(skill.whenToUse || '')}" /></label>
      ${renderAssignmentPickers(skill.agents || [], skill.rooms || [])}
      <label style="display:inline-flex;align-items:center;gap:6px;font-size:12px;margin:2px 0 8px;">
        <input type="checkbox" id="skill-edit-pinned" ${skill.pinned ? 'checked' : ''} /> Pin skill (always prioritize during recall)
      </label>

      <label class="form-label">Instructions Body (Markdown)
        <textarea class="form-input" id="skill-edit-body" rows="8">${escapeHtml(skill.body)}</textarea>
      </label>

      ${skill.references?.length ? `
        <div style="font-size:11px;color:var(--text-muted);margin:4px 0 8px;">
          References (${skill.references.length}): ${skill.references.map(r => `<code>${escapeHtml(r.name)}</code>`).join(', ')}
        </div>
      ` : ''}

      <!-- AI / Structural Refine Bar -->
      <div class="skill-subcard" style="margin-top:8px;">
        <div style="font-size:12px;font-weight:600;margin-bottom:6px;">Refine &amp; Distill</div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
          <select id="skill-refine-preset" class="form-input" style="width:auto;min-width:170px;">
            <option value="distill">Distill raw notes</option>
            <option value="tighten">Tighten (~40% fewer tokens)</option>
            <option value="add-quality-gate">Add Quality Gate</option>
            <option value="custom">Custom instruction…</option>
          </select>
          <input type="text" id="skill-refine-instruction" class="form-input" placeholder="Optional refinement instruction..." style="flex:1;min-width:160px;" />
          <label style="font-size:11px;display:inline-flex;align-items:center;gap:4px;">
            <input type="checkbox" id="skill-refine-use-model" /> Use AI model
          </label>
          <button type="button" class="btn btn-secondary btn-sm" data-studio-action="run-refine">Preview Refine</button>
        </div>
        ${refinePreview ? `
          <div style="margin-top:8px;padding-top:8px;border-top:1px solid var(--border);">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px;flex-wrap:wrap;">
              <span style="font-size:11px;color:var(--color-cyan);">
                Refined preview (${refinePreview.usedModel ? 'AI model' : 'structural'} · ${refinePreview.beforeTokens} → ${refinePreview.afterTokens} tok, ${refinePreview.tokenDelta >= 0 ? '+' : ''}${refinePreview.tokenDelta})
              </span>
              <div style="display:flex;gap:6px;">
                <button type="button" class="btn btn-primary btn-sm" data-studio-action="apply-refine">Apply to Editor</button>
                <button type="button" class="btn btn-secondary btn-sm" data-studio-action="discard-refine">Discard</button>
              </div>
            </div>
            ${renderDiffLines(refinePreview.diff)}
          </div>
        ` : ''}
      </div>

      <!-- Revision History & Rollback -->
      <div class="skill-subcard" style="margin-top:8px;">
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
          <span style="font-size:12px;font-weight:600;">Revisions (${revs.length}):</span>
          <select id="skill-revision-select" class="form-input" style="width:auto;min-width:200px;">
            ${revs.slice().reverse().map(r => `<option value="${r.version}">v${r.version} — ${escapeHtml(r.note || r.at.slice(0, 16))}</option>`).join('')}
          </select>
          <button type="button" class="btn btn-secondary btn-sm" data-studio-action="diff-revision">Diff vs Latest</button>
          <button type="button" class="btn btn-secondary btn-sm" data-studio-action="rollback-revision">Rollback as Draft</button>
        </div>
        ${diffPreview ? `
          <div style="margin-top:8px;">
            <div style="font-size:11px;color:var(--text-muted);margin-bottom:4px;">Diff v${diffPreview.fromVersion} → v${diffPreview.toVersion ?? 'proposed'} (+${diffPreview.added} / -${diffPreview.removed})</div>
            ${renderDiffLines(diffPreview.diff)}
          </div>
        ` : ''}
      </div>

      <div id="skill-studio-status" role="status" style="font-size:12px;min-height:18px;margin-top:6px;"></div>
    </div>
  `;
}

function renderSimulatePane() {
  const roles = (state.agents || []).map(a => a.slug);
  const currentRole = simAgent || studioAgentFilter || roles[0] || 'backend';
  return `
    <div class="skill-studio-main">
      <h3 style="margin:0 0 8px 0;">Test Skill Recall (Dry-Run Simulator)</h3>
      <p style="font-size:12px;color:var(--text-muted);margin:0 0 10px 0;">Test which active skills fire for a given agent, room, and task description — with relevance scores, match reasons, and token budget usage (zero LLM cost).</p>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:8px;">
        <label class="form-label">Agent Role
          <select id="skill-sim-agent" class="form-input">
            ${roles.map(r => `<option value="${escapeHtml(r)}" ${r === currentRole ? 'selected' : ''}>${escapeHtml(r)}</option>`).join('')}
          </select>
        </label>
        <label class="form-label">Room
          <select id="skill-sim-room" class="form-input">
            ${studioRooms.map(r => `<option value="${escapeHtml(r.room_id)}" ${r.room_id === simRoom ? 'selected' : ''}>#${escapeHtml(r.name || r.room_id)}</option>`).join('')}
          </select>
        </label>
      </div>
      <label class="form-label">Sample Task Description
        <textarea id="skill-sim-task" class="form-input" rows="4" placeholder="e.g. Add a Postgres migration and verify Stripe webhook signatures...">${escapeHtml(simTaskText)}</textarea>
      </label>
      <div style="display:flex;gap:8px;align-items:center;margin:8px 0 12px;">
        <button type="button" class="btn btn-primary btn-sm" data-studio-action="run-simulate">Simulate Recall</button>
        <span style="font-size:11px;color:var(--text-muted);" id="skill-studio-status" role="status"></span>
      </div>
      ${simResult ? `
        <div class="skill-subcard">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
            <strong style="font-size:12px;">Matched Skills (${simResult.selected.length})</strong>
            <span style="font-size:11px;color:var(--text-muted);">Budget used: ${simResult.totalChars} chars${simResult.skippedCount ? ` · ${simResult.skippedCount} skipped by cap` : ''}</span>
          </div>
          ${simResult.selected.length ? simResult.selected.map(m => `
            <div style="padding:8px;border:1px solid var(--border);border-radius:6px;margin-bottom:6px;background:var(--bg-base);">
              <div style="display:flex;justify-content:space-between;align-items:center;">
                <strong>${escapeHtml(m.title)} <span style="font-size:11px;color:var(--text-muted);">(${escapeHtml(m.slug)}@v${m.version})</span></strong>
                <span class="badge badge-info">score ${m.score} · ~${m.estimatedTokens} tok</span>
              </div>
              <div style="font-size:11px;color:var(--color-cyan);margin-top:3px;">Reasons: ${escapeHtml((m.reasons || []).join(' · '))}</div>
            </div>
          `).join('') : '<div style="font-size:12px;color:var(--text-muted);">No active custom skills matched this agent/room/task.</div>'}
        </div>
      ` : ''}
    </div>
  `;
}

function renderStudio() {
  const current = studioSkills.find(s => s.slug === selectedSlug) || null;
  const rightHtml = rightMode === 'create'
    ? renderCreatePane()
    : (rightMode === 'packs'
      ? renderPacksPane()
      : (rightMode === 'import'
        ? renderImportPane()
        : (rightMode === 'simulate' ? renderSimulatePane() : renderDetailPane(current))));

  showModal(`
    <div class="skill-studio-header">
      <div>
        <h2 style="margin:0;">Skill Studio</h2>
        <div style="font-size:11px;color:var(--text-muted);">Create, import, refine, lint, assign across agents &amp; rooms, and version skills</div>
      </div>
      <button type="button" class="btn btn-secondary btn-sm" data-studio-action="close">Close</button>
    </div>
    <div class="skill-studio-layout" id="skill-studio-root">
      ${renderListPane()}
      ${rightHtml}
    </div>
  `, { wide: true, keyboardDialog: true });

  wireStudioEvents();
  if (rightMode === 'create') {
    const titleEl = document.getElementById('skill-new-title');
    const slugEl = document.getElementById('skill-new-slug');
    let slugTouched = false;
    slugEl?.addEventListener('input', () => { slugTouched = true; });
    titleEl?.addEventListener('input', () => {
      if (!slugTouched && slugEl) {
        let s = (titleEl.value || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
        if (s && !/^[a-z]/.test(s)) s = `skill-${s}`;
        slugEl.value = s;
      }
    });
  }
}

function setStatus(text, isError = false) {
  const el = document.getElementById('skill-studio-status');
  if (!el) return;
  el.textContent = text;
  el.style.color = isError ? 'var(--color-red)' : 'var(--color-cyan)';
}

function parseCommaList(id) {
  const raw = document.getElementById(id)?.value || '';
  return raw.split(/[,;]/).map(s => s.trim()).filter(Boolean);
}

function toggleInCommaInput(id, value) {
  const input = document.getElementById(id);
  if (!input) return;
  const set = new Set(parseCommaList(id));
  if (set.has(value)) set.delete(value); else set.add(value);
  input.value = [...set].join(', ');
}

async function reloadSkills(selectSlugAfter) {
  let loadError = '';
  try {
    const [skRes, rmRes] = await Promise.all([
      fetchJson(skillsEndpoint(true)).catch((err) => ({ error: err instanceof Error ? err.message : 'Failed to load skills' })),
      fetchJson(roomsEndpoint()).catch(() => null),
    ]);
    if (skRes?.error) loadError = String(skRes.error);
    studioSkills = Array.isArray(skRes?.skills) ? skRes.skills : [];
    if (Array.isArray(rmRes?.rooms) && rmRes.rooms.length) studioRooms = rmRes.rooms;
    if (selectSlugAfter) {
      selectedSlug = selectSlugAfter;
      rightMode = 'view';
    } else if ((!selectedSlug || !studioSkills.some(s => s.slug === selectedSlug)) && studioSkills.length) {
      selectedSlug = studioSkills[0].slug;
    }
  } catch (err) {
    loadError = err instanceof Error ? err.message : 'Failed to load skills';
  }
  renderStudio();
  if (loadError) setStatus(loadError, true);
  if (typeof onStudioChanged === 'function') {
    try { await onStudioChanged(); } catch {}
  }
}

function wireStudioEvents() {
  const root = document.getElementById('skill-studio-root')?.parentElement;
  if (!root) return;

  root.querySelector('#skill-studio-search')?.addEventListener('input', (e) => {
    studioSearch = e.target.value || '';
    const cursor = e.target.selectionStart;
    renderStudio();
    const nextInput = document.getElementById('skill-studio-search');
    if (nextInput) {
      nextInput.focus();
      if (typeof cursor === 'number') nextInput.setSelectionRange(cursor, cursor);
    }
  });

  root.addEventListener('click', async (e) => {
    const filterBtn = e.target.closest('[data-studio-filter]');
    if (filterBtn) {
      studioFilter = filterBtn.dataset.studioFilter;
      renderStudio();
      return;
    }

    const selectBtn = e.target.closest('[data-select-skill]');
    if (selectBtn) {
      selectedSlug = selectBtn.dataset.selectSkill;
      rightMode = 'view';
      refinePreview = null;
      diffPreview = null;
      renderStudio();
      return;
    }

    const agentChip = e.target.closest('[data-toggle-agent]');
    if (agentChip) {
      toggleInCommaInput('skill-edit-agents', agentChip.dataset.toggleAgent);
      agentChip.classList.toggle('active');
      return;
    }

    const roomChip = e.target.closest('[data-toggle-room]');
    if (roomChip) {
      toggleInCommaInput('skill-edit-rooms', roomChip.dataset.toggleRoom);
      roomChip.classList.toggle('active');
      return;
    }

    const actionBtn = e.target.closest('[data-studio-action]');
    if (!actionBtn) return;
    const action = actionBtn.dataset.studioAction;
    if (action === 'close') { closeModal(); return; }
    if (action === 'clear-agent-filter') { studioAgentFilter = ''; renderStudio(); return; }
    if (action === 'new-skill') { rightMode = 'create'; refinePreview = null; diffPreview = null; renderStudio(); return; }
    if (action === 'open-import') { rightMode = 'import'; importPreview = null; renderStudio(); return; }
    if (action === 'open-simulate') { rightMode = 'simulate'; simResult = null; renderStudio(); return; }
    if (action === 'cancel-mode') { rightMode = 'view'; renderStudio(); return; }

    const current = studioSkills.find(s => s.slug === selectedSlug);
    const ep = skillsEndpoint();

    if (action === 'run-simulate') {
      simAgent = document.getElementById('skill-sim-agent')?.value || '';
      simRoom = document.getElementById('skill-sim-room')?.value || 'general';
      simTaskText = document.getElementById('skill-sim-task')?.value || '';
      setStatus('Simulating recall…');
      const res = await postJson(ep, {
        action: 'simulate-recall',
        agentRole: simAgent,
        roomId: simRoom,
        taskText: simTaskText,
      });
      if (res?.error) { setStatus(res.error, true); return; }
      simResult = res;
      renderStudio();
      return;
    }

    if (action === 'submit-create') {
      setStatus('Saving skill…');
      const titleVal = document.getElementById('skill-new-title')?.value?.trim() || '';
      let slugVal = document.getElementById('skill-new-slug')?.value?.trim() || '';
      if (!slugVal && titleVal) {
        slugVal = titleVal.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
        if (slugVal && !/^[a-z]/.test(slugVal)) slugVal = `skill-${slugVal}`;
      }
      const activateNow = Boolean(document.getElementById('skill-new-activate-now')?.checked);
      const res = await postJson(ep, {
        action: 'create',
        slug: slugVal,
        title: titleVal,
        keywords: parseCommaList('skill-new-keywords'),
        whenToUse: document.getElementById('skill-new-when')?.value?.trim(),
        agents: parseCommaList('skill-edit-agents'),
        rooms: parseCommaList('skill-edit-rooms'),
        pinned: Boolean(document.getElementById('skill-new-pinned')?.checked),
        body: document.getElementById('skill-new-body')?.value || '',
      });
      if (res?.error) { setStatus(res.error, true); return; }
      if (activateNow && res.skill?.slug) {
        await postJson(ep, { action: 'activate', id: res.skill.id, slug: res.skill.slug }).catch(() => {});
      }
      await reloadSkills(res.skill?.slug);
      return;
    }

    if (action === 'open-packs') {
      rightMode = 'packs';
      if (!window.AGENT_OS_HOSTED && !studioPacks.length) {
        const res = await fetchJson('/api/setup/skill-packs').catch(() => null);
        if (Array.isArray(res?.packs)) studioPacks = res.packs;
      }
      renderStudio();
      return;
    }

    if (action === 'install-pack') {
      const packId = actionBtn.dataset.packId;
      const pack = studioPacks.find(p => p.id === packId);
      if (!pack) return;
      setStatus(`Equipping ${pack.name}…`);
      let equipped = 0;
      for (const slug of pack.skillSlugs) {
        const existing = studioSkills.find(s => s.slug === slug);
        if (existing && existing.origin === 'bundled' && !window.AGENT_OS_HOSTED) {
          const forked = await postJson(ep, { action: 'fork', bundledSlug: slug }).catch(() => null);
          const target = forked?.skill;
          if (target) {
            const mergedAgents = Array.from(new Set([...(target.agents || []), ...pack.recommendedAgents]));
            await postJson(ep, {
              action: 'edit', id: target.id, slug: target.slug, title: target.title,
              keywords: target.keywords || [], whenToUse: target.whenToUse || '',
              agents: mergedAgents, rooms: target.rooms || [], pinned: true, body: target.body || '',
            }).catch(() => {});
            await postJson(ep, { action: 'activate', id: target.id, slug: target.slug }).catch(() => {});
            equipped++;
          }
        } else if (existing && !existing.readOnly) {
          const mergedAgents = Array.from(new Set([...(existing.agents || []), ...pack.recommendedAgents]));
          await postJson(ep, {
            action: 'edit', id: existing.id, slug: existing.slug, title: existing.title,
            keywords: existing.keywords || [], whenToUse: existing.whenToUse || '',
            agents: mergedAgents, rooms: existing.rooms || [], pinned: true, body: existing.body || '',
          }).catch(() => {});
          if (existing.status !== 'active') {
            await postJson(ep, { action: 'activate', id: existing.id, slug: existing.slug }).catch(() => {});
          }
          equipped++;
        }
      }
      await reloadSkills();
      setStatus(`✓ Equipped ${pack.name} (${equipped} skill(s) activated for ${pack.recommendedAgents.join(', ')}).`);
      return;
    }

    if (action === 'preview-local-import') {
      const input = document.getElementById('skill-import-files');
      const fileList = Array.from(input?.files || []);
      if (!fileList.length) { setStatus('Choose at least one .md or .txt file.', true); return; }
      setStatus('Parsing files…');
      const files = await Promise.all(fileList.map(async f => ({ name: f.name, content: await f.text() })));
      const asRawDoc = Boolean(document.getElementById('skill-import-raw-doc')?.checked);
      const res = await postJson(ep, { action: 'import-preview', files, asRawDoc });
      if (res?.error) { setStatus(res.error, true); return; }
      importPreview = res;
      renderStudio();
      return;
    }

    if (action === 'preview-github-import') {
      const source = document.getElementById('skill-import-github-url')?.value?.trim();
      if (!source) { setStatus('Enter a commit-pinned GitHub URL.', true); return; }
      setStatus('Loading commit-pinned GitHub file…');
      const res = await postJson(ep, { action: 'import-preview', source });
      if (res?.error) { setStatus(res.error, true); return; }
      importPreview = res;
      renderStudio();
      return;
    }

    if (action === 'save-import' && importPreview) {
      setStatus('Saving imported draft…');
      const res = await postJson(ep, {
        action: 'import',
        slug: document.getElementById('skill-import-slug')?.value?.trim(),
        title: document.getElementById('skill-import-title')?.value?.trim(),
        whenToUse: document.getElementById('skill-import-when')?.value?.trim(),
        keywords: parseCommaList('skill-import-keywords'),
        body: document.getElementById('skill-import-body')?.value || '',
        references: importPreview.references || [],
        source: importPreview.source,
      });
      if (res?.error) { setStatus(res.error, true); return; }
      importPreview = null;
      await reloadSkills(res.skill?.slug);
      return;
    }

    if (action === 'fork-bundled') {
      setStatus('Forking bundled skill…');
      const res = await postJson(ep, { action: 'fork', bundledSlug: actionBtn.dataset.slug });
      if (res?.error) { setStatus(res.error, true); return; }
      await reloadSkills(res.skill?.slug);
      return;
    }

    if (!current) return;
    const idPayload = { id: current.id, slug: current.slug };

    if (action === 'save-edit') {
      setStatus('Saving new revision…');
      const res = await postJson(ep, {
        action: 'edit',
        ...idPayload,
        title: document.getElementById('skill-edit-title')?.value?.trim(),
        keywords: parseCommaList('skill-edit-keywords'),
        whenToUse: document.getElementById('skill-edit-when')?.value?.trim(),
        agents: parseCommaList('skill-edit-agents'),
        rooms: parseCommaList('skill-edit-rooms'),
        pinned: Boolean(document.getElementById('skill-edit-pinned')?.checked),
        body: document.getElementById('skill-edit-body')?.value || '',
      });
      if (res?.error) { setStatus(res.error, true); return; }
      refinePreview = null;
      diffPreview = null;
      await reloadSkills(current.slug);
      return;
    }

    if (action === 'activate-skill' || action === 'retire-skill') {
      setStatus(action === 'activate-skill' ? 'Activating skill…' : 'Retiring skill…');
      const res = await postJson(ep, { action: action === 'activate-skill' ? 'activate' : 'retire', ...idPayload });
      if (res?.error) { setStatus(res.error, true); return; }
      await reloadSkills(current.slug);
      return;
    }

    if (action === 'accept-refinement' || action === 'dismiss-refinement') {
      setStatus('Updating proposal…');
      const res = await postJson(ep, { action, ...idPayload });
      if (res?.error) { setStatus(res.error, true); return; }
      await reloadSkills(current.slug);
      return;
    }

    if (action === 'run-refine') {
      setStatus('Running skill refinement preview…');
      const preset = document.getElementById('skill-refine-preset')?.value || 'distill';
      const instruction = document.getElementById('skill-refine-instruction')?.value?.trim() || '';
      const useModel = Boolean(document.getElementById('skill-refine-use-model')?.checked);
      const currentBody = document.getElementById('skill-edit-body')?.value || current.body;
      const res = await postJson(ep, {
        action: 'refine',
        ...idPayload,
        preset,
        instruction,
        useModel,
        content: `Title: ${document.getElementById('skill-edit-title')?.value || current.title}\nKeywords: ${parseCommaList('skill-edit-keywords').join(', ')}\nWhen to use: ${document.getElementById('skill-edit-when')?.value || current.whenToUse}\n\n${currentBody}`,
      });
      if (res?.error) { setStatus(res.error, true); return; }
      refinePreview = res;
      renderStudio();
      return;
    }

    if (action === 'apply-refine' && refinePreview) {
      const bodyEl = document.getElementById('skill-edit-body');
      const titleEl = document.getElementById('skill-edit-title');
      const whenEl = document.getElementById('skill-edit-when');
      const kwEl = document.getElementById('skill-edit-keywords');
      if (bodyEl && refinePreview.parsed?.body) bodyEl.value = refinePreview.parsed.body;
      if (titleEl && refinePreview.parsed?.title) titleEl.value = refinePreview.parsed.title;
      if (whenEl && refinePreview.parsed?.whenToUse) whenEl.value = refinePreview.parsed.whenToUse;
      if (kwEl && refinePreview.parsed?.keywords?.length) kwEl.value = refinePreview.parsed.keywords.join(', ');
      refinePreview = null;
      setStatus('Refined draft applied to editor. Review and click Save Revision to commit.');
      return;
    }

    if (action === 'discard-refine') {
      refinePreview = null;
      renderStudio();
      return;
    }

    if (action === 'diff-revision') {
      const v = Number(document.getElementById('skill-revision-select')?.value || current.version);
      const res = await postJson(ep, { action: 'diff', ...idPayload, fromVersion: v, toVersion: current.version });
      if (res?.error) { setStatus(res.error, true); return; }
      diffPreview = res;
      renderStudio();
      return;
    }

    if (action === 'rollback-revision') {
      const v = Number(document.getElementById('skill-revision-select')?.value || 1);
      setStatus(`Rolling back to v${v}…`);
      const res = await postJson(ep, { action: 'rollback', ...idPayload, version: v, asDraft: true });
      if (res?.error) { setStatus(res.error, true); return; }
      diffPreview = null;
      await reloadSkills(current.slug);
    }
  });
}

export async function openSkillStudio({ filterAgent = '', initialSkillSlug = '' } = {}) {
  studioAgentFilter = filterAgent;
  selectedSlug = initialSkillSlug;
  rightMode = 'view';
  refinePreview = null;
  diffPreview = null;
  importPreview = null;
  showModal(`
    <div class="skill-studio-header">
      <div>
        <h2 style="margin:0;">Skill Studio</h2>
        <div style="font-size:11px;color:var(--text-muted);">Loading bundled &amp; custom skills…</div>
      </div>
      <button type="button" class="btn btn-secondary btn-sm" id="skill-studio-loading-close">Close</button>
    </div>
    <div style="padding:24px;text-align:center;color:var(--text-muted);font-size:13px;">Loading 124 bundled skills and lobby skills…</div>
  `, { wide: true, keyboardDialog: true });
  document.getElementById('skill-studio-loading-close')?.addEventListener('click', closeModal);
  await reloadSkills(initialSkillSlug || undefined);
}

export function initSkillStudio(onChanged) {
  onStudioChanged = onChanged;
  document.getElementById('open-skill-studio')?.addEventListener('click', () => {
    void openSkillStudio();
  });
}
