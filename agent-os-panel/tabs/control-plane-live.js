// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 18 Sprint 18.3.0 (`AO-18D`) — Cohesive Live Panel Control Plane UI:
 *  - Persistent loopback SSE stream (`EventSource('/api/events')`) pushing live updates
 *  - 1-Click "Pair Phone" SVG QR Modal (`/api/companion/pair` -> `companion.html#pair=<token>`)
 *  - Compliance & Policy-as-Code Cockpit (`/api/compliance/export|verify|policy/evaluate`)
 *  - Escrow & Fizzl Facilitator Console (`/api/escrow/facilitators|list`, PLL-ready commitment/memo preview)
 *  - Eval Replay Lab & OS/Browser Sandbox Refusal Timeline (`/api/eval/replay/latest`, `/api/sandbox/refusals`)
 */

import {
  escapeHtml,
  fetchJson,
  showAlert,
  showModal,
} from '../app.js';

let sseSource = null;
let pairCountdownTimer = null;

function safeDownloadJson(filename, data) {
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

function isSafeInlineSvg(svg) {
  return typeof svg === 'string' && svg.trim().startsWith('<svg ') && !/<script/i.test(svg) && !/on\w+\s*=/i.test(svg);
}

function setSseBadgeState(connected, lastEventLabel) {
  const dot = document.getElementById('sse-live-indicator');
  if (!dot) return;
  dot.textContent = connected ? '● Live' : '○ Offline';
  dot.style.color = connected ? 'var(--color-green, #22c55e)' : 'var(--color-text-soft, #94a3b8)';
  if (lastEventLabel) {
    dot.title = `Panel SSE Live Bus (${connected ? 'connected' : 'reconnecting'}) — last: ${lastEventLabel}`;
  }
}

export function startPanelLiveSse() {
  if (typeof window === 'undefined' || typeof window.EventSource !== 'function') return;
  if (window.AGENT_OS_HOSTED) return;
  if (sseSource) return;

  try {
    sseSource = new window.EventSource('/api/events');
    const eventTypes = [
      'connected',
      'approval_updated',
      'companion_cosigned',
      'capability_refused',
      'escrow_updated',
      'background_run_updated',
      'eval_replay_completed',
      'policy_evaluated',
    ];

    sseSource.addEventListener('open', () => setSseBadgeState(true, 'connected'));
    sseSource.addEventListener('error', () => setSseBadgeState(false, 'reconnecting'));

    for (const type of eventTypes) {
      sseSource.addEventListener(type, (msg) => {
        let parsed = null;
        try {
          parsed = JSON.parse(msg.data);
        } catch {
          parsed = { type, raw: msg.data };
        }
        setSseBadgeState(true, type);
        window.dispatchEvent(new CustomEvent('agent-os:sse-event', { detail: parsed }));

        if (type === 'companion_cosigned') {
          const liveNote = document.getElementById('pair-phone-live-status');
          if (liveNote) {
            liveNote.textContent = `Mobile Companion co-signed request ${parsed?.payload?.requestId || ''} (${parsed?.payload?.decision || 'approved'})!`;
            liveNote.style.color = 'var(--color-green, #22c55e)';
          }
        }

        if (
          type === 'escrow_updated' ||
          type === 'capability_refused' ||
          type === 'eval_replay_completed' ||
          type === 'policy_evaluated'
        ) {
          const mount = document.getElementById('phase18-control-plane-sections');
          if (mount) {
            void mountPhase18ControlPlaneSections(mount);
          }
        }
      });
    }
  } catch {
    setSseBadgeState(false, 'unavailable');
  }
}

export async function openPairPhoneModal() {
  if (pairCountdownTimer) {
    clearInterval(pairCountdownTimer);
    pairCountdownTimer = null;
  }

  showModal(
    `<div style="display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:12px;">
       <h2 style="margin:0;">Pair Mobile Companion (QR)</h2>
       <button type="button" class="btn btn-secondary btn-sm" id="pair-phone-close-btn">Close</button>
     </div>
     <div id="pair-phone-modal-root" style="min-height:180px;color:var(--color-text-soft);">Generating short-lived pairing token…</div>`,
    { keyboardDialog: true },
  );
  document.getElementById('pair-phone-close-btn')?.addEventListener('click', () => {
    if (pairCountdownTimer) { clearInterval(pairCountdownTimer); pairCountdownTimer = null; }
    document.getElementById('modal-overlay')?.click();
  });

  const root = document.getElementById('pair-phone-modal-root');
  if (!root) return;

  try {
    let pairRes;
    let sessRes = { sessions: [] };
    let companionRoot = '/api/companion';
    let managerHeaders = { 'Content-Type': 'application/json' };
    if (typeof window !== 'undefined' && window.AGENT_OS_HOSTED) {
      let sess = null;
      try { sess = JSON.parse(localStorage.getItem('agentos.hosted.session') || 'null'); } catch {}
      const lobbyId = sess?.lobbyId || 'default';
      const memberDid = sess?.identityRef || (window.state?.wallet?.address ? `did:ccd:mainnet:${window.state.wallet.address}` : `did:ccd:mainnet:owner`);
      companionRoot = '/api/v1/agent-lobby/' + encodeURIComponent(lobbyId) + '/companion';
      if (sess?.token) managerHeaders.Authorization = 'Bearer ' + sess.token;
      sessRes = await fetchJson(companionRoot + '/sessions', { headers: managerHeaders });
      pairRes = await fetchJson(companionRoot + '/pair', {
        method: 'POST', headers: managerHeaders,
        body: JSON.stringify({ memberDid, memberRole: 'owner', lobbyOrigin: window.location.origin, ttlMs: 120_000 }),
      });
      if (pairRes?.pairing) pairRes = { ...pairRes, ...pairRes.pairing, pairUrl: pairRes.pairing.qrUrl };
      if (pairRes?.ok && !pairRes.pairUrl && pairRes.pairingUrl) {
        pairRes.pairUrl = pairRes.pairingUrl;
      }
      if (pairRes?.ok && !pairRes.pairUrl && pairRes.token) {
        pairRes.pairUrl = `${window.location.origin}/companion.html#pair=${encodeURIComponent(pairRes.token)}&lobby=${encodeURIComponent(lobbyId)}`;
      }
    } else {
      [pairRes, sessRes] = await Promise.all([
        fetchJson('/api/companion/pair', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ memberRole: 'owner', ttlMs: 120_000 }),
        }),
        fetchJson('/api/companion/sessions').catch(() => ({ sessions: [] })),
      ]);
    }

    if (!pairRes?.ok) {
      root.innerHTML = `<div style="color:var(--color-red,#ef4444);">Failed to mint pairing link: ${escapeHtml(pairRes?.error || 'unknown error')}</div>`;
      return;
    }

    const sessions = sessRes?.sessions || [];
    const safeSvg = isSafeInlineSvg(pairRes.qrSvg) ? pairRes.qrSvg : '';
    const expiresAtMs = Date.parse(pairRes.expiresAt || '') || Date.now() + 120_000;

    root.innerHTML = `
      <div style="display:flex;flex-direction:column;gap:12px;align-items:center;text-align:center;">
        <div style="font-size:12px;color:var(--color-text-soft);max-width:440px;">
          ${window.AGENT_OS_HOSTED ? 'Scan on your phone to inspect pending approvals.' : 'Open on this computer to inspect pending approvals. Phone pairing requires a reachable hosted lobby.'} Use an authorized signing client for decisions.
        </div>
        ${safeSvg
          ? `<div id="pair-phone-qr-box" style="max-width:100%;padding:12px;background:#ffffff;border-radius:10px;border:1px solid var(--color-border);display:inline-flex;">${safeSvg}</div>`
          : `<div style="padding:12px 16px;border-radius:10px;background:rgba(0,229,212,0.08);border:1px solid rgba(0,229,212,0.3);font-size:12px;color:var(--color-cyan);">Short-lived pairing link ready — open on your phone or copy below.</div>`
        }
        <div style="font-size:12px;">
          <span class="badge badge-info">Role: ${escapeHtml(pairRes.memberRole || 'owner')}</span>
          <span id="pair-phone-ttl" class="badge badge-info" style="margin-left:6px;">Expires in ${escapeHtml(String(pairRes.ttlSeconds || 120))}s</span>
        </div>
        <div style="display:flex;gap:6px;width:100%;max-width:480px;flex-wrap:wrap;justify-content:center;">
          <input type="text" id="pair-phone-url-input" readonly value="${escapeHtml(pairRes.pairUrl || '')}" style="flex:1;min-width:220px;font-size:11px;font-family:monospace;padding:5px 8px;" />
          <button type="button" class="btn btn-secondary btn-sm" id="pair-phone-copy-btn">Copy Link</button>
          ${pairRes.pairUrl ? `<a href="${escapeHtml(pairRes.pairUrl)}" target="_blank" rel="noopener noreferrer" class="btn btn-primary btn-sm" style="text-decoration:none;">Open Companion ↗</a>` : ''}
          <button type="button" class="btn btn-secondary btn-sm" id="pair-phone-refresh-btn">New Token</button>
        </div>
        <div id="pair-phone-live-status" role="status" style="font-size:12px;color:var(--color-text-soft);">Waiting for a device to pair.</div>
        <div style="width:100%;text-align:left;padding-top:8px;border-top:1px solid var(--color-border);">
          <strong style="font-size:12px;">Paired Devices (${sessions.length})</strong>
          ${
            sessions.length === 0
              ? '<div style="font-size:11px;color:var(--color-text-soft);margin-top:4px;">No paired companion sessions yet.</div>'
              : sessions
                  .map(
                    (s) => `
              <div style="font-size:11px;padding:4px 0;border-top:1px solid var(--color-border);">
                <strong>${escapeHtml(s.deviceLabel || s.sessionId)}</strong> · ${escapeHtml(s.memberRole || 'owner')} · paired ${escapeHtml(s.pairedAt || '')}
                <button type="button" class="btn btn-sm" data-companion-revoke="${escapeHtml(s.sessionId)}">Revoke</button>
              </div>`,
                  )
                  .join('')
          }
        </div>
      </div>
    `;

    for (const button of root.querySelectorAll('[data-companion-revoke]')) {
      button.addEventListener('click', async () => {
        button.disabled = true;
        try {
          await fetchJson(companionRoot + '/revoke', {
            method: 'POST', headers: managerHeaders, body: JSON.stringify({ sessionId: button.dataset.companionRevoke }),
          });
          button.textContent = 'Revoked';
          showAlert('Companion access revoked.', 'success');
        } catch (error) {
          button.disabled = false;
          showAlert(error.message || 'Could not revoke companion access.', 'error');
        }
      });
    }

    root.querySelector('#pair-phone-copy-btn')?.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(pairRes.pairUrl || '');
        showAlert('Mobile Companion pairing link copied.', 'success');
      } catch {
        const input = root.querySelector('#pair-phone-url-input');
        input?.select?.();
      }
    });

    root.querySelector('#pair-phone-refresh-btn')?.addEventListener('click', () => {
      void openPairPhoneModal();
    });

    pairCountdownTimer = setInterval(() => {
      const ttlEl = document.getElementById('pair-phone-ttl');
      if (!ttlEl) {
        clearInterval(pairCountdownTimer);
        pairCountdownTimer = null;
        return;
      }
      const left = Math.max(0, Math.ceil((expiresAtMs - Date.now()) / 1000));
      ttlEl.textContent = left > 0 ? `Expires in ${left}s` : 'Expired — click New QR';
      if (left === 0) {
        clearInterval(pairCountdownTimer);
        pairCountdownTimer = null;
      }
    }, 1000);
  } catch (err) {
    root.innerHTML = `<div style="color:var(--color-red,#ef4444);">Pair Phone error: ${escapeHtml(err.message)}</div>`;
  }
}

