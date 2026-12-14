// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 5 Sprint 5.3.0 — Non-Developer Onboarding Wizard, Workspace Mode vs. Developer Mode Toggle,
 * Visual Local Sandbox Diff / 1-Click Undo Drawer, Drag-and-Drop Knowledge Import, & MCP Preview.
 */

import {
  closeModal,
  escapeHtml,
  fetchJson,
  showAlert,
  showModal,
} from '../app.js';

const UX_MODE_STORAGE_KEY = 'agent-os-ux-mode';
const ONBOARDING_DONE_KEY = 'agent-os-onboarding-completed';

const GOAL_TEAMS = [
  {
    id: 'privacy-cmp',
    title: 'Privacy & Website Compliance',
    desc: 'Audit trackers, install fail-closed AesirX CMP, ePD 5(3) manifests, W3C GPC/CCPA, and IEEE 7012 agent consent.',
    agents: 'privacy-engineer · frontend · wordpress-specialist · security',
  },
  {
    id: 'commerce-identity',
    title: 'Concordium Identity & x402 Payments',
    desc: 'Set up EUDI PID Derived Passkeys, CIS-8004 Agent IDs, x402 PLT payments, and escrow verification.',
    agents: 'identity · commerce-payments · integration-reliability-engineer · security',
  },
  {
    id: 'hosted-apps-ops',
    title: 'Hosted Apps & Cloud Sandboxes',
    desc: 'Connect Vercel, GitHub CI, Slack, Discord, Telegram, Supabase, and disposable cloud sandboxes.',
    agents: 'lobby-architect · infrastructure · integration-reliability-engineer · finops-steward',
  },
  {
    id: 'starter-squad',
    title: 'Build & Ship Software',
    desc: 'Balanced full-stack squad for planning, implementing, testing, and reviewing features safely in sandboxes.',
    agents: 'boss-agent · backend · frontend · product-qa',
  },
];

let wizardStep = 1;
let lastUndoId = '';

function isDesktopQuery() {
  try {
    return new URLSearchParams(window.location.search).get('desktop') === '1' || Boolean(window.__TAURI__);
  } catch {
    return false;
  }
}

export function getUxMode() {
  const stored = localStorage.getItem(UX_MODE_STORAGE_KEY);
  if (stored === 'workspace' || stored === 'developer') return stored;
  return isDesktopQuery() ? 'workspace' : 'developer';
}

export function applyUxMode(mode) {
  localStorage.setItem(UX_MODE_STORAGE_KEY, mode);
  document.body.classList.toggle('workspace-mode', mode === 'workspace');
  const btn = document.getElementById('btn-ux-mode-toggle');
  if (btn) {
    btn.textContent = mode === 'workspace' ? 'Workspace Mode' : 'Developer Mode';
    btn.setAttribute('aria-pressed', String(mode === 'workspace'));
    btn.title = mode === 'workspace'
      ? 'Clean 6-tab Workspace Mode active — click to switch to full 15-tab Developer Mode'
      : 'Full Developer Mode active — click to switch to simplified Workspace Mode';
  }
}

async function saveSecretToVault(provider, secret) {
  const tauriInvoke = window.__TAURI__?.core?.invoke;
  if (tauriInvoke) {
    try {
      const res = await tauriInvoke('keychain_set_secret', { provider, secret });
      return { ok: true, hint: res?.hint, backend: res?.backend || 'os-keychain' };
    } catch {
      // Fall through to encrypted loopback vault
    }
  }
  const res = await fetchJson('/api/desktop/secrets', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider, secret }),
  });
  if (res?.ok) {
    return { ok: true, hint: res.secret?.hint, backend: res.secret?.backend || 'encrypted-vault' };
  }
  return { ok: false, error: res?.error || 'Could not save API key.' };
}

async function pickWorkspaceDirectory() {
  const tauriDialog = window.__TAURI__?.dialog?.open;
  if (tauriDialog) {
    try {
      const selected = await tauriDialog({ directory: true, multiple: false, title: 'Select Workspace Folder' });
      if (typeof selected === 'string' && selected.trim()) return selected.trim();
    } catch {
      // fall back to text input
    }
  }
  return null;
}

export function buildMcpClientConfigPreview() {
  return JSON.stringify({
    mcpServers: {
      'aesirx-cmp': {
        command: 'npx',
        args: ['agent-os', 'cmp-mcp'],
      },
      'agent-os-lobby': {
        command: 'npx',
        args: ['agent-os', 'relay'],
      },
    },
  }, null, 2);
}

