// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 7 Sprint 7.5.0 — Unified Operations & FinOps Cockpit Drawer
 *
 * Surfaces Phase 6 & Phase 7 operational intelligence in one panel modal:
 *  - FinOps Guard budget meters, local-vs-cloud USD savings, and Ollama/LM Studio discovery
 *  - Closed-Loop Self-Learning scorecards & pending Skill Refinement Proposals (1-click A/B Eval, Approve, Dismiss)
 *  - Precision Coordination (Goal Blackboards, Active File-Scope Leases) & Durable Loops
 *  - Custom Cron & Event Automations
 *  - OpenTelemetry (OTLP/JSON) Trace Export & Secret-Free Portable Workspace Backup/Restore
 */

import {
  escapeHtml,
  fetchJson,
  showAlert,
  showModal,
} from '../app.js';
import { mountPhase18ControlPlaneSections } from './control-plane-live.js';

async function safeGet(url) {
  try {
    return await fetchJson(url);
  } catch {
    return null;
  }
}

function fmtUsd(value) {
  const n = Number(value || 0);
  return `$${n.toFixed(4)}`;
}

function fmtPct(rate) {
  const n = Number(rate || 0);
  return `${Math.round(n * 100)}%`;
}

function downloadJsonFile(filename, data) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function openOpsCockpitModal() {
  showModal(
    'Operations & FinOps Cockpit',
    '<div id="ops-cockpit-root" style="min-height:240px;color:var(--color-text-soft);">Loading telemetry, FinOps guard, learning scorecards, and coordination state...</div>',
  );
  await refreshOpsCockpit();
}

