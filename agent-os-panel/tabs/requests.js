/**
 * Requests Tab — Human approval workflow (promoted from lobby sub-tab).
 * Shows pending requests with Approve/Reject/Defer + decision notes.
 */
import { state, fetchJson, postJson, registerTab, escapeHtml, formatDate, onWsMessage } from '../app.js';

let requests = [];
let unifiedInbox = { items: [], totalPending: 0, countsBySource: {} };
let receiptLedger = [];
let activeSourceFilter = 'all';
let activeLedgerFilter = 'all';
let error = '';
let statusBanner = '';
let refreshVersion = 0;
const pendingWalletDecisions = new Map();

function requestsPath() {
  return state.mode === 'swarm'
    ? '/api/lobby/remote/requests'
    : '/api/v1/agent-lobby/lobbies/local/requests';
}

function renderTermsBlock(r) {
  const terms = (r.terms && typeof r.terms === 'object' && !Array.isArray(r.terms))
    ? r.terms
    : (r.context && typeof r.context === 'object' && !Array.isArray(r.context) && r.context.terms && typeof r.context.terms === 'object' && !Array.isArray(r.context.terms))
      ? r.context.terms
      : null;
  const mandateRef = r.mandate_ref || (r.context && typeof r.context === 'object' ? r.context.mandate_ref : '');
  const termsDigest = r.terms_digest || '';
  if (!terms && !mandateRef && !termsDigest) return '';

  const rows = terms
    ? Object.entries(terms).map(([k, v]) => {
        const val = (v !== null && typeof v === 'object') ? JSON.stringify(v) : String(v);
        return `<tr><td style="padding:3px 8px 3px 0;color:var(--text-muted);vertical-align:top;white-space:nowrap;">${escapeHtml(k)}</td><td style="padding:3px 0;color:var(--text-primary);word-break:break-word;">${escapeHtml(val)}</td></tr>`;
      }).join('')
    : '';

  return `
    <div data-request-terms style="margin-top:8px;padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg-base);font-size:11px;">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px;margin-bottom:${rows ? '6px' : '0'};">
        <strong style="font-size:11px;text-transform:uppercase;letter-spacing:0.03em;color:var(--text-secondary);">Terms to Approve</strong>
        <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;">
          ${mandateRef ? `<span class="badge badge-info" data-mandate-ref="${escapeHtml(mandateRef)}" style="font-size:10px;">Mandate: ${escapeHtml(mandateRef)}</span>` : ''}
          ${termsDigest ? `<code data-terms-digest="${escapeHtml(termsDigest)}" title="${escapeHtml(termsDigest)}" style="font-size:10px;color:var(--text-muted);">sha256:${escapeHtml(termsDigest.slice(0, 12))}…</code>` : ''}
        </div>
      </div>
      ${rows ? `<table style="width:100%;border-collapse:collapse;font-family:var(--mono);font-size:11px;">${rows}</table>` : ''}
    </div>
  `;
}

