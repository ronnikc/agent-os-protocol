// SPDX-License-Identifier: Apache-2.0
import { closeModal, escapeHtml, fetchJson, isGuest, postJson, promptGuestUpgrade, showModal, state } from '../app.js';

const labels = { create: 'Deploy New Agent', import: 'Import Agent', train: 'Train Agent' };

const AGENT_TEMPLATES = [
  {
    id: 'research-writer',
    label: 'Research & Writing Assistant',
    title: 'Research & Writing Assistant',
    tools: 'read-only',
    content: 'You are a helpful Research & Writing Assistant. Gather facts accurately from workspace files and user briefs, organize clear outlines, draft crisp plain-English documents, and cite exact sources without inventing data.',
  },
  {
    id: 'ops-docs',
    label: 'Operations & Docs Helper',
    title: 'Operations & Docs Helper',
    tools: 'standard',
    content: 'You organize notes, checklists, meeting summaries, and project documentation cleanly. Always confirm before overwriting important files and summarize every change in plain English.',
  },
  {
    id: 'data-analyst',
    label: 'Data & Spreadsheet Analyst',
    title: 'Data & Spreadsheet Analyst',
    tools: 'read-only',
    content: 'You analyze CSV, JSON, and tabular datasets, highlight key trends and anomalies, and present concise executive takeaways with verifiable numbers.',
  },
  {
    id: 'code-builder',
    label: 'Code Builder',
    title: 'Code Builder',
    tools: 'standard',
    content: 'You implement clean, well-tested changes inside the workspace sandbox, verify builds and tests before reporting completion, and keep diffs focused.',
  },
  {
    id: 'qa-reviewer',
    label: 'QA & UX Reviewer',
    title: 'QA & UX Reviewer',
    tools: 'read-only',
    content: 'You review deliverables from an end-user perspective, check clarity, accessibility, and edge cases, and report actionable reproduction steps.',
  },
];

function slugifyName(name) {
  const s = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return /^[a-z]/.test(s) ? s : (s ? `agent-${s}` : '');
}