async function renderWizardStep() {
  const [health, secretsRes, sandboxRes] = await Promise.all([
    fetchJson('/api/desktop/health').catch(() => null),
    fetchJson('/api/desktop/secrets').catch(() => ({ secrets: [] })),
    fetchJson('/api/sandbox/capabilities').catch(() => null),
  ]);

  const savedSecrets = Array.isArray(secretsRes?.secrets) ? secretsRes.secrets : [];
  const activeDir = health?.activeWorkspaceDir || sandboxRes?.activeWorkspaceDir || '';
  const activeKind = health?.activeWorkspaceKind || sandboxRes?.activeWorkspaceKind || 'folder';
  const tier1 = sandboxRes?.capabilities?.tier1Driver || 'native-sandbox';
  const tier2 = sandboxRes?.capabilities?.containerRuntime || 'not detected';

  const stepper = `
    <div class="onboarding-stepper" role="tablist" aria-label="Setup steps">
      <span class="step-pill ${wizardStep === 1 ? 'active' : wizardStep > 1 ? 'done' : ''}">1. AI Fuel &amp; Vault</span>
      <span class="step-pill ${wizardStep === 2 ? 'active' : wizardStep > 2 ? 'done' : ''}">2. Workspace &amp; Sandbox</span>
      <span class="step-pill ${wizardStep === 3 ? 'active' : ''}">3. Starter Team &amp; MCP</span>
    </div>`;

  let bodyHtml = '';
  if (wizardStep === 1) {
    const hintsHtml = savedSecrets.length
      ? savedSecrets.map((s) =>
          `<span class="badge badge-success" style="font-size:11px;">${escapeHtml(s.provider)} ${escapeHtml(s.hint)} (${escapeHtml(s.backend)})</span>`
        ).join(' ')
      : '<span style="font-size:12px;color:var(--text-muted);">No API keys saved yet — add one below or use an installed CLI (Claude / Codex / Gemini).</span>';

    bodyHtml = `
      <p style="font-size:13px;color:var(--text-secondary);margin-bottom:12px;">
        Your API keys stay strictly on your machine in the <strong>OS Keychain / AES-256-GCM Vault</strong> — never written to plaintext <code>.env</code> files and never exposed to sandboxed agents.
      </p>
      <div style="margin-bottom:12px;display:flex;gap:6px;flex-wrap:wrap;">${hintsHtml}</div>
      <div style="display:grid;grid-template-columns:150px 1fr auto;gap:8px;align-items:center;margin-bottom:12px;">
        <select id="wiz-secret-provider" class="form-input" aria-label="AI provider">
          <option value="anthropic">Anthropic</option>
          <option value="openai">OpenAI</option>
          <option value="gemini">Google Gemini</option>
        </select>
        <input id="wiz-secret-value" type="password" class="form-input" placeholder="Paste API key (stored encrypted)" aria-label="API key value" />
        <button type="button" class="btn btn-primary btn-sm" id="wiz-save-secret">Save Key</button>
      </div>
      <div id="wiz-step1-status" role="status" aria-live="polite" style="font-size:12px;min-height:18px;color:var(--color-cyan);"></div>
      <div style="display:flex;justify-content:space-between;margin-top:16px;">
        <button type="button" class="btn btn-secondary btn-sm" id="wiz-cancel">Skip for now</button>
        <button type="button" class="btn btn-primary btn-sm" id="wiz-next-2">Next: Workspace &amp; Sandbox →</button>
      </div>`;
  } else if (wizardStep === 2) {
    bodyHtml = `
      <p style="font-size:13px;color:var(--text-secondary);margin-bottom:12px;">
        Choose any <strong>Git repository</strong> or <strong>plain document / WordPress folder</strong>. Agents work inside a local sandbox copy and never overwrite your real files until you review the diff and click <strong>Apply</strong>.
      </p>
      <div style="display:flex;gap:8px;margin-bottom:10px;">
        <input id="wiz-workspace-path" class="form-input" style="flex:1;" value="${escapeHtml(activeDir)}" placeholder="Path to your project or documents folder" aria-label="Workspace folder path" />
        <button type="button" class="btn btn-secondary btn-sm" id="wiz-browse-folder">Browse…</button>
        <button type="button" class="btn btn-primary btn-sm" id="wiz-set-workspace">Use Folder</button>
      </div>
      <div class="sandbox-status-card">
        <div><strong>Active Folder Type:</strong> <span class="badge badge-info">${activeKind === 'git' ? 'Git Repository (Worktree Sandbox)' : 'Document Folder (Snapshot Sandbox + 1-Click Undo)'}</span></div>
        <div style="margin-top:6px;font-size:12px;color:var(--text-secondary);">
          <strong>Tier 1 Native Sandbox:</strong> <code>${escapeHtml(tier1)}</code> · <strong>Tier 2 Strict Container:</strong> <code>${escapeHtml(String(tier2))}</code>
        </div>
      </div>
      <div id="wiz-step2-status" role="status" aria-live="polite" style="font-size:12px;min-height:18px;margin-top:8px;color:var(--color-cyan);"></div>
      <div style="display:flex;justify-content:space-between;margin-top:16px;">
        <button type="button" class="btn btn-secondary btn-sm" id="wiz-back-1">← Back</button>
        <button type="button" class="btn btn-primary btn-sm" id="wiz-next-3">Next: Starter Team →</button>
      </div>`;
  } else {
    const cards = GOAL_TEAMS.map((team) => `
      <div class="goal-team-card">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
          <strong style="font-size:13px;">${escapeHtml(team.title)}</strong>
          <button type="button" class="btn btn-primary btn-sm" data-wiz-select-preset="${escapeHtml(team.id)}">Select Team</button>
        </div>
        <p style="font-size:12px;color:var(--text-secondary);margin:6px 0;">${escapeHtml(team.desc)}</p>
        <div style="font-size:11px;color:var(--text-muted);font-family:monospace;">${escapeHtml(team.agents)}</div>
      </div>`).join('');

    bodyHtml = `
      <p style="font-size:13px;color:var(--text-secondary);margin-bottom:10px;">
        Pick a goal-based Starter Team — or preview the MCP config to connect Agent OS tools to Antigravity, Cursor, or Claude Desktop.
      </p>
      <div style="display:grid;gap:8px;margin-bottom:12px;">${cards}</div>
      <details style="margin-bottom:12px;">
        <summary style="cursor:pointer;font-size:12px;color:var(--color-cyan);">Preview MCP Client Config (Antigravity / Cursor / Claude Desktop)</summary>
        <pre class="skill-diff-pre" id="wiz-mcp-preview" style="margin-top:8px;">${escapeHtml(buildMcpClientConfigPreview())}</pre>
      </details>
      <div id="wiz-step3-status" role="status" aria-live="polite" style="font-size:12px;min-height:18px;color:var(--color-cyan);"></div>
      <div style="display:flex;justify-content:space-between;margin-top:12px;">
        <button type="button" class="btn btn-secondary btn-sm" id="wiz-back-2">← Back</button>
        <button type="button" class="btn btn-primary btn-sm" id="wiz-finish">Finish Setup</button>
      </div>`;
  }

  showModal('Agent OS — Guided Setup', `${stepper}<div class="onboarding-wizard-body">${bodyHtml}</div>`);

  document.getElementById('wiz-cancel')?.addEventListener('click', () => {
    localStorage.setItem(ONBOARDING_DONE_KEY, '1');
    closeModal();
  });
  document.getElementById('wiz-save-secret')?.addEventListener('click', async () => {
    const providerEl = document.getElementById('wiz-secret-provider');
    const valInput = document.getElementById('wiz-secret-value');
    const status = document.getElementById('wiz-step1-status');
    const provider = providerEl ? providerEl.value : 'anthropic';
    const secret = valInput?.value?.trim() || '';
    if (!secret) { if (status) status.textContent = 'Enter an API key first.'; return; }
    const saved = await saveSecretToVault(provider, secret);
    if (saved.ok) {
      if (valInput) valInput.value = '';
      if (status) status.textContent = `Saved ${provider} (${saved.hint}) in ${saved.backend}.`;
      setTimeout(() => void renderWizardStep(), 350);
    } else if (status) {
      status.textContent = saved.error || 'Save failed.';
    }
  });
  document.getElementById('wiz-next-2')?.addEventListener('click', () => { wizardStep = 2; void renderWizardStep(); });
  document.getElementById('wiz-back-1')?.addEventListener('click', () => { wizardStep = 1; void renderWizardStep(); });
  document.getElementById('wiz-browse-folder')?.addEventListener('click', async () => {
    const chosen = await pickWorkspaceDirectory();
    const input = document.getElementById('wiz-workspace-path');
    if (chosen && input) input.value = chosen;
  });
  document.getElementById('wiz-set-workspace')?.addEventListener('click', async () => {
    const input = document.getElementById('wiz-workspace-path');
    const pathVal = input?.value?.trim() || '';
    const status = document.getElementById('wiz-step2-status');
    if (!pathVal) { if (status) status.textContent = 'Enter or browse to a folder path.'; return; }
    const res = await fetchJson('/api/workspaces', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: pathVal }),
    });
    if (res?.ok) {
      if (status) status.textContent = `Active workspace set to ${res.workspace?.name || pathVal} (${res.workspace?.kind}).`;
      void refreshDesktopHeader();
    } else if (status) {
      status.textContent = res?.error || 'Could not select folder.';
    }
  });
  document.getElementById('wiz-next-3')?.addEventListener('click', () => { wizardStep = 3; void renderWizardStep(); });
  document.getElementById('wiz-back-2')?.addEventListener('click', () => { wizardStep = 2; void renderWizardStep(); });
  document.querySelectorAll('[data-wiz-select-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const presetId = btn.getAttribute('data-wiz-select-preset') || '';
      const status = document.getElementById('wiz-step3-status');
      window.dispatchEvent(new CustomEvent('agent-os-apply-preset', { detail: { presetId } }));
      if (status) status.textContent = `Selected Starter Team "${presetId}" — ready to launch!`;
    });
  });
  document.getElementById('wiz-finish')?.addEventListener('click', () => {
    localStorage.setItem(ONBOARDING_DONE_KEY, '1');
    closeModal();
  });
}