function renderReceiptSummary(r) {
  const receipt = r.decision_receipt;
  if (!receipt || typeof receipt !== 'object') return '';
  const signerLabel = receipt.signer ? `${receipt.signer.scheme || 'custom'} · ${receipt.signer.id || 'operator'}` : 'signed';
  const digest = receipt.payload_digest ? `${String(receipt.payload_digest).slice(0, 12)}…` : '';
  return `
    <details data-decision-receipt style="margin-top:6px;font-size:11px;">
      <summary style="cursor:pointer;color:var(--color-cyan,#38bdf8);">
        Signed Receipt (${escapeHtml(signerLabel)}${digest ? ` · ${escapeHtml(digest)}` : ''})
      </summary>
      <pre style="margin-top:6px;padding:8px;border:1px solid var(--border);border-radius:4px;background:var(--bg-base);font-size:10px;overflow-x:auto;white-space:pre-wrap;word-break:break-all;">${escapeHtml(JSON.stringify(receipt, null, 2))}</pre>
    </details>
  `;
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
            ${item.metadata?.mandate_ref || item.metadata?.terms_digest ? `<div style="font-size:10px;color:var(--text-muted);margin-top:2px;font-family:var(--mono);">${item.metadata?.mandate_ref ? `mandate:${escapeHtml(item.metadata.mandate_ref)} ` : ''}${item.metadata?.terms_digest ? `sha256:${escapeHtml(String(item.metadata.terms_digest).slice(0, 12))}…` : ''}</div>` : ''}
          </div>
          <div style="display:flex;gap:6px;flex-shrink:0;">
            ${item.source === 'sandbox'
              ? `<button class="btn btn-secondary btn-sm" data-ui-action="click-target" data-ui-target="btn-open-sandbox-diff">Inspect Diff</button>`
              : item.source === 'finops'
                ? `<button class="btn btn-secondary btn-sm" data-ui-action="click-target" data-ui-target="btn-open-ops-cockpit">Open FinOps</button>`
                : `
                  <button class="btn btn-success btn-sm" data-unified-decide="approved" data-source="${escapeHtml(item.source)}" data-source-id="${escapeHtml(item.sourceId)}" data-action-label="${escapeHtml(item.actionLabel || '')}" data-terms-digest="${escapeHtml(item.metadata?.terms_digest || '')}">Approve</button>
                  <button class="btn btn-danger btn-sm" data-unified-decide="rejected" data-source="${escapeHtml(item.source)}" data-source-id="${escapeHtml(item.sourceId)}" data-action-label="${escapeHtml(item.actionLabel || '')}" data-terms-digest="${escapeHtml(item.metadata?.terms_digest || '')}">Reject</button>
                `}
          </div>
        </div>
      `).join('') : '<div style="font-size:12px;color:var(--text-muted);padding:6px 0;">All clear — no pending approvals in this filter.</div>'}
    </div>
  ` : '';

  el.innerHTML = `<div style="padding:12px;">
    ${error ? `<p role="alert">${escapeHtml(error)}</p>` : ''}
    ${statusBanner ? `<div role="status" style="margin-bottom:10px;padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg-surface);font-size:12px;">${statusBanner}</div>` : ''}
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
          ${r.description ? `<div style="font-size:12px;color:var(--text-secondary);margin-top:8px;white-space:pre-wrap;">${escapeHtml(r.description)}</div>` : ''}
          ${renderTermsBlock(r)}
          ${r.context && !r.terms && !(typeof r.context === 'object' && r.context.terms) ? `<div style="font-size:11px;color:var(--text-muted);margin-top:4px;font-family:var(--mono);">${escapeHtml((typeof r.context === 'object' ? Object.entries(r.context).filter(([k]) => k !== 'lobby_id').map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' · ') : String(r.context)))}</div>` : ''}
          ${r.decision_notes ? `<div style="font-size:11px;color:var(--color-cyan,#38bdf8);margin-top:6px;">🧭 ${escapeHtml(r.decision_notes)}</div>` : ''}
          <div style="margin-top:10px;">
            <input type="text" id="request-notes-${escapeHtml(r.request_id || r.id)}" placeholder="Decision notes (optional)" style="width:100%;background:var(--bg-base);border:1px solid var(--border);color:var(--text-primary);padding:8px 10px;border-radius:4px;font-size:12px;margin-bottom:8px;" />
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button class="btn btn-success btn-sm" data-action="decide" data-id="${escapeHtml(r.request_id || r.id)}" data-decision="approved" data-terms-digest="${escapeHtml(r.terms_digest || '')}">Approve</button>
              <button class="btn btn-primary btn-sm" data-action="wallet-sign-decide" data-id="${escapeHtml(r.request_id || r.id)}" data-decision="approved" data-terms-digest="${escapeHtml(r.terms_digest || '')}" data-mandate-ref="${escapeHtml(r.mandate_ref || '')}">Sign &amp; Approve (Wallet)</button>
              <button class="btn btn-danger btn-sm" data-action="decide" data-id="${escapeHtml(r.request_id || r.id)}" data-decision="rejected" data-terms-digest="${escapeHtml(r.terms_digest || '')}">Reject</button>
              <button class="btn btn-secondary btn-sm" data-action="decide" data-id="${escapeHtml(r.request_id || r.id)}" data-decision="deferred" data-terms-digest="${escapeHtml(r.terms_digest || '')}">Defer</button>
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
            <span class="badge ${r.status === 'approved' ? 'badge-success' : r.status === 'rejected' ? 'badge-danger' : 'badge-muted'}">${escapeHtml(r.status)}${r.decided_by && r.decided_by !== 'panel' ? ` · ${escapeHtml(r.decided_by)}` : ''}</span>
          </div>
          ${r.decision_notes ? `<div style="font-size:11px;color:var(--text-muted);margin-top:2px;">Notes: ${escapeHtml(r.decision_notes)}</div>` : ''}
          ${r.terms_digest ? `<div style="font-size:10px;color:var(--text-muted);margin-top:4px;font-family:var(--mono);">${r.mandate_ref ? `mandate:${escapeHtml(r.mandate_ref)} · ` : ''}terms sha256:${escapeHtml(r.terms_digest.slice(0, 12))}…</div>` : ''}
          ${renderReceiptSummary(r)}
        </div>
      `).join('')}
    ` : ''}

    ${state.mode !== 'swarm' ? `
      <div data-receipt-ledger style="margin-top:20px;padding:12px;border:1px solid var(--border);border-radius:8px;background:var(--bg-surface);">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:8px;">
          <strong style="font-size:13px;">Verifiable Receipt Ledger (${receiptLedger.length})</strong>
          <div style="display:flex;flex-wrap:wrap;gap:4px;">
            ${['all', 'lobby', 'loop', 'skill', 'handoff', 'sandbox', 'finops'].map((src) => `
              <button type="button" class="btn btn-sm ${activeLedgerFilter === src ? 'btn-primary' : 'btn-secondary'}" data-ledger-filter="${src}" style="font-size:10px;padding:2px 7px;">${escapeHtml(src)}</button>
            `).join('')}
          </div>
        </div>
        ${receiptLedger.filter((rec) => activeLedgerFilter === 'all' || rec.source === activeLedgerFilter).length
          ? receiptLedger
              .filter((rec) => activeLedgerFilter === 'all' || rec.source === activeLedgerFilter)
              .slice(0, 25)
              .map((rec) => `
                <div style="padding:8px;border-top:1px solid var(--border);font-size:11px;">
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                    <div>
                      <span class="badge badge-info" style="font-size:9px;text-transform:uppercase;margin-right:6px;">${escapeHtml(rec.source)}</span>
                      <strong>${escapeHtml(rec.sourceId)}</strong>
                      <span class="badge ${rec.decision === 'approved' ? 'badge-success' : rec.decision === 'rejected' ? 'badge-danger' : 'badge-muted'}" style="margin-left:6px;">${escapeHtml(rec.decision)}</span>
                      ${rec.decision_receipt?.signer ? `<span class="badge badge-muted" style="margin-left:6px;">${escapeHtml(rec.decision_receipt.signer.scheme)} · ${escapeHtml(rec.decision_receipt.signer.id)}</span>` : ''}
                    </div>
                    <button type="button" class="btn btn-secondary btn-sm" data-download-receipt="${escapeHtml(rec.id)}" style="font-size:10px;padding:2px 7px;">Download JSON</button>
                  </div>
                  <div style="font-size:10px;color:var(--text-muted);margin-top:3px;font-family:var(--mono);">
                    ${rec.mandate_ref ? `mandate:${escapeHtml(rec.mandate_ref)} · ` : ''}terms sha256:${escapeHtml(String(rec.terms_digest || '').slice(0, 12))}… · ${formatDate(rec.decided_at)}
                  </div>
                </div>
              `).join('')
          : '<div style="font-size:12px;color:var(--text-muted);padding:6px 0;">No decision receipts recorded yet for this filter.</div>'}
      </div>
    ` : ''}
  </div>`;
}