export async function refreshOpsCockpit() {
  const root = document.getElementById('ops-cockpit-root');
  if (!root) return;

  const [
    finopsRes,
    localModelsRes,
    scorecardsRes,
    proposalsRes,
    blackboardsRes,
    leasesRes,
    loopsRes,
    automationsRes,
  ] = await Promise.all([
    safeGet('/api/finops/policy'),
    safeGet('/api/providers/local-models'),
    safeGet('/api/learning/scorecards'),
    safeGet('/api/learning/proposals'),
    safeGet('/api/coordination/blackboards'),
    safeGet('/api/coordination/leases'),
    safeGet('/api/loops/v2'),
    safeGet('/api/automations/rules'),
  ]);

  const finops = finopsRes?.summary || {};
  const policy = finops.policy || {};
  const localModels = localModelsRes?.models || [];
  const agentCards = scorecardsRes?.agents || [];
  const proposals = proposalsRes?.proposals || [];
  const pendingProposals = proposals.filter((p) => p.status === 'pending_review');
  const blackboards = blackboardsRes?.blackboards || [];
  const leases = leasesRes?.leases || [];
  const loops = loopsRes?.runs || [];
  const rules = automationsRes?.rules || [];

  root.innerHTML = `
    <div style="display:flex;flex-direction:column;gap:14px;max-height:72vh;overflow-y:auto;padding-right:4px;">
      <!-- Top Action Bar: OTel & Secret-Free Backup/Restore -->
      <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:space-between;padding:10px;border:1px solid var(--color-border);border-radius:8px;background:var(--color-surface-2,rgba(255,255,255,0.03));">
        <div style="font-size:12px;color:var(--color-text-soft);">
          <strong>Observability &amp; Portability</strong> — Redacted OTLP/JSON traces &amp; secret-free <code>.agent-os-bundle.json</code> backups
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:6px;">
          <button type="button" class="btn btn-secondary btn-sm" id="ops-btn-refresh">Refresh</button>
          <button type="button" class="btn btn-secondary btn-sm" id="ops-btn-export-otel">Export OTel JSON</button>
          <button type="button" class="btn btn-secondary btn-sm" id="ops-btn-export-audit">Export Governance Audit Bundle</button>
          <button type="button" class="btn btn-primary btn-sm" id="ops-btn-export-bundle">Export Workspace Bundle</button>
          <label class="btn btn-secondary btn-sm" style="cursor:pointer;margin:0;">
            Import Bundle
            <input type="file" id="ops-input-import-bundle" accept=".json" style="display:none;" />
          </label>
        </div>
      </div>

      <!-- KPI Strip -->
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:8px;">
        <div style="padding:10px;border:1px solid var(--color-border);border-radius:8px;">
          <div style="font-size:11px;color:var(--color-text-soft);">Daily Cloud Spend</div>
          <div style="font-size:16px;font-weight:700;">${escapeHtml(fmtUsd(finops.dailySpentUsd))} <span style="font-size:11px;font-weight:400;color:var(--color-text-soft);">/ ${escapeHtml(fmtUsd(policy.dailyBudgetUsd ?? 25))}</span></div>
        </div>
        <div style="padding:10px;border:1px solid var(--color-border);border-radius:8px;">
          <div style="font-size:11px;color:var(--color-text-soft);">Local AI Savings</div>
          <div style="font-size:16px;font-weight:700;color:var(--color-green,#22c55e);">${escapeHtml(fmtUsd(finops.localSavingsUsd))}</div>
        </div>
        <div style="padding:10px;border:1px solid var(--color-border);border-radius:8px;">
          <div style="font-size:11px;color:var(--color-text-soft);">Offline Local Models</div>
          <div style="font-size:16px;font-weight:700;">${localModels.length}</div>
        </div>
        <div style="padding:10px;border:1px solid var(--color-border);border-radius:8px;">
          <div style="font-size:11px;color:var(--color-text-soft);">Pending Skill Proposals</div>
          <div style="font-size:16px;font-weight:700;">${pendingProposals.length}</div>
        </div>
        <div style="padding:10px;border:1px solid var(--color-border);border-radius:8px;">
          <div style="font-size:11px;color:var(--color-text-soft);">Active File Leases</div>
          <div style="font-size:16px;font-weight:700;">${leases.length}</div>
        </div>
        <div style="padding:10px;border:1px solid var(--color-border);border-radius:8px;">
          <div style="font-size:11px;color:var(--color-text-soft);">Automations / Loops</div>
          <div style="font-size:16px;font-weight:700;">${rules.length} / ${loops.length}</div>
        </div>
      </div>

      <!-- FinOps Policy Quick Controls -->
      <div style="padding:10px;border:1px solid var(--color-border);border-radius:8px;">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
          <strong>FinOps Spend Policy &amp; Local Privacy Routing</strong>
          <span style="font-size:11px;color:var(--color-text-soft);">Monthly: ${escapeHtml(fmtUsd(finops.monthlySpentUsd))} / ${escapeHtml(fmtUsd(policy.monthlyBudgetUsd ?? 250))}</span>
        </div>
        <form id="ops-finops-form" style="display:flex;flex-wrap:wrap;gap:8px;align-items:flex-end;">
          <label style="font-size:11px;display:flex;flex-direction:column;gap:2px;">
            Daily Cap (USD)
            <input type="number" step="0.5" min="0" name="dailyBudgetUsd" value="${escapeHtml(String(policy.dailyBudgetUsd ?? 25))}" style="width:96px;padding:4px 6px;" />
          </label>
          <label style="font-size:11px;display:flex;flex-direction:column;gap:2px;">
            Single-Call Pause (USD)
            <input type="number" step="0.1" min="0" name="maxSingleCallUsd" value="${escapeHtml(String(policy.maxSingleCallUsd ?? 2))}" style="width:110px;padding:4px 6px;" />
          </label>
          <label style="font-size:11px;display:flex;align-items:center;gap:5px;padding-bottom:6px;">
            <input type="checkbox" name="requireLocalForSensitive" ${policy.requireLocalForSensitive ? 'checked' : ''} />
            Force Local Offline AI for sensitive tasks
          </label>
          <button type="submit" class="btn btn-secondary btn-sm">Update Policy</button>
        </form>
      </div>

      <!-- Closed-Loop Self-Learning Proposals + 1-Click A/B Eval -->
      <div style="padding:10px;border:1px solid var(--color-border);border-radius:8px;">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
          <strong>Self-Learning Skill Proposals (${proposals.length})</strong>
          <button type="button" class="btn btn-secondary btn-sm" id="ops-btn-run-eval">Run Live A/B Eval</button>
        </div>
        <div id="ops-eval-output" style="font-size:11px;color:var(--color-text-soft);margin-bottom:6px;"></div>
        ${proposals.length === 0
          ? '<div style="font-size:12px;color:var(--color-text-soft);">No skill refinement proposals yet. Proposals appear automatically when repeated failures are detected.</div>'
          : proposals.slice(0, 8).map((p) => `
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:6px 0;border-top:1px solid var(--color-border);">
              <div style="font-size:12px;">
                <strong>${escapeHtml(p.skillSlug || p.id)}</strong>
                <span class="badge badge-info" style="margin-left:4px;">${escapeHtml(p.status)}</span>
                <div style="font-size:11px;color:var(--color-text-soft);">${escapeHtml(p.rationale || p.proposedRule || '')}</div>
              </div>
              ${p.status === 'pending_review' ? `
                <div style="display:flex;gap:4px;flex-shrink:0;">
                  <button type="button" class="btn btn-primary btn-sm ops-proposal-decide" data-id="${escapeHtml(p.id)}" data-decision="approved">Approve</button>
                  <button type="button" class="btn btn-secondary btn-sm ops-proposal-decide" data-id="${escapeHtml(p.id)}" data-decision="dismissed">Dismiss</button>
                </div>
              ` : ''}
            </div>
          `).join('')}
      </div>

      <!-- Agent Scorecards & Coordination Summary -->
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:10px;">
        <div style="padding:10px;border:1px solid var(--color-border);border-radius:8px;">
          <strong style="display:block;margin-bottom:6px;">Agent Outcome Scorecards (${agentCards.length})</strong>
          ${agentCards.length === 0
            ? '<div style="font-size:12px;color:var(--color-text-soft);">No outcome telemetry recorded yet.</div>'
            : agentCards.slice(0, 6).map((c) => `
              <div style="display:flex;justify-content:space-between;font-size:12px;padding:4px 0;border-top:1px solid var(--color-border);">
                <span><strong>${escapeHtml(c.target)}</strong> (${c.runs} runs)</span>
                <span>1st-pass: ${escapeHtml(fmtPct(c.firstPassRate))} · ${escapeHtml(fmtUsd(c.avgCostUsd))}</span>
              </div>
            `).join('')}
        </div>

        <div style="padding:10px;border:1px solid var(--color-border);border-radius:8px;">
          <strong style="display:block;margin-bottom:6px;">Goal Blackboards (${blackboards.length}) &amp; Leases (${leases.length})</strong>
          ${blackboards.length === 0 && leases.length === 0
            ? '<div style="font-size:12px;color:var(--color-text-soft);">No active goal blackboards or file-scope leases.</div>'
            : [
                ...blackboards.slice(0, 4).map((b) => `
                  <div style="font-size:12px;padding:4px 0;border-top:1px solid var(--color-border);">
                    <strong>${escapeHtml(b.title || b.goalId)}</strong>
                    <span class="badge badge-info">${escapeHtml(b.status || 'active')}</span>
                  </div>
                `),
                ...leases.slice(0, 4).map((l) => `
                  <div style="font-size:11px;color:var(--color-text-soft);padding:3px 0;border-top:1px solid var(--color-border);">
                    Lease: <code>${escapeHtml((l.patterns || []).join(', '))}</code> → ${escapeHtml(l.agentId)}
                  </div>
                `),
              ].join('')}
        </div>
      </div>

      <div id="phase18-control-plane-sections"></div>

      <div id="ops-cockpit-status" role="status" style="font-size:12px;color:var(--color-text-soft);"></div>
    </div>
  `;

  wireOpsCockpitHandlers(root);
  void mountPhase18ControlPlaneSections(root.querySelector('#phase18-control-plane-sections'));
}