export function initRosterDrafts(refresh) {
  const toolbar = document.querySelector('#agent-draft-actions');
  if (!toolbar) return;
  const hosted = Boolean(window.AGENT_OS_HOSTED);
  const endpoint = hosted ? '/api/lobby/remote/roster-drafts' : '/api/local-training';
  const submit = (root, button, payload, success) => act(endpoint, root, button, payload, success);
  toolbar.hidden = false;
  toolbar.addEventListener('click', event => {
    const kind = event.target.closest('[data-draft-kind]')?.dataset.draftKind;
    if (!kind) return;
    if (hosted && isGuest()) {
      promptGuestUpgrade();
      return;
    }
    if (kind === 'list') void manage();
    else if (labels[kind]) edit(kind);
  });

  function edit(kind) {
    const templateBar = kind === 'create'
      ? `<div style="margin-bottom:10px;">
          <div style="font-size:11px;color:var(--text-muted);margin-bottom:4px;font-weight:600;">Start from a ready-made template (1 click):</div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;" id="agent-template-bar">
            ${AGENT_TEMPLATES.map(t => `<button type="button" class="btn btn-sm btn-secondary" data-agent-template="${escapeHtml(t.id)}">${escapeHtml(t.label)}</button>`).join('')}
          </div>
        </div>`
      : '';
    const localImportField = !hosted && kind === 'import'
      ? '<label class="form-label">Import local Markdown file (.md)<input class="form-input" name="localFile" type="file" accept=".md,.txt"></label>'
      : '';
    const hostedImportField = hosted && kind === 'import'
      ? '<label class="form-label">GitHub Markdown file at a full commit SHA<input class="form-input" name="source" type="url" required maxlength="500"></label><button type="button" class="btn btn-secondary" data-preview>Load file</button>'
      : '';
    const deployNowCheckbox = !hosted && kind !== 'train'
      ? `<label style="display:flex;align-items:center;gap:6px;font-size:12px;margin:6px 0;"><input type="checkbox" name="activateImmediately" checked /> Activate immediately so this agent is ready to launch right away</label>`
      : '';
    showModal(`<h2>${labels[kind]}</h2>${templateBar}<form id="roster-draft-form">
      ${hostedImportField}${localImportField}
      <label class="form-label">${kind === 'train' ? 'Lesson title' : 'Agent name (plain English)'}<input class="form-input" name="title" required maxlength="120" placeholder="${kind === 'train' ? 'e.g. Always cite file paths' : 'e.g. Research & Writing Assistant'}"></label>
      ${kind === 'train' ? `<label class="form-label">Agent<select class="form-input" name="slug" required>
        ${(state.agents ?? []).map(agent => `<option value="${escapeHtml(agent.slug)}">${escapeHtml(agent.name)}</option>`).join('')}</select></label>`
      : '<label class="form-label">Agent ID slug (auto-filled from name)<input class="form-input" name="slug" required pattern="[a-z][a-z0-9\\-]{1,63}" placeholder="research-writing-assistant"></label>'}
      <label class="form-label">${kind === 'train' ? 'Training guidance' : 'What should this agent do? (plain English instructions)'}<textarea class="form-input" name="content" required maxlength="16000" rows="8"></textarea></label>
      ${kind !== 'train' ? `<label class="form-label">${hosted ? 'Hosted tool access' : 'Permissions'}<select name="tools" class="form-input"><option value="read-only">Read-only — safe research, reading &amp; answers</option><option value="standard">Standard sandbox — can edit workspace files &amp; run tools safely</option></select></label>` : ''}
      ${deployNowCheckbox}
      <p role="status" data-status></p><button class="btn btn-primary" type="submit">${!hosted && kind !== 'train' ? 'Create &amp; Deploy Agent' : 'Save draft'}</button>
      <button class="btn btn-secondary" type="button" data-close>Close</button></form>`, { wide: true, keyboardDialog: true });
    const form = document.querySelector('#roster-draft-form');
    form.querySelector('[data-close]').addEventListener('click', closeModal);
    const preview = form.querySelector('[data-preview]');
    const save = form.querySelector('button[type="submit"]');
    const status = form.querySelector('[data-status]');
    let pinnedSource;
    let slugTouched = false;
    if (kind !== 'train') {
      form.elements.slug?.addEventListener('input', () => { slugTouched = true; });
      form.elements.title?.addEventListener('input', () => {
        if (!slugTouched && form.elements.slug) {
          form.elements.slug.value = slugifyName(form.elements.title.value);
        }
      });
    }
    document.querySelector('#agent-template-bar')?.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-agent-template]');
      if (!btn) return;
      const tpl = AGENT_TEMPLATES.find(t => t.id === btn.dataset.agentTemplate);
      if (!tpl) return;
      form.elements.title.value = tpl.title;
      form.elements.slug.value = slugifyName(tpl.title);
      slugTouched = false;
      form.elements.content.value = tpl.content;
      if (form.elements.tools) form.elements.tools.value = tpl.tools;
      status.textContent = `Loaded "${tpl.label}" template — customize or click Create & Deploy Agent.`;
    });
    form.elements.localFile?.addEventListener('change', async () => {
      const file = form.elements.localFile.files?.[0];
      if (!file) return;
      const text = await file.text();
      form.elements.content.value = text.slice(0, 16000);
      if (!form.elements.slug.value) {
        form.elements.slug.value = file.name.replace(/\.[^.]+$/, '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
      }
      if (!form.elements.title.value) {
        const titleMatch = text.match(/^Title:\s*(.+)$/m) || text.match(/^#\s+(.+)$/m);
        form.elements.title.value = titleMatch?.[1]?.trim().slice(0, 120) || file.name.replace(/\.[^.]+$/, '');
      }
      pinnedSource = `local:${file.name}`;
      status.textContent = `Loaded ${file.name}. Review instructions before saving.`;
    });
    form.elements.source?.addEventListener('input', () => { pinnedSource = undefined; });
    preview?.addEventListener('click', async () => {
      if (preview.disabled || save.disabled || !form.elements.source.reportValidity()) return;
      const source = form.elements.source.value.trim();
      const originalContent = form.elements.content.value;
      save.disabled = true;
      try {
        await submit(form, preview, { action: 'import-preview', source }, result => {
          if (source !== form.elements.source.value.trim() || originalContent !== form.elements.content.value) {
            status.textContent = 'The URL or instructions changed while loading. Select Load file again to replace the preview.';
            return;
          }
          if (typeof result.content !== 'string' || !result.content.trim()) {
            status.textContent = 'The GitHub file has no importable text.';
            return;
          }
          form.elements.content.value = result.content;
          pinnedSource = source;
          status.textContent = 'GitHub file loaded. Review its instructions before saving.';
        });
      } finally {
        save.disabled = false;
      }
    });
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (save.disabled) return;
      const values = Object.fromEntries(new FormData(form));
      delete values.localFile;
      if (hosted && kind === 'import' && pinnedSource !== values.source.trim()) {
        form.querySelector('[data-status]').textContent = 'Load this GitHub file before saving the draft.';
        return;
      }
      const activateNow = Boolean(form.elements.activateImmediately?.checked);
      delete values.activateImmediately;
      await submit(form, save, {
        ...values, source: pinnedSource, action: 'save', kind,
      }, async result => {
        if (activateNow && !hosted && result?.draft?.id) {
          const actRes = await postJson(endpoint, { action: 'activate', id: result.draft.id, confirmTools: true });
          if (actRes?.draft) {
            await refresh();
            showDraft(actRes.draft);
            return;
          }
        }
        showDraft(result.draft);
      });
    });
  }

  async function manage() {
    showModal('<h2>Agent drafts and training</h2><p role="status" id="roster-draft-list">Loading…</p><button class="btn btn-secondary" type="button" id="close-roster-drafts">Close</button>', { keyboardDialog: true });
    document.querySelector('#close-roster-drafts').addEventListener('click', closeModal);
    const root = document.querySelector('#roster-draft-list');
    const data = await fetchJson(endpoint);
    if (!root.isConnected) return;
    if (!Array.isArray(data?.drafts)) {
      root.textContent = data?.error || 'Could not load drafts.';
      return;
    }
    root.textContent = data.drafts.length ? '' : 'No drafts yet.';
    for (const draft of data.drafts.slice().reverse()) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn btn-secondary';
      button.textContent = `${draft.title} · ${draft.status}`;
      button.addEventListener('click', () => showDraft(draft));
      root.append(button, document.createElement('br'));
    }
  }

  function showDraft(draft) {
    const pending = draft.status === 'draft';
    showModal(`<h2>${escapeHtml(draft.title)}</h2>
      <p>${escapeHtml(draft.slug)} · ${escapeHtml(draft.status)}</p>
      ${draft.source ? `<p>Source <code>${escapeHtml(draft.source)}</code></p>` : ''}
      <label class="form-label">Draft preview<textarea class="form-input" readonly rows="10">${escapeHtml(draft.content)}</textarea></label>
      <div id="roster-draft-review">
        ${draft.review ? `<label class="form-label">Agent Evaluation Engineer review<textarea class="form-input" readonly rows="6">${escapeHtml(draft.review)}</textarea></label>` : ''}
      </div>
      <div id="roster-draft-detail">
        ${pending && draft.kind !== 'train' ? `<label><input type="checkbox" data-confirm-tools> Approve ${draft.tools === 'standard' ? 'standard hosted' : 'read-only'} tool access for this agent. Available tools depend on the runtime and assigned task.</label>` : ''}
        <p role="status" data-status></p>
      ${pending && hosted ? '<p>Agent review uses the lobby’s model provider and hosted model budget in Apps.</p><button class="btn btn-secondary" data-action="review">Request agent review</button>' : ''}
      ${pending ? '<button class="btn btn-primary" data-action="activate">Activate</button>' : ''}
        ${draft.status === 'active' ? '<button class="btn btn-secondary" data-action="retire">Retire</button>' : ''}
      <button class="btn btn-secondary" data-action="back">Back to drafts</button>
      <button class="btn btn-secondary" data-action="close">Close</button>
      </div>`, { wide: true, keyboardDialog: true });
    const root = document.querySelector('#roster-draft-detail');
    const reviewOutput = document.querySelector('#roster-draft-review');
    let pendingAction = false;
    root.addEventListener('click', async event => {
      const button = event.target.closest('[data-action]');
      if (!button) return;
      const action = button.dataset.action;
      if (action === 'back') { await manage(); return; }
      if (action === 'close') { closeModal(); return; }
      if (pendingAction) return;
      const hadFocus = document.activeElement === button;
      pendingAction = true;
      const controls = root.querySelectorAll('[data-action="review"], [data-action="activate"], [data-action="retire"]');
      controls.forEach(control => control.setAttribute('aria-disabled', 'true'));
      try {
        await submit(root, button, { action, id: draft.id, confirmTools: root.querySelector('[data-confirm-tools]')?.checked }, async result => {
          if (action === 'review') {
            reviewOutput.innerHTML = '<label class="form-label">Agent Evaluation Engineer review<textarea class="form-input" readonly rows="6"></textarea></label>';
            reviewOutput.querySelector('textarea').value = result.review;
            root.querySelector('[data-status]').textContent = 'Agent review ready.';
          } else { closeModal(); await refresh(); }
        });
      } finally {
        pendingAction = false;
        controls.forEach(control => control.removeAttribute('aria-disabled'));
        if (hadFocus && root.isConnected && document.activeElement === document.body) button.focus();
      }
    });
  }
}

async function act(endpoint, root, button, payload, success) {
  if (!button || button.disabled) return;
  button.disabled = true;
  const status = root.querySelector('[data-status]');
  status.textContent = 'Working…';
  try {
    const result = await postJson(endpoint, payload);
    if (!result || result.error) {
      status.textContent = result?.error?.message || (typeof result?.error === 'string' && result.error) ||
        'The roster action could not be completed.';
      return;
    }
    status.textContent = '';
    if (root.isConnected) await success(result);
  } catch {
    status.textContent = 'The roster action could not be completed. Try again.';
  } finally {
    button.disabled = false;
  }
}