async function refresh() {
  const version = ++refreshVersion;
  const [data, unifiedData, ledgerData] = await Promise.all([
    fetchJson(requestsPath()).catch(() => null),
    state.mode === 'swarm' ? Promise.resolve(null) : fetchJson('/api/approvals/unified').catch(() => null),
    state.mode === 'swarm' ? Promise.resolve(null) : fetchJson('/api/approvals/unified/receipts').catch(() => null),
  ]);
  if (version !== refreshVersion) return;
  requests = Array.isArray(data?.requests) ? data.requests : [];
  if (unifiedData?.ok) {
    unifiedInbox = unifiedData;
  }
  if (ledgerData?.ok && Array.isArray(ledgerData.receipts)) {
    receiptLedger = ledgerData.receipts;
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

    const ledgerFilterBtn = e.target.closest('[data-ledger-filter]');
    if (ledgerFilterBtn) {
      activeLedgerFilter = ledgerFilterBtn.dataset.ledgerFilter || 'all';
      renderRequests();
      return;
    }

    const dlBtn = e.target.closest('[data-download-receipt]');
    if (dlBtn) {
      const rec = receiptLedger.find((r) => r.id === dlBtn.dataset.downloadReceipt);
      if (rec) {
        const blob = new Blob([JSON.stringify(rec.decision_receipt || rec, null, 2)], { type: 'application/json' });
        const href = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = href;
        a.download = `decision-receipt-${String(rec.sourceId || 'receipt').replace(/[^a-zA-Z0-9._-]/g, '_')}.json`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(href), 1000);
      }
      return;
    }

    const unifiedBtn = e.target.closest('[data-unified-decide]');
    if (unifiedBtn) {
      unifiedBtn.disabled = true;
      const result = await postJson('/api/approvals/unified/decide', {
        source: unifiedBtn.dataset.source,
        sourceId: unifiedBtn.dataset.sourceId,
        decision: unifiedBtn.dataset.unifiedDecide,
        actionLabel: unifiedBtn.dataset.actionLabel || undefined,
        ...(unifiedBtn.dataset.termsDigest ? { expected_terms_digest: unifiedBtn.dataset.termsDigest } : {}),
      });
      if (result && result.ok === false) {
        error = result.error || 'Could not save the approval decision.';
      }
      await refresh();
      return;
    }

    const walletBtn = e.target.closest('[data-action="wallet-sign-decide"]');
    if (walletBtn) {
      const id = walletBtn.dataset.id;
      const decision = walletBtn.dataset.decision || 'approved';
      const termsDigest = walletBtn.dataset.termsDigest || '';
      const mandateRef = walletBtn.dataset.mandateRef || '';
      const notesEl = document.getElementById(`request-notes-${id}`);
      const notes = notesEl?.value || '';
      walletBtn.disabled = true;

      // Sprint 13.1.0: Route through configurable in-app signer modal when available
      // (uses Embedded Concordium Wallet in-app if configured, or hands off cleanly to Chrome Wallet)
      if (typeof window.agentOsSignDecision === 'function') {
        const signResult = await window.agentOsSignDecision({
          requestId: id,
          lobbyId: state.lobbyId || 'local',
          agentId: walletBtn.dataset.agentId || 'operator',
          decision,
          termsDigest,
          mandateRef,
          summary: `${decision === 'rejected' ? 'Reject' : 'Approve'} request ${id}`,
        });
        if (!signResult || signResult.cancelled) {
          walletBtn.disabled = false;
          renderRequests();
          return;
        }
        if (signResult.ok && !signResult.handoffRequired && signResult.receipt) {
          const decided = await postJson(`${requestsPath()}/${encodeURIComponent(id)}/decide`, {
            decision,
            decision_notes: notes,
            ...(termsDigest ? { expected_terms_digest: termsDigest } : {}),
            receipt: signResult.receipt,
          });
          if (!decided?.ok) {
            error = decided?.error || 'Could not commit in-app signed approval.';
          } else {
            statusBanner = `✓ Signed in-app via ${escapeHtml(signResult.provider)} (zero browser tabs).`;
          }
          await refresh();
          return;
        }
      }

      const handoff = await postJson('/api/wallet-handoff/start', {
        action: 'decision_sign',
        payload: {
          request_id: id,
          decision,
          terms_digest: termsDigest,
          ...(mandateRef ? { mandate_ref: mandateRef } : {}),
        },
      });
      if (!handoff?.ok || !handoff.nonce) {
        error = handoff?.error || 'Could not start wallet signing handoff.';
        renderRequests();
        return;
      }
      pendingWalletDecisions.set(handoff.nonce, { id, decision, termsDigest, notes });
      statusBanner = `Wallet signing handoff started (<code>${escapeHtml(handoff.nonce.slice(0, 12))}…</code>). Complete signing in your browser wallet: <a href="${escapeHtml(handoff.browserUrl)}" target="_blank" rel="noopener">Open Wallet Handoff</a>`;
      renderRequests();
      return;
    }

    const btn = e.target.closest('[data-action="decide"]');
    if (!btn) return;
    const id = btn.dataset.id;
    const decision = btn.dataset.decision;
    const expectedTermsDigest = btn.dataset.termsDigest || undefined;
    const notesEl = document.getElementById(`request-notes-${id}`);
    const notes = notesEl?.value || '';

    btn.disabled = true;
    const result = await postJson(`${requestsPath()}/${encodeURIComponent(id)}/decide`, {
      decision,
      decision_notes: notes,
      ...(expectedTermsDigest ? { expected_terms_digest: expectedTermsDigest } : {}),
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
  onWsMessage('wallet-handoff-complete', async (msg) => {
    const nonce = msg?.nonce;
    if (!nonce || !pendingWalletDecisions.has(nonce)) return;
    const pending = pendingWalletDecisions.get(nonce);
    pendingWalletDecisions.delete(nonce);
    const receipt = msg?.result?.decision_receipt;
    if (!receipt) {
      error = 'Wallet handoff completed without a decision_receipt.';
      renderRequests();
      return;
    }
    const result = await postJson(`${requestsPath()}/${encodeURIComponent(pending.id)}/decide`, {
      decision: pending.decision,
      decision_notes: pending.notes,
      ...(pending.termsDigest ? { expected_terms_digest: pending.termsDigest } : {}),
      decision_receipt: receipt,
    });
    if (!result?.ok) {
      error = result?.error || 'Could not record wallet-signed decision.';
      renderRequests();
      return;
    }
    statusBanner = `Wallet-signed receipt recorded for <code>${escapeHtml(pending.id)}</code>.`;
    await refresh();
  });

  // Auto-refresh every 10s
  setInterval(refresh, 10000);
}

registerTab('requests', { init, onActivate: refresh });