function wireOpsCockpitHandlers(root) {
  const statusEl = root.querySelector('#ops-cockpit-status');
  const setStatus = (msg) => {
    if (statusEl) statusEl.textContent = msg;
  };

  root.querySelector('#ops-btn-refresh')?.addEventListener('click', () => {
    refreshOpsCockpit();
  });

  root.querySelector('#ops-btn-export-otel')?.addEventListener('click', async () => {
    try {
      const payload = await fetchJson('/api/ops/otel');
      downloadJsonFile('agent-os-otel-traces.json', payload);
      setStatus(`Exported ${payload?.meta?.spanCount ?? 0} redacted OTLP/JSON span(s).`);
    } catch (err) {
      showAlert(`Failed to export OTel traces: ${err.message}`, 'error');
    }
  });

  root.querySelector('#ops-btn-export-audit')?.addEventListener('click', async () => {
    try {
      const res = await fetchJson('/api/ops/audit-bundle');
      const bundle = res?.bundle;
      downloadJsonFile('governance.agent-os-audit.json', bundle);
      setStatus(
        `Exported Governance Audit Bundle (${bundle?.chain?.length ?? 0} chained entries, sha256: ${String(bundle?.bundleSha256 || '').slice(0, 12)}…).`,
      );
    } catch (err) {
      showAlert(`Failed to export governance audit bundle: ${err.message}`, 'error');
    }
  });

  root.querySelector('#ops-btn-export-bundle')?.addEventListener('click', async () => {
    try {
      const res = await fetchJson('/api/ops/workspace-export');
      downloadJsonFile('workspace.agent-os-bundle.json', res.bundle);
      setStatus(`Exported secret-free bundle (sha256: ${String(res.bundle?.sha256 || '').slice(0, 12)}…, stripped ${res.strippedSecretFields ?? 0} secret field(s)).`);
    } catch (err) {
      showAlert(`Failed to export workspace bundle: ${err.message}`, 'error');
    }
  });

  root.querySelector('#ops-input-import-bundle')?.addEventListener('change', async (ev) => {
    const file = ev.target?.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const res = await fetchJson('/api/ops/workspace-import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bundle: parsed }),
      });
      setStatus(`Imported bundle "${res.summary?.workspaceName || 'workspace'}": ${res.restored?.memories ?? 0} memories, ${res.restored?.automations ?? 0} automations.`);
      await refreshOpsCockpit();
    } catch (err) {
      setStatus(`Import rejected: ${err.message}`);
      showAlert(`Workspace bundle import rejected: ${err.message}`, 'error');
    }
  });

  root.querySelector('#ops-finops-form')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const fd = new FormData(ev.target);
    try {
      await fetchJson('/api/finops/policy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          dailyBudgetUsd: Number(fd.get('dailyBudgetUsd') || 25),
          maxSingleCallUsd: Number(fd.get('maxSingleCallUsd') || 2),
          requireLocalForSensitive: fd.get('requireLocalForSensitive') === 'on',
        }),
      });
      setStatus('FinOps budget & local-privacy policy updated.');
      await refreshOpsCockpit();
    } catch (err) {
      showAlert(`Failed to update FinOps policy: ${err.message}`, 'error');
    }
  });

  root.querySelector('#ops-btn-run-eval')?.addEventListener('click', async () => {
    const evalOut = root.querySelector('#ops-eval-output');
    if (evalOut) evalOut.textContent = 'Running live A/B eval suite...';
    try {
      const res = await fetchJson('/api/eval/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const r = res?.report;
      if (evalOut && r) {
        evalOut.textContent = `Eval complete — winner: ${r.winner || 'tie'} (A: ${fmtPct(r.variantA?.passRate)}, B: ${fmtPct(r.variantB?.passRate)}).`;
      }
    } catch (err) {
      if (evalOut) evalOut.textContent = `Eval failed: ${err.message}`;
    }
  });

  root.querySelectorAll('.ops-proposal-decide').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-id');
      const decision = btn.getAttribute('data-decision');
      if (!id || !decision) return;
      try {
        await fetchJson(`/api/learning/proposals/${encodeURIComponent(id)}/decision`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ decision }),
        });
        setStatus(`Proposal ${id} marked ${decision}.`);
        await refreshOpsCockpit();
      } catch (err) {
        showAlert(`Failed to update proposal: ${err.message}`, 'error');
      }
    });
  });
}

function initOpsCockpitButton() {
  const btn = document.getElementById('btn-open-ops-cockpit');
  if (btn && !btn.dataset.opsBound) {
    btn.dataset.opsBound = '1';
    btn.addEventListener('click', () => {
      openOpsCockpitModal();
    });
  }
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initOpsCockpitButton);
  } else {
    initOpsCockpitButton();
  }
}
