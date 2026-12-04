// SPDX-License-Identifier: Apache-2.0
import { closeModal, escapeHtml, fetchJson, isGuest, postJson, promptGuestUpgrade, showModal, state } from '../app.js';

const labels = { create: 'Create Agent', import: 'Import Agent', train: 'Train Agent' };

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
    const localImportField = !hosted && kind === 'import'
      ? '<label class="form-label">Import local Markdown file (.md)<input class="form-input" name="localFile" type="file" accept=".md,.txt"></label>'
      : '';
    const hostedImportField = hosted && kind === 'import'
      ? '<label class="form-label">GitHub Markdown file at a full commit SHA<input class="form-input" name="source" type="url" required maxlength="500"></label><button type="button" class="btn btn-secondary" data-preview>Load file</button>'
      : '';
    showModal(`<h2>${labels[kind]}</h2><form id="roster-draft-form">
      ${hostedImportField}${localImportField}
      ${kind === 'train' ? `<label class="form-label">Agent<select class="form-input" name="slug" required>
        ${(state.agents ?? []).map(agent => `<option value="${escapeHtml(agent.slug)}">${escapeHtml(agent.name)}</option>`).join('')}</select></label>`
      : '<label class="form-label">Agent slug<input class="form-input" name="slug" required pattern="[a-z][a-z0-9\\-]{1,63}"></label>'}
      <label class="form-label">${kind === 'train' ? 'Lesson title' : 'Agent name'}<input class="form-input" name="title" required maxlength="120"></label>
      <label class="form-label">${kind === 'train' ? 'Training guidance' : 'Agent instructions'}<textarea class="form-input" name="content" required maxlength="16000" rows="10"></textarea></label>
      ${kind !== 'train' ? `<label class="form-label">${hosted ? 'Hosted tool access' : 'Tool access scope'}<select name="tools" class="form-input"><option value="read-only">Read only</option><option value="standard">Standard tools</option></select></label>` : ''}
      <p role="status" data-status></p><button class="btn btn-primary" type="submit">Save draft</button>
      <button class="btn btn-secondary" type="button" data-close>Close</button></form>`, { wide: true, keyboardDialog: true });
    const form = document.querySelector('#roster-draft-form');
    form.querySelector('[data-close]').addEventListener('click', closeModal);
    const preview = form.querySelector('[data-preview]');
    const save = form.querySelector('button[type="submit"]');
    const status = form.querySelector('[data-status]');
    let pinnedSource;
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
      await submit(form, save, {
        ...values, source: pinnedSource, action: 'save', kind,
      }, result => showDraft(result.draft));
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