export async function mountPhase18ControlPlaneSections(container) {
  if (!container) return;

  const [facRes, escrowRes, refusalsRes, evalRes, recentRes, tracesRes, costRes, reactiveRes, compiledRes, localModelsRes, wagRes, codeAuditRes, sysHealthRes] = await Promise.all([
    fetchJson('/api/escrow/facilitators').catch(() => null),
    fetchJson('/api/escrow/list').catch(() => null),
    fetchJson('/api/sandbox/refusals').catch(() => null),
    fetchJson('/api/eval/replay/latest').catch(() => null),
    fetchJson('/api/events/recent?limit=8').catch(() => null),
    fetchJson('/api/ops/traces').catch(() => null),
    fetchJson('/api/ops/cost-ledger').catch(() => null),
    fetchJson('/api/ops/reactive-rules').catch(() => null),
    fetchJson('/api/ops/compiled-skills').catch(() => null),
    fetchJson('/api/ops/local-models').catch(() => null),
    fetchJson('/api/ops/wag-identities').catch(() => null),
    fetchJson('/api/ops/code-audit/latest').catch(() => null),
    fetchJson('/api/ops/system-health').catch(() => null),
  ]);

  const presets = facRes?.presets || {};
  const activePreset = facRes?.activeSelection?.presetId || facRes?.defaultPresetId || 'self-hosted';
  const escrows = escrowRes?.escrows || [];
  const refusals = refusalsRes?.refusals || [];
  const evalReport = evalRes?.report || null;
  const recentEvents = recentRes?.events || [];
  const traceSessions = tracesRes?.sessions || [];
  const latestSession = traceSessions[traceSessions.length - 1] || null;
  const costSummary = costRes?.report?.summary || null;
  const reactiveRuleSets = reactiveRes?.ruleSets || [];
  const reactiveSavings = reactiveRes?.finOpsSavings || { savedLlmCalls: 0, estimatedReactiveSavingsUsd: 0 };
  const compiledSkills = compiledRes?.candidates || [];
  const localModels = localModelsRes?.manager || null;
  const wagState = wagRes?.wag || null;
  const codeAuditState = codeAuditRes?.audit || null;
  const sysHealth = sysHealthRes?.health || null;

  const presetList = Array.isArray(presets) ? presets : Object.values(presets);

  container.innerHTML = `
    <div style="display:flex;flex-direction:column;gap:12px;">
      <!-- 0. Self-Healing System Health Strip (Phase 25.4) -->
      <div style="padding:8px 10px;border:1px solid var(--color-border);border-radius:8px;display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px;font-size:11px;" data-panel-section="system-health-strip">
        <div>
          <strong>System Health</strong> ·
          Node <code>${escapeHtml(sysHealth?.nodeVersion || 'local')}</code> ·
          RSS <strong>${escapeHtml(String(sysHealth?.rssMb ?? '—'))} MB</strong> ·
          SQLite WAL <strong>${escapeHtml(String(sysHealth?.sqliteWalBytes ?? 0))} B</strong> ·
          Pending Doctor Fixes <strong>${escapeHtml(String(sysHealth?.pendingDoctorFixes ?? 0))}</strong>
        </div>
        <div style="color:var(--color-text-soft);">
          <code>agent-os doctor --fix</code> · <code>agent-os memory compact</code>
        </div>
      </div>

      <!-- 1. Compliance & Policy-as-Code Cockpit -->
      <div style="padding:10px;border:1px solid var(--color-border);border-radius:8px;" data-panel-section="compliance-cockpit">
        <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px;">
          <div>
            <strong>Compliance &amp; Policy-as-Code Cockpit</strong>
            <div style="font-size:11px;color:var(--color-text-soft);">1-click EU AI Act / ISO 27001 / SOC 2 Evidence Pack export, offline pack verification &amp; live PolicyRuleSet tester</div>
          </div>
          <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;">
            <select id="cp-compliance-framework" style="font-size:11px;padding:3px 6px;">
              <option value="all">All Frameworks</option>
              <option value="eu-ai-act">EU AI Act (Art. 9/12/14)</option>
              <option value="iso-27001">ISO 27001</option>
              <option value="soc2">SOC 2</option>
            </select>
            <button type="button" class="btn btn-primary btn-sm" id="cp-btn-export-compliance">Export Evidence Pack</button>
            <button type="button" class="btn btn-secondary btn-sm" id="cp-btn-verify-compliance">Verify Latest Pack</button>
          </div>
        </div>
        <form id="cp-policy-test-form" style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-top:6px;">
          <input type="text" name="action" value="pay-x402" placeholder="Action (e.g. pay-x402)" style="width:120px;font-size:11px;padding:4px 6px;" />
          <input type="text" name="resource" value="https://api.example.com/v1" placeholder="Resource" style="flex:1;min-width:160px;font-size:11px;padding:4px 6px;" />
          <input type="number" name="amountUsd" value="15" step="1" min="0" style="width:80px;font-size:11px;padding:4px 6px;" title="Amount USD" />
          <button type="submit" class="btn btn-secondary btn-sm">Evaluate PolicyRuleSet</button>
        </form>
        <div id="cp-compliance-output" role="status" style="font-size:11px;color:var(--color-text-soft);margin-top:6px;"></div>
      </div>

      <!-- 2. Escrow & Pluggable x402 Facilitator Console (PLL-Ready) -->
      <div style="padding:10px;border:1px solid var(--color-border);border-radius:8px;" data-panel-section="escrow-facilitator-console">
        <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px;">
          <div>
            <strong>Escrow &amp; x402 Facilitator Console (PLL-Ready — Zero Custom Smart Contracts)</strong>
            <div style="font-size:11px;color:var(--color-text-soft);">Active facilitator: <code>${escapeHtml(activePreset)}</code> · Escrows tracked: <strong>${escrows.length}</strong></div>
          </div>
          <select id="cp-facilitator-preset-select" style="font-size:11px;padding:3px 6px;">
            ${presetList
              .map((p) => {
                const id = p.id || p.presetId || '';
                const label = p.label || id;
                return `<option value="${escapeHtml(id)}" ${id === activePreset ? 'selected' : ''}>${escapeHtml(label)} (${escapeHtml(p.trustTier || 'community')})</option>`;
              })
              .join('')}
          </select>
        </div>
        <div id="cp-facilitator-meta" style="font-size:11px;color:var(--color-text-soft);margin-bottom:6px;">
          ${presetList
            .filter((p) => p.baseUrl)
            .map(
              (p) =>
                `<span style="margin-right:10px;"><strong>${escapeHtml(p.id || '')}:</strong> <a href="${escapeHtml(p.baseUrl)}/supported" target="_blank" rel="noopener noreferrer">/supported</a> · <a href="${escapeHtml(p.baseUrl)}/transactions.json" target="_blank" rel="noopener noreferrer">/transactions.json</a></span>`,
            )
            .join('')}
        </div>
        ${
          escrows.length === 0
            ? '<div style="font-size:11px;color:var(--color-text-soft);">No active VerifierGatedEscrowEngine records yet. Create an escrow via <code>POST /api/escrow/create</code> or governed x402 task checkout.</div>'
            : escrows
                .slice(0, 5)
                .map(
                  (e) => `
            <div style="font-size:11px;padding:5px 0;border-top:1px solid var(--color-border);display:flex;justify-content:space-between;gap:8px;">
              <span><strong>${escapeHtml(e.escrowId)}</strong> · ${escapeHtml(e.state || e.status || '')} · ${escapeHtml(e.asset || 'CCD')} ${escapeHtml(String(e.amount ?? ''))}</span>
              <span style="color:var(--color-text-soft);font-family:monospace;">memo: a0e5…${escapeHtml(String(e.escrowId || '').slice(-6))}</span>
            </div>`,
                )
                .join('')
        }
      </div>

      <!-- 3. Eval Replay Lab & OS/Browser Sandbox Refusal Timeline -->
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;" data-panel-section="eval-and-sandbox-timeline">
        <div style="padding:10px;border:1px solid var(--color-border);border-radius:8px;">
          <strong style="display:block;margin-bottom:6px;">Eval Replay Matrix (.agent-os-eval.json)</strong>
          ${
            evalReport
              ? `<pre style="font-size:10px;max-height:140px;overflow:auto;margin:0;white-space:pre-wrap;">${escapeHtml(JSON.stringify(evalReport, null, 2).slice(0, 900))}</pre>`
              : '<div style="font-size:11px;color:var(--color-text-soft);">No <code>.agent-os-eval.json</code> replay report found in active workspace yet. Run <code>agent-os eval replay</code> to compare models deterministically.</div>'
          }
        </div>
        <div style="padding:10px;border:1px solid var(--color-border);border-radius:8px;">
          <strong style="display:block;margin-bottom:6px;">OS &amp; Browser Sandbox Refusals (${refusals.length}) · Live SSE (${recentEvents.length})</strong>
          ${
            refusals.length === 0
              ? '<div style="font-size:11px;color:var(--color-text-soft);">No capability refusals recorded in this session.</div>'
              : refusals
                  .slice(0, 5)
                  .map(
                    (r) => `
              <div style="font-size:11px;padding:4px 0;border-top:1px solid var(--color-border);">
                <span class="badge badge-danger">${escapeHtml(r.reasonCode)}</span>
                <strong>${escapeHtml(r.action)}</strong> — ${escapeHtml(String(r.reason || '').slice(0, 90))}
              </div>`,
                  )
                  .join('')
          }
        </div>
      </div>

      <!-- 4. Time-Travel Trace Debugger Waterfall & Unified FinOps Cost Ledger (Phase 19 / AO-19A) -->
      <div style="padding:10px;border:1px solid var(--color-border);border-radius:8px;" data-panel-section="time-travel-cost-ledger">
        <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px;">
          <div>
            <strong>Time-Travel Trace Waterfall &amp; Unified FinOps Cost Ledger</strong>
            <div style="font-size:11px;color:var(--color-text-soft);">
              Sessions: <strong>${traceSessions.length}</strong> ·
              USD Spend: <strong>$${escapeHtml(Number(costSummary?.totalUsdCost || 0).toFixed(4))}</strong> ·
              CCD Atomic: <code>${escapeHtml(String(costSummary?.totalCcdAtomicCost || '0'))}</code> ·
              Sponsored Saved: <strong>$${escapeHtml(Number(costSummary?.totalSponsoredSavingsUsd || 0).toFixed(4))}</strong>
            </div>
          </div>
          <div style="display:flex;gap:6px;">
            <button type="button" class="btn btn-secondary btn-sm" id="cp-btn-export-cost-json">Export Ledger JSON</button>
            <button type="button" class="btn btn-secondary btn-sm" id="cp-btn-export-cost-csv">Export Ledger CSV</button>
          </div>
        </div>
        ${
          !latestSession || !(latestSession.frames || []).length
            ? '<div style="font-size:11px;color:var(--color-text-soft);">No trace waterfall frames recorded yet. Execute a pipeline action to inspect steps and Fork &amp; Replay from Step N.</div>'
            : latestSession.frames
                .slice(-6)
                .map(
                  (f) => `
            <div style="font-size:11px;padding:5px 0;border-top:1px solid var(--color-border);display:flex;justify-content:space-between;align-items:center;gap:8px;">
              <span>
                <span class="badge ${f.status === 'allowed' ? 'badge-info' : 'badge-danger'}">#${escapeHtml(String(f.stepIndex))} ${escapeHtml(f.status)}</span>
                <strong>${escapeHtml(f.action)}</strong> (${escapeHtml(f.stage)}) · ${escapeHtml(String(f.durationMs))}ms
              </span>
              <button type="button" class="btn btn-secondary btn-sm cp-btn-fork-step" data-session="${escapeHtml(latestSession.sessionId)}" data-step="${escapeHtml(String(f.stepIndex))}">Fork &amp; Replay Step ${escapeHtml(String(f.stepIndex))}</button>
            </div>`,
                )
                .join('')
        }
        <div id="cp-trace-fork-output" role="status" style="font-size:11px;color:var(--color-text-soft);margin-top:6px;"></div>
      </div>

      <!-- 5. Phase 21 Reactive Control, Compiled Skills & Local Model Services (AO-21E) -->
      <div style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;" data-panel-section="phase21-reactive-and-models">
        <div style="padding:10px;border:1px solid var(--color-border);border-radius:8px;">
          <strong style="display:block;margin-bottom:4px;">Zero-Token Reactive Rules (${reactiveRuleSets.length})</strong>
          <div style="font-size:11px;color:var(--color-text-soft);margin-bottom:6px;">
            Saved LLM calls: <strong>${escapeHtml(String(reactiveSavings.savedLlmCalls ?? 0))}</strong> ·
            Est. saved: <strong>$${escapeHtml(Number(reactiveSavings.estimatedReactiveSavingsUsd || 0).toFixed(4))}</strong>
          </div>
          ${
            reactiveRuleSets.length === 0
              ? '<div style="font-size:11px;color:var(--color-text-soft);">No reactive rule sets loaded.</div>'
              : reactiveRuleSets
                  .slice(0, 4)
                  .map(
                    (rs) => `
              <div style="font-size:11px;padding:4px 0;border-top:1px solid var(--color-border);">
                <code>${escapeHtml(rs.ruleSetId)}</code> · ${escapeHtml(String(rs.ruleCount))} rules · <code>${escapeHtml(String(rs.digestSha256 || '').slice(0, 10))}…</code>
              </div>`,
                  )
                  .join('')
          }
        </div>
        <div style="padding:10px;border:1px solid var(--color-border);border-radius:8px;">
          <strong style="display:block;margin-bottom:4px;">Compiled Skills &amp; Fixtures (${compiledSkills.length})</strong>
          <div style="font-size:11px;color:var(--color-text-soft);margin-bottom:6px;">
            Test-Before-Admit gate · requires explicit operator approval
          </div>
          ${
            compiledSkills.length === 0
              ? '<div style="font-size:11px;color:var(--color-text-soft);">No pending compiled skill candidates yet.</div>'
              : compiledSkills
                  .slice(0, 4)
                  .map(
                    (c) => `
              <div style="font-size:11px;padding:4px 0;border-top:1px solid var(--color-border);">
                <strong>${escapeHtml(c.slug)}</strong> <span class="badge badge-info">${escapeHtml(c.status)}</span> (${escapeHtml(String(c.fixtureCount))} fixtures)
              </div>`,
                  )
                  .join('')
          }
        </div>
        <div style="padding:10px;border:1px solid var(--color-border);border-radius:8px;">
          <strong style="display:block;margin-bottom:4px;">Local Model Services (Loopback Guarded)</strong>
          <div style="font-size:11px;color:var(--color-text-soft);margin-bottom:6px;">
            VRAM: <strong>${escapeHtml(String(localModels?.allocatedVramMb ?? 0))}/${escapeHtml(String(localModels?.maxVramMb ?? 12288))} MB</strong> ·
            Running: <strong>${escapeHtml(String(localModels?.runningCount ?? 0))}</strong>
          </div>
          ${
            !localModels || !Array.isArray(localModels.services) || localModels.services.length === 0
              ? '<div style="font-size:11px;color:var(--color-text-soft);">Run <code>agent-os models status</code> to probe local runtimes.</div>'
              : localModels.services
                  .slice(0, 4)
                  .map(
                    (svc) => `
              <div style="font-size:11px;padding:4px 0;border-top:1px solid var(--color-border);display:flex;justify-content:space-between;gap:6px;">
                <span><code>${escapeHtml(svc.id)}</code></span>
                <span class="badge ${svc.state === 'running' ? 'badge-success' : 'badge-info'}">${escapeHtml(svc.state)}</span>
              </div>`,
                  )
                  .join('')
          }
        </div>
      </div>

      <!-- 6. WAG Workload Identities & Deterministic Multi-Pass Code Audit (Phase 23) -->
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;" data-panel-section="wag-and-code-audit">
        <div style="padding:10px;border:1px solid var(--color-border);border-radius:8px;">
          <strong style="display:block;margin-bottom:4px;">WAG Workload Identity Federation (IETF / MCP)</strong>
          <div style="font-size:11px;color:var(--color-text-soft);margin-bottom:6px;">
            Profile: <code>${escapeHtml(wagState?.profile || 'urn:ietf:params:oauth:grant-profile:wag')}</code> ·
            Trusted Issuers: <strong>${escapeHtml(String((wagState?.trustedIssuers || []).length))}</strong> ·
            Replay Blocks: <strong>${escapeHtml(String(wagState?.replayBlocks ?? 0))}</strong>
          </div>
          <div style="font-size:11px;color:var(--color-text-soft);">
            Non-custodial guard: <code>${escapeHtml(wagState?.nonCustodialGuard || 'WAG_CANNOT_REPLACE_HUMAN_RECEIPT')}</code> ·
            Verify remote servers with <code>agent-os doctor --wag &lt;url&gt;</code>.
          </div>
        </div>
        <div style="padding:10px;border:1px solid var(--color-border);border-radius:8px;">
          <strong style="display:block;margin-bottom:4px;">Multi-Pass Security Code Audit &amp; PayOnce VoP</strong>
          <div style="font-size:11px;color:var(--color-text-soft);margin-bottom:6px;">
            Units Planned: <strong>${escapeHtml(String(codeAuditState?.unitCount ?? 0))}</strong> ·
            Threat Model: <strong>${codeAuditState?.threatModelPresent ? 'THREAT_MODEL.md loaded' : 'missing'}</strong> ·
            Sandbox: <code>${escapeHtml(codeAuditState?.sandboxMode || 'read-only-no-egress')}</code>
          </div>
          <div style="font-size:11px;color:var(--color-text-soft);">
            Run <code>agent-os audit code --diff main</code> · Non-custodial PayOnce VoP &amp; <code>payable_registry_v3</code> (&lt;10115,0&gt; / &lt;13172,0&gt;) routes active at <code>/api/ops/payonce/*</code>.
          </div>
        </div>
      </div>

      <!-- 7. Concordium Smart Contract Static Auditor & 100x100 Century Roster (Phase 24) -->
      <div style="padding:10px;border:1px solid var(--color-border);border-radius:8px;" data-panel-section="concordium-contract-auditor">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px;">
          <strong>Concordium Smart Contract Static Auditor (CCD-SC-001..008) &amp; Century Roster</strong>
          <span class="badge badge-info">PLL Core Escrow · Zero Custodial Keys</span>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
          <input type="text" id="cp-ccd-contract-path" placeholder="Workspace-relative .rs path (e.g. contracts/token/src/lib.rs)" style="flex:1;min-width:220px;font-size:11px;padding:4px 8px;" />
          <button type="button" class="btn btn-secondary btn-sm" id="cp-btn-audit-ccd-contract">Audit .rs Contract</button>
        </div>
        <div id="cp-ccd-audit-output" style="font-size:11px;color:var(--color-text-soft);margin-top:6px;">
          Run <code>agent-os concordium contract init|audit|verify-abi</code> or <code>agent-os roster audit</code>.
        </div>
      </div>

      <!-- 8. Policy-as-Code Impact Simulator & Risk-Tiered Approval Router (Phase 25.0) -->
      <div style="padding:10px;border:1px solid var(--color-border);border-radius:8px;" data-panel-section="policy-impact-simulator">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px;">
          <strong>Policy-as-Code Impact Simulator &amp; Approval Router</strong>
          <span class="badge badge-info">Offline Replay · Zero Auto-Bypass</span>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
          <input type="number" id="cp-sim-max-usd" value="25" min="1" step="1" style="width:90px;font-size:11px;padding:4px 8px;" aria-label="Candidate USD Spend Cap" />
          <button type="button" class="btn btn-secondary btn-sm" id="cp-btn-policy-simulate">Simulate Candidate Cap vs Baseline ($50)</button>
        </div>
        <div id="cp-policy-sim-output" style="font-size:11px;color:var(--color-text-soft);margin-top:6px;">
          Replays workspace traces + adversarial fixtures offline via <code>POST /api/ops/policy/simulate</code> or <code>agent-os policy simulate</code>.
        </div>
      </div>
    </div>
  `;

  let lastExportedPack = null;
  const outEl = container.querySelector('#cp-compliance-output');

  container.querySelector('#cp-btn-export-compliance')?.addEventListener('click', async () => {
    const fw = container.querySelector('#cp-compliance-framework')?.value || 'all';
    try {
      const res = await fetchJson(`/api/compliance/export?framework=${encodeURIComponent(fw)}`);
      lastExportedPack = res?.pack || null;
      if (lastExportedPack) {
        safeDownloadJson(`agent-os-compliance-${fw}.json`, lastExportedPack);
        if (outEl) {
          outEl.textContent = `Exported ${fw} Evidence Pack (${lastExportedPack.summary?.evidencedControls ?? 0}/${lastExportedPack.summary?.totalControls ?? 0} controls evidenced, sha256: ${String(lastExportedPack.packSha256 || '').slice(0, 12)}…).`;
        }
      }
    } catch (err) {
      showAlert(`Compliance export failed: ${err.message}`, 'error');
    }
  });

  container.querySelector('#cp-btn-verify-compliance')?.addEventListener('click', async () => {
    try {
      const packToVerify =
        lastExportedPack || (await fetchJson('/api/compliance/export?framework=all'))?.pack;
      const vRes = await fetchJson('/api/compliance/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pack: packToVerify }),
      });
      if (outEl) {
        outEl.textContent = vRes?.valid
          ? `Offline Compliance Pack VALID (${vRes.evidencedControls}/${vRes.totalControls} controls evidenced, 0 PII/secret leaks).`
          : `Compliance Pack INVALID: ${(vRes?.errors || []).join('; ')}`;
      }
    } catch (err) {
      showAlert(`Compliance verify failed: ${err.message}`, 'error');
    }
  });

  container.querySelector('#cp-policy-test-form')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const fd = new FormData(ev.target);
    const action = String(fd.get('action') || 'pay-x402');
    const resource = String(fd.get('resource') || 'https://api.example.com');
    const amountUsd = Number(fd.get('amountUsd') || 0);
    try {
      const res = await fetchJson('/api/compliance/policy/evaluate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ruleSet: {
            version: 1,
            name: 'panel-interactive-policy',
            defaultEffect: 'allow',
            rules: [
              {
                id: 'cap-50-usd',
                effect: 'deny',
                actions: ['pay-x402'],
                maxAmountUsd: 50,
                description: 'Payments over $50 require explicit policy override.',
              },
            ],
          },
          context: {
            agentId: 'panel-policy-tester',
            action,
            resource,
            amountUsd,
          },
        }),
      });
      const evResult = res?.evaluation;
      if (outEl && evResult) {
        outEl.textContent = `Policy result: ${evResult.allowed ? 'ALLOWED' : 'DENIED'} — ${evResult.reason}`;
      }
    } catch (err) {
      if (outEl) outEl.textContent = `Policy evaluate error: ${err.message}`;
    }
  });

  container.querySelector('#cp-btn-audit-ccd-contract')?.addEventListener('click', async () => {
    const pathEl = container.querySelector('#cp-ccd-contract-path');
    const outEl = container.querySelector('#cp-ccd-audit-output');
    const relativePath = pathEl?.value?.trim() || '';
    if (!relativePath) {
      if (outEl) outEl.textContent = 'Enter a workspace-relative .rs path to run Concordium static security audit.';
      return;
    }
    try {
      const res = await fetchJson('/api/ops/concordium-contract/audit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ relativePath }),
      });
      if (res?.ok && res.report) {
        const s = res.report.summary;
        if (outEl) {
          outEl.textContent = `${s.passed ? 'PASS' : 'FINDINGS'} — critical=${s.critical}, high=${s.high}, medium=${s.medium} (sha256: ${String(res.report.auditSha256 || '').slice(0, 12)}…)`;
        }
      } else if (outEl) {
        outEl.textContent = `Audit refused: ${res?.error || 'unknown error'}`;
      }
    } catch (err) {
      if (outEl) outEl.textContent = `Audit error: ${err.message}`;
    }
  });

  container.querySelector('#cp-btn-policy-simulate')?.addEventListener('click', async () => {
    const capUsd = Number(container.querySelector('#cp-sim-max-usd')?.value || 25);
    const simOut = container.querySelector('#cp-policy-sim-output');
    try {
      const basePolicy = {
        version: 1,
        name: 'workspace-baseline',
        defaultEffect: 'deny',
        rules: [
          { id: 'deny-over-50', effect: 'deny', actions: ['pay-x402'], maxAmountUsd: 50 },
          { id: 'deny-no-receipt-crit', effect: 'deny', riskTiers: ['critical'], requireHumanReceipt: true },
          { id: 'allow-signed-x402', effect: 'allow', actions: ['pay-x402'], maxAmountUsd: 50, requireHumanReceipt: true },
        ],
      };
      const candidatePolicy = {
        version: 1,
        name: `workspace-candidate-cap-${capUsd}`,
        defaultEffect: 'deny',
        rules: [
          { id: `deny-over-${capUsd}`, effect: 'deny', actions: ['pay-x402'], maxAmountUsd: capUsd },
          { id: 'deny-no-receipt-crit', effect: 'deny', riskTiers: ['critical'], requireHumanReceipt: true },
          { id: 'allow-signed-x402', effect: 'allow', actions: ['pay-x402'], maxAmountUsd: capUsd, requireHumanReceipt: true },
        ],
      };
      const res = await fetchJson('/api/ops/policy/simulate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          baselinePolicy: basePolicy,
          candidatePolicy,
          includeAttacks: true,
          traceEvents: [
            { id: 'tr-1', action: 'pay-x402', domain: 'commerce', riskTier: 'medium', amountUsd: 15, hasHumanReceipt: true },
            { id: 'tr-2', action: 'pay-x402', domain: 'commerce', riskTier: 'medium', amountUsd: 40, hasHumanReceipt: true },
          ],
        }),
      });
      if (res?.ok && res.report && simOut) {
        const r = res.report;
        simOut.textContent = `Verdict: ${r.verdict} — evaluated=${r.totalEventsEvaluated}, newlyBlocked=${r.newlyBlocked.length}, newlyAllowed=${r.newlyAllowed.length}, regressions=${r.securityRegressions.length} (sha256: ${String(r.simulationSha256 || '').slice(0, 12)}…)`;
      } else if (simOut) {
        simOut.textContent = `Simulation refused: ${res?.code || ''} ${res?.error || 'unknown error'}`;
      }
    } catch (err) {
      if (simOut) simOut.textContent = `Simulation error: ${err.message}`;
    }
  });

  const forkOutEl = container.querySelector('#cp-trace-fork-output');
  container.querySelector('#cp-btn-export-cost-json')?.addEventListener('click', async () => {
    try {
      const res = await fetchJson('/api/ops/cost-ledger?format=json');
      if (res?.report) {
        safeDownloadJson('agent-os-cost-ledger.json', res.report);
        if (forkOutEl) forkOutEl.textContent = `Exported Cost Ledger JSON (${res.report.summary?.totalEntries ?? 0} entries, sha256: ${String(res.report.reportSha256 || '').slice(0, 12)}…).`;
      }
    } catch (err) {
      showAlert(`Cost ledger export failed: ${err.message}`, 'error');
    }
  });

  container.querySelector('#cp-btn-export-cost-csv')?.addEventListener('click', async () => {
    try {
      const resp = await fetch('/api/ops/cost-ledger?format=csv');
      const csvText = await resp.text();
      const blob = new Blob([csvText], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'agent-os-cost-ledger.csv';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      if (forkOutEl) forkOutEl.textContent = 'Exported Unified FinOps Cost Ledger CSV.';
    } catch (err) {
      showAlert(`CSV export failed: ${err.message}`, 'error');
    }
  });

  container.querySelectorAll('.cp-btn-fork-step').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const sessionId = btn.getAttribute('data-session');
      const stepIndex = Number(btn.getAttribute('data-step'));
      if (!sessionId || !Number.isInteger(stepIndex)) return;
      try {
        const res = await fetchJson('/api/ops/traces/fork', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId, stepIndex, targetMode: 'eval-fixture' }),
        });
        if (res?.ok && res.fork) {
          safeDownloadJson(`trace-fork-step-${stepIndex}.agent-os-eval.json`, res.fork.evalFixture);
          if (forkOutEl) {
            forkOutEl.textContent = `Forked "${sessionId}" at Step ${stepIndex} (${res.fork.preservedFrames.length} frames kept, ${res.fork.droppedFrameCount} dropped) -> exported .agent-os-eval.json fixture.`;
          }
        }
      } catch (err) {
        showAlert(`Fork & Replay failed: ${err.message}`, 'error');
      }
    });
  });
}

function initControlPlaneLive() {
  const pairBtn = document.getElementById('btn-pair-phone-qr');
  if (pairBtn && !pairBtn.dataset.pairBound) {
    pairBtn.dataset.pairBound = '1';
    pairBtn.addEventListener('click', () => {
      void openPairPhoneModal();
    });
  }
  startPanelLiveSse();
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initControlPlaneLive);
  } else {
    initControlPlaneLive();
  }
}