export function openOnboardingWizard(step = 1) {
  wizardStep = step;
  void renderWizardStep();
}

// ── Visual Local Sandbox Diff & 1-Click Undo Drawer ──

export async function openSandboxDiffDrawer() {
  const caps = await fetchJson('/api/sandbox/capabilities').catch(() => null);
  const sandboxes = Array.isArray(caps?.activeSandboxes) ? caps.activeSandboxes : [];
  const driver = caps?.capabilities?.tier1Driver || 'native-sandbox';

  const listHtml = sandboxes.length
    ? sandboxes.map((s) => `
        <div class="sandbox-row" data-sandbox-id="${escapeHtml(s.taskId)}">
          <div>
            <strong><code>${escapeHtml(s.taskId)}</code></strong>
            <div style="font-size:11px;color:var(--text-muted);">${escapeHtml(s.hostWorkspaceDir)}</div>
          </div>
          <div style="display:flex;gap:6px;">
            <button type="button" class="btn btn-secondary btn-sm" data-sbx-inspect="${escapeHtml(s.taskId)}">Inspect Diff</button>
            <button type="button" class="btn btn-primary btn-sm" data-sbx-apply="${escapeHtml(s.taskId)}">Apply</button>
            <button type="button" class="btn btn-danger btn-sm" data-sbx-discard="${escapeHtml(s.taskId)}">Discard</button>
          </div>
        </div>`).join('')
    : '<div style="font-size:12px;color:var(--text-muted);padding:10px 0;">No active snapshot sandboxes yet. Click <strong>Create Sandbox Snapshot</strong> to isolate edits safely.</div>';

  const html = `
    <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:12px;">
      <span class="badge badge-info">Tier 1: ${escapeHtml(driver)}</span>
      <button type="button" class="btn btn-primary btn-sm" id="btn-sbx-create">Create Sandbox Snapshot</button>
      ${lastUndoId ? `<button type="button" class="btn btn-secondary btn-sm" id="btn-sbx-undo" data-undo-id="${escapeHtml(lastUndoId)}">1-Click Undo Last Apply</button>` : ''}
    </div>
    <div id="sbx-list">${listHtml}</div>
    <div id="sbx-diff-viewer" style="margin-top:12px;"></div>
    <div id="sbx-status" role="status" aria-live="polite" style="font-size:12px;margin-top:8px;color:var(--color-cyan);"></div>`;

  showModal('Local Sandbox — Review Proposed Changes', html);

  document.getElementById('btn-sbx-create')?.addEventListener('click', async () => {
    const res = await fetchJson('/api/sandbox/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    if (res?.ok) void openSandboxDiffDrawer();
    else showAlert('Sandbox Error', res?.error || 'Could not create sandbox.');
  });

  document.getElementById('btn-sbx-undo')?.addEventListener('click', async () => {
    if (!lastUndoId) return;
    const res = await fetchJson('/api/sandbox/undo', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ undoId: lastUndoId }),
    });
    const st = document.getElementById('sbx-status');
    if (res?.ok) {
      lastUndoId = '';
      if (st) st.textContent = `Restored ${res.restoredCount} file(s) and removed ${res.removedCount} added file(s).`;
    } else if (st) {
      st.textContent = res?.error || 'Undo failed.';
    }
  });

  document.querySelectorAll('[data-sbx-inspect]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-sbx-inspect') || '';
      const diffRes = await fetchJson(`/api/sandbox/${encodeURIComponent(id)}/diff`);
      const viewer = document.getElementById('sbx-diff-viewer');
      if (!viewer) return;
      if (!diffRes?.ok) { viewer.textContent = diffRes?.error || 'Diff failed.'; return; }
      const changes = diffRes.changes || [];
      viewer.innerHTML = changes.length
        ? changes.map((c) => `
            <div style="margin-bottom:10px;">
              <label style="display:flex;align-items:center;gap:6px;font-size:12px;font-weight:600;">
                <input type="checkbox" class="sbx-file-check" value="${escapeHtml(c.relPath)}" checked />
                <span class="badge badge-info">${escapeHtml(c.kind)}</span>
                <code>${escapeHtml(c.relPath)}</code>
              </label>
              ${c.diff ? `<pre class="skill-diff-pre" style="margin-top:4px;max-height:180px;overflow:auto;">${escapeHtml(c.diff)}</pre>` : ''}
            </div>`).join('')
        : '<div style="font-size:12px;color:var(--text-muted);">No file changes inside this sandbox yet.</div>';
    });
  });

  document.querySelectorAll('[data-sbx-apply]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-sbx-apply') || '';
      const checked = Array.from(document.querySelectorAll('.sbx-file-check:checked')).map((el) => el.value);
      const res = await fetchJson(`/api/sandbox/${encodeURIComponent(id)}/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(checked.length ? { paths: checked } : {}),
      });
      if (res?.ok) {
        lastUndoId = res.undoId || '';
        void openSandboxDiffDrawer();
      } else {
        showAlert('Apply Failed', res?.error || 'Could not apply changes.');
      }
    });
  });

  document.querySelectorAll('[data-sbx-discard]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-sbx-discard') || '';
      await fetchJson(`/api/sandbox/${encodeURIComponent(id)}`, { method: 'DELETE' });
      void openSandboxDiffDrawer();
    });
  });
}

async function refreshDesktopHeader() {
  if (typeof window !== 'undefined' && window.AGENT_OS_HOSTED) return;
  const pill = document.getElementById('header-workspace-pill');
  if (!pill) return;
  const health = await fetchJson('/api/desktop/health').catch(() => null);
  if (!health?.ok) return;
  const name = String(health.activeWorkspaceDir || '').split(/[\\/]/).filter(Boolean).pop() || 'workspace';
  pill.textContent = `${health.activeWorkspaceKind === 'git' ? 'Git' : 'Folder'}: ${name}`;
  pill.title = String(health.activeWorkspaceDir || '');
  pill.hidden = false;
}

function wireDragDropKnowledge() {
  const host = document.querySelector('.tab-content');
  if (!host) return;
  host.addEventListener('dragover', (e) => {
    e.preventDefault();
    host.classList.add('drag-import-active');
  });
  host.addEventListener('dragleave', () => host.classList.remove('drag-import-active'));
  host.addEventListener('drop', async (e) => {
    e.preventDefault();
    host.classList.remove('drag-import-active');
    const file = e.dataTransfer?.files?.[0];
    if (!file || !/\.(md|txt)$/i.test(file.name)) return;
    const content = await file.text();
    const res = await fetchJson('/api/skills', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'create', title: file.name.replace(/\.[^.]+$/, ''), content }),
    });
    if (res?.ok) {
      showAlert('Knowledge Imported', `Imported "${file.name}" as a reviewable Skill Studio draft.`);
    }
  });
}

function initDesktopUx() {
  applyUxMode(getUxMode());
  void refreshDesktopHeader();
  wireDragDropKnowledge();

  document.getElementById('btn-ux-mode-toggle')?.addEventListener('click', () => {
    applyUxMode(getUxMode() === 'workspace' ? 'developer' : 'workspace');
  });
  document.getElementById('btn-open-onboarding')?.addEventListener('click', () => openOnboardingWizard(1));
  document.getElementById('btn-open-sandbox-diff')?.addEventListener('click', () => void openSandboxDiffDrawer());

  if (isDesktopQuery() && !localStorage.getItem(ONBOARDING_DONE_KEY)) {
    setTimeout(() => openOnboardingWizard(1), 400);
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initDesktopUx);
} else {
  initDesktopUx();
}
