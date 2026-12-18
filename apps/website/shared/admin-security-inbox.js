// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Shared Platform Admin Security Inbox Component (PR B).
 * Mounted in both `/services/` (Seller Studio) and `/marketplace/`.
 *
 * Non-negotiable UX & security guarantees:
 *  - Hidden completely unless verified `isPlatformAdmin === true`.
 *  - Uses `authorizedFetch` backed by the verified fixed mainnet admin session.
 *  - Separates case workflow (`Acknowledge`, `Investigate`, `Preservation Hold`, `Resolve`)
 *    from publisher moderation (`Inspect Impact` / deliberate wallet-signed Suspend & Reinstate).
 *  - Explicitly warns that resolving an inbox case NEVER lifts a publisher suspension.
 */

function escapeHtml(raw) {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatUtc(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC');
}

export function createAdminSecurityInboxController(options) {
  const { mountEl, lobbyOrigin, authorizedFetch, onStatus } = options;
  let isAdmin = false;
  let isOpen = false;
  let statusFilter = 'open';
  let lastData = { alerts: [], openCount: 0, deliveryHealth: null };
  let impactPreviewHtml = '';
  let loading = false;

  function setStatus(msg) {
    if (typeof onStatus === 'function') onStatus(msg);
  }

  function render() {
    if (!mountEl) return;
    if (!isAdmin) {
      mountEl.hidden = true;
      mountEl.innerHTML = '';
      return;
    }
    mountEl.hidden = false;

    const openCount = Number(lastData.openCount || 0);
    const dh = lastData.deliveryHealth || null;
    const backlogCount = dh ? Number(dh.pendingCount || 0) + Number(dh.retryingCount || 0) : 0;
    const deadLetterCount = dh ? Number(dh.deadLetterCount || 0) : 0;

    const severityStyle = (sev) => {
      if (sev === 'critical') return 'background:rgba(239,68,68,0.18);border-color:rgba(248,113,113,0.55);color:#fecaca;';
      if (sev === 'high') return 'background:rgba(245,158,11,0.16);border-color:rgba(251,191,36,0.5);color:#fde68a;';
      return 'background:rgba(56,189,248,0.14);border-color:rgba(56,189,248,0.45);color:#bae6fd;';
    };

    const healthBadge =
      deadLetterCount > 0
        ? `<span class="svc-badge" style="background:rgba(239,68,68,0.18);border-color:rgba(248,113,113,0.5);color:#fecaca;">Delivery Dead-Letter: ${deadLetterCount}</span>`
        : backlogCount > 0
          ? `<span class="svc-badge" style="background:rgba(245,158,11,0.16);border-color:rgba(251,191,36,0.45);color:#fde68a;">Delivery Queue: ${backlogCount} pending</span>`
          : `<span class="svc-badge ccd">Delivery Queue: Healthy</span>`;

    const alertsHtml =
      (lastData.alerts || []).length === 0
        ? `<div style="padding:14px;border-radius:10px;background:rgba(4,10,24,0.75);border:1px solid rgba(148,163,184,0.18);font-size:12.5px;color:#94a3b8;">No security alert cases match filter <code>${escapeHtml(statusFilter)}</code>.</div>`
        : lastData.alerts
            .map((c) => {
              const actorLabel = escapeHtml(c.verifiedActorMasked || 'unattributed');
              const canImpact = Boolean(c.verifiedActorKey && c.verifiedNetwork);
              const holdBadge = c.preservationHold
                ? `<span class="svc-badge" style="background:rgba(168,85,247,0.18);border-color:rgba(192,132,252,0.5);color:#e9d5ff;">Preservation Hold</span>`
                : '';
              return `
                <div style="padding:14px;border-radius:12px;background:rgba(4,10,24,0.88);border:1px solid rgba(0,229,212,0.22);display:flex;flex-direction:column;gap:8px;">
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                    <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                      <span class="svc-badge" style="${severityStyle(c.severity)}">${escapeHtml(String(c.severity || '').toUpperCase())}</span>
                      <span class="svc-badge">${escapeHtml(c.ruleId)}</span>
                      <span class="svc-badge">${escapeHtml(c.status)}</span>
                      ${holdBadge}
                      <strong style="font-size:13px;color:#e2e8f0;">${escapeHtml(c.caseId)}</strong>
                    </div>
                    <span style="font-size:11.5px;color:#94a3b8;">Count: <strong style="color:#e2e8f0;">${Number(c.eventCount || 0)}</strong> · Targets: <strong style="color:#e2e8f0;">${Number(c.affectedTargetCount || 0)}</strong></span>
                  </div>
                  <div style="font-size:12px;color:#cbd5e1;line-height:1.5;">
                    Actor: <code>${actorLabel}</code> · Confidence: <code>${escapeHtml(c.evidenceConfidence)}</code> · Reason: <code>${escapeHtml(c.latestReasonCode)}</code><br/>
                    First seen: <span>${escapeHtml(formatUtc(c.firstSeenAt))}</span> · Last seen: <span>${escapeHtml(formatUtc(c.lastSeenAt))}</span>
                    ${c.ownerDid ? ` · Owner: <code>${escapeHtml(c.ownerDid)}</code>` : ''}
                    ${c.preservationHold && c.holdReviewAt ? `<br/>Hold review: <span>${escapeHtml(formatUtc(c.holdReviewAt))}</span> (${escapeHtml(c.holdReleaseCriteria || '')})` : ''}
                  </div>
                  <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;padding-top:4px;border-top:1px solid rgba(148,163,184,0.14);">
                    <button type="button" class="mkt-btn secondary sm" data-inbox-action="acknowledge" data-case-id="${escapeHtml(c.caseId)}">Acknowledge</button>
                    <button type="button" class="mkt-btn secondary sm" data-inbox-action="investigate" data-case-id="${escapeHtml(c.caseId)}">Investigate</button>
                    <button type="button" class="mkt-btn secondary sm" data-inbox-action="${c.preservationHold ? 'hold_release' : 'hold_set'}" data-case-id="${escapeHtml(c.caseId)}">${c.preservationHold ? 'Release Hold' : 'Preservation Hold'}</button>
                    <button type="button" class="mkt-btn secondary sm" data-inbox-action="resolve" data-case-id="${escapeHtml(c.caseId)}" title="Closes inbox case only — never lifts a publisher suspension">Resolve Case</button>
                    ${canImpact ? `<button type="button" class="mkt-btn sm" data-inbox-impact="${escapeHtml(c.verifiedActorKey)}">Inspect Impact (Suspend / Reinstate)</button>` : ''}
                  </div>
                </div>
              `;
            })
            .join('');

    mountEl.innerHTML = `
      <div id="admin-security-inbox" style="margin:0 0 16px 0;padding:14px 16px;border-radius:14px;background:rgba(7,15,32,0.92);border:1px solid rgba(0,229,212,0.34);">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <strong style="font-size:13.5px;color:#a5f3fc;">★ Admin Security Inbox</strong>
            <span class="svc-badge" style="${openCount > 0 ? 'background:rgba(245,158,11,0.18);border-color:rgba(251,191,36,0.5);color:#fde68a;' : ''}">${openCount} Open Alert${openCount === 1 ? '' : 's'}</span>
            ${healthBadge}
          </div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <button type="button" class="mkt-btn secondary sm" id="btn-admin-inbox-refresh">${loading ? 'Refreshing…' : 'Refresh'}</button>
            <button type="button" class="mkt-btn sm" id="btn-admin-inbox-toggle">${isOpen ? 'Hide Inbox' : 'Open Inbox'}</button>
          </div>
        </div>
        ${
          isOpen
            ? `
          <div style="margin-top:12px;padding-top:12px;border-top:1px solid rgba(148,163,184,0.18);display:flex;flex-direction:column;gap:10px;">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px;color:#94a3b8;">
              <span>Alerts trigger human review only — no rule automatically suspends a seller, and resolving a case never lifts an active suspension.</span>
              <div style="display:flex;gap:6px;flex-wrap:wrap;">
                ${['open', 'acknowledged', 'investigating', 'resolved', 'all']
                  .map(
                    (f) =>
                      `<button type="button" class="mkt-btn secondary sm" data-inbox-filter="${f}" style="${statusFilter === f ? 'border-color:#00e5d4;color:#a5f3fc;' : ''}">${f}</button>`,
                  )
                  .join('')}
              </div>
            </div>
            <div style="display:flex;flex-direction:column;gap:10px;">${alertsHtml}</div>
            ${impactPreviewHtml}
          </div>
        `
            : ''
        }
      </div>
    `;

    mountEl.querySelector('#btn-admin-inbox-toggle')?.addEventListener('click', () => {
      isOpen = !isOpen;
      render();
      if (isOpen) void refresh(false);
    });
    mountEl.querySelector('#btn-admin-inbox-refresh')?.addEventListener('click', () => {
      void refresh(true);
    });
    mountEl.querySelectorAll('[data-inbox-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        statusFilter = btn.getAttribute('data-inbox-filter') || 'open';
        void refresh(false);
      });
    });
    mountEl.querySelectorAll('[data-inbox-action]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const action = btn.getAttribute('data-inbox-action');
        const caseId = btn.getAttribute('data-case-id');
        if (!action || !caseId) return;
        await runCaseAction(caseId, action);
      });
    });
    mountEl.querySelectorAll('[data-inbox-impact]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const actorKey = btn.getAttribute('data-inbox-impact');
        if (!actorKey) return;
        await previewImpact(actorKey);
      });
    });
  }

  async function refresh(interactive = false) {
    if (!isAdmin) return;
    loading = true;
    render();
    try {
      const qs = statusFilter && statusFilter !== 'all' ? `?status=${encodeURIComponent(statusFilter)}` : '';
      const res = await authorizedFetch(`${lobbyOrigin}/api/v1/marketplace/admin/alerts${qs}`, {}, null, interactive);
      const data = await res.json().catch(() => ({}));
      if (res.ok && data?.ok) {
        lastData = data;
      } else {
        setStatus(`Security inbox refresh failed: ${data?.error || `HTTP ${res.status}`}`);
      }
    } catch (err) {
      setStatus(`Security inbox refresh failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      loading = false;
      render();
    }
  }

  async function runCaseAction(caseId, action) {
    let endpoint = `${lobbyOrigin}/api/v1/marketplace/admin/alerts/${encodeURIComponent(caseId)}/`;
    let payload = {};
    if (action === 'acknowledge') {
      endpoint += 'acknowledge';
    } else if (action === 'investigate') {
      endpoint += 'investigate';
    } else if (action === 'resolve') {
      if (!window.confirm(`Resolve alert case "${caseId}"? This closes the inbox case only and does NOT lift any publisher suspension.`)) {
        return;
      }
      endpoint += 'resolve';
      payload = { resolutionCode: 'ADMIN_REVIEWED' };
    } else if (action === 'hold_set') {
      const criteria = window.prompt('Enter preservation hold release criteria (required):', 'Retain pending incident review');
      if (!criteria || !criteria.trim()) return;
      const reviewAt = new Date(Date.now() + 30 * 24 * 60 * 60_000).toISOString();
      endpoint += 'hold';
      payload = { active: true, reviewAt, releaseCriteria: criteria.trim() };
    } else if (action === 'hold_release') {
      if (!window.confirm(`Release preservation hold on "${caseId}"?`)) return;
      endpoint += 'hold';
      payload = { active: false };
    } else {
      return;
    }

    try {
      const res = await authorizedFetch(
        endpoint,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        },
        null,
        true,
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error || `HTTP ${res.status}`);
      }
      setStatus(`✓ Updated security alert ${caseId} (${action}).`);
      await refresh(false);
    } catch (err) {
      setStatus(`Alert action failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function previewImpact(actorKey) {
    // actorKey format: ccd:mainnet:<canonicalAccount> -> targetDid: did:<actorKey>
    const targetDid = actorKey.startsWith('did:') ? actorKey : `did:${actorKey}`;
    try {
      const res = await authorizedFetch(
        `${lobbyOrigin}/api/v1/marketplace/admin/publishers/impact`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ targetDid }),
        },
        null,
        true,
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      const status = data.moderation?.status || 'active';
      const svcCount = Array.isArray(data.impact?.services) ? data.impact.services.length : 0;
      const pkgCount = Array.isArray(data.impact?.packages) ? data.impact.packages.length : 0;
      const ordCount = Number(data.impact?.outstandingOrders || 0);
      impactPreviewHtml = `
        <div style="padding:12px;border-radius:10px;background:rgba(15,23,42,0.92);border:1px solid rgba(56,189,248,0.4);font-size:12px;color:#cbd5e1;">
          <strong>Publisher Impact Preview (${escapeHtml(data.targetDid || targetDid)})</strong><br/>
          Moderation Status: <code>${escapeHtml(status)}</code> (rev ${Number(data.moderation?.revision || 0)}) ·
          Services: <strong>${svcCount}</strong> · Packages: <strong>${pkgCount}</strong> · Outstanding Orders: <strong>${ordCount}</strong><br/>
          <span style="color:#94a3b8;">Deliberate Suspend / Reinstate actions require a fresh Concordium wallet signature bound to this exact revision &amp; case reference.</span>
        </div>
      `;
      render();
    } catch (err) {
      setStatus(`Impact preview failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    setAdmin(nextIsAdmin) {
      const changed = isAdmin !== Boolean(nextIsAdmin);
      isAdmin = Boolean(nextIsAdmin);
      if (!isAdmin) {
        isOpen = false;
        impactPreviewHtml = '';
        lastData = { alerts: [], openCount: 0, deliveryHealth: null };
      }
      render();
      if (isAdmin && changed) {
        void refresh(false);
      }
    },
    refresh,
  };
}
