// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * First-Run Desktop Welcome Wizard, Explore Demo Mode, Portable Setup Blueprints
 * (`.agent-os-setup.json`) & Verified Update Banner (`Sprint 13.4.0 / AO-13E`).
 */

import { closeModal, escapeHtml, fetchJson, postJson, showModal } from '../app.js';

let demoModeActive = false;

function downloadJson(filename, obj) {
  const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function renderDemoBanner(demo) {
  let banner = document.getElementById('explore-demo-banner');
  if (!demoModeActive) {
    banner?.remove();
    return;
  }
  if (!banner) {
    banner = document.createElement('div');
    banner.id = 'explore-demo-banner';
    banner.style.cssText =
      'display:flex;align-items:center;justify-content:space-between;gap:12px;padding:8px 16px;background:rgba(0,229,212,0.12);border-bottom:1px solid var(--color-cyan);font-size:12px;';
    document.body.insertBefore(banner, document.body.firstChild);
  }
  banner.innerHTML = `
    <div><strong>Explore Demo Mode (Read-Only):</strong> ${escapeHtml(demo?.banner || 'Previewing sample tasks, signed receipts & verification verdicts.')}</div>
    <button type="button" class="btn btn-secondary btn-sm" id="btn-exit-demo-mode">Exit Demo Mode</button>
  `;
  document.getElementById('btn-exit-demo-mode')?.addEventListener('click', () => {
    demoModeActive = false;
    renderDemoBanner(null);
  });
}

export async function openWelcomeBlueprintsModal() {
  showModal(
    'Welcome to Agent OS Protocol — Quickstart & Setup Blueprints',
    `
      <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:10px;font-size:12px;">
        <div class="skill-subcard">
          <h3 style="margin:0 0 6px 0;font-size:13px;">1. Connect AI Brain &amp; Identity</h3>
          <p style="font-size:11px;color:var(--text-muted);margin:0 0 8px 0;">Auto-detect local Unsloth Desktop, Ollama, or LM Studio — or store a Cloud BYOK key in OS Keychain — then launch your team.</p>
          <div style="display:flex;flex-direction:column;gap:6px;">
            <button type="button" class="btn btn-primary btn-sm" id="wb-btn-open-setup">Open Setup Wizard</button>
            <button type="button" class="btn btn-secondary btn-sm" id="wb-btn-open-wallet">Open Identity &amp; Wallet</button>
          </div>
        </div>
        <div class="skill-subcard">
          <h3 style="margin:0 0 6px 0;font-size:13px;">2. Setup Blueprints (.agent-os-setup.json)</h3>
          <p style="font-size:11px;color:var(--text-muted);margin:0 0 8px 0;">Share or import a 1-click secret-free team configuration (models, squad, skill packs &amp; signer preference — never keys or seeds).</p>
          <div style="display:flex;flex-direction:column;gap:6px;">
            <button type="button" class="btn btn-secondary btn-sm" id="wb-btn-export-bp">Export Setup Blueprint</button>
            <input type="file" id="wb-import-bp-file" accept=".json,.agent-os-setup.json" style="font-size:11px;" />
            <button type="button" class="btn btn-primary btn-sm" id="wb-btn-import-bp">Import &amp; Verify Blueprint</button>
          </div>
        </div>
        <div class="skill-subcard">
          <h3 style="margin:0 0 6px 0;font-size:13px;">3. Explore Demo (Zero Account)</h3>
          <p style="font-size:11px;color:var(--text-muted);margin:0 0 8px 0;">No LLM or wallet ready yet? Preview sample verified tasks, receipts, and bundled skills safely in read-only mode.</p>
          <button type="button" class="btn btn-secondary btn-sm" id="wb-btn-explore-demo">Launch Explore Demo</button>
        </div>
      </div>
      <div id="wb-status" style="margin-top:10px;font-size:12px;color:var(--color-cyan);"></div>
    `,
  );

  const setMsg = (txt, isErr = false) => {
    const el = document.getElementById('wb-status');
    if (el) {
      el.style.color = isErr ? 'var(--color-danger,#ff6b81)' : 'var(--color-cyan)';
      el.textContent = txt;
    }
  };

  document.getElementById('wb-btn-open-setup')?.addEventListener('click', () => {
    closeModal();
    document.getElementById('btn-open-onboarding')?.click();
  });

  document.getElementById('wb-btn-open-wallet')?.addEventListener('click', () => {
    closeModal();
    document.getElementById('btn-open-identity-wallet')?.click();
  });

  document.getElementById('wb-btn-export-bp')?.addEventListener('click', async () => {
    const res = await fetchJson('/api/setup/blueprint/export');
    if (!res?.ok || !res.blueprint) { setMsg(res?.error || 'Blueprint export failed', true); return; }
    downloadJson('workspace.agent-os-setup.json', res.blueprint);
    setMsg('✓ Exported secret-free workspace.agent-os-setup.json.');
  });

  document.getElementById('wb-btn-import-bp')?.addEventListener('click', async () => {
    const file = document.getElementById('wb-import-bp-file')?.files?.[0];
    if (!file) { setMsg('Choose a .agent-os-setup.json file first.', true); return; }
    const raw = JSON.parse(await file.text());
    const res = await postJson('/api/setup/blueprint/import', { blueprint: raw });
    if (!res?.ok) { setMsg(res?.error || 'Blueprint rejected (tampered or secret detected)', true); return; }
    setMsg(`✓ Verified & imported blueprint "${res.blueprint.name}" (${res.blueprint.providerPreset} · ${res.blueprint.starterSquad}).`);
  });

  document.getElementById('wb-btn-explore-demo')?.addEventListener('click', async () => {
    const res = await fetchJson('/api/setup/demo-mode');
    if (!res?.ok) { setMsg('Could not load demo snapshot', true); return; }
    demoModeActive = true;
    closeModal();
    renderDemoBanner(res.demo);
  });
}

function initWelcomeBlueprints() {
  const btn = document.getElementById('btn-open-welcome-wizard');
  if (btn) {
    btn.addEventListener('click', () => { void openWelcomeBlueprintsModal(); });
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initWelcomeBlueprints);
} else {
  initWelcomeBlueprints();
}
