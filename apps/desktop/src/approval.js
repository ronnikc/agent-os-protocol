// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 38 Sprint 38.0.9 — Private Single-Operation Approval Window Controller (`deskReview`).
 * Invariants:
 * - Initial focus lands on the safe summary heading (never pre-focused on Approve).
 * - Escape declines safely without signing.
 * - Approve once remains disabled until all mandatory fields validate and expiry > now,
 *   and disables immediately on click to prevent double-approval.
 * - Calm lock badge appears immediately after approval/decline completes.
 */

function getTauriInvoke() {
  return window.__TAURI__?.core?.invoke || window.__TAURI_INTERNALS__?.invoke || null;
}

export function validateReviewForDisplay(review, nowMs = Date.now()) {
  if (!review || typeof review !== 'object') {
    return { valid: false, reason: 'No pending approval request loaded.' };
  }
  const required = ['operationId', 'origin', 'agentId', 'recipientAddress', 'payerAddress', 'caip2Network'];
  for (const field of required) {
    if (!review[field] || typeof review[field] !== 'string' || !review[field].trim()) {
      return { valid: false, reason: `Missing required approval field: ${field}` };
    }
  }
  if (!Number.isSafeInteger(review.expiresAtMs) || review.expiresAtMs > 8640000000000000 || review.expiresAtMs <= nowMs) {
    return { valid: false, reason: 'This approval request has expired and cannot be approved.' };
  }
  if (![review.servicePriceMicro, review.maxFeeMicro, review.maxTotalMicro]
    .every(value => Number.isSafeInteger(value) && value >= 0)) {
    return { valid: false, reason: 'Missing or invalid amounts.' };
  }
  const minTotal = Number(review.servicePriceMicro || 0) + Number(review.maxFeeMicro || 0);
  if (Number(review.maxTotalMicro || 0) < minTotal) {
    return { valid: false, reason: 'Total amount does not match price + max fee cap.' };
  }
  return { valid: true, reason: '' };
}

export function createApprovalWindowController(invokeFn = getTauriInvoke()) {
  let activeReview = null;
  let busy = false;

  function setAlert(msg) {
    const el = document.getElementById('da-alert-banner');
    if (!el) return;
    el.hidden = !msg;
    el.textContent = msg || '';
  }

  function setDone(msg) {
    const el = document.getElementById('da-done-banner');
    if (!el) return;
    el.hidden = !msg;
    el.textContent = msg || '';
  }

  function setButtonsDisabled(approveDisabled, declineDisabled) {
    const approveBtn = document.getElementById('da-approve-btn');
    const declineBtn = document.getElementById('da-decline-btn');
    if (approveBtn) approveBtn.disabled = approveDisabled;
    if (declineBtn) declineBtn.disabled = declineDisabled;
  }

  function renderReview(review) {
    activeReview = review;
    const setText = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.textContent = val;
    };
    setText('da-operation', review?.operationId || '—');
    setText('da-origin', review?.origin || '—');
    setText('da-agent', review?.agentId || '—');
    setText('da-recipient', review?.recipientAddress || '—');
    setText('da-payer', review?.payerAddress || '—');
    setText('da-network', review?.caip2Network || '—');
    setText('da-price', review ? `${review.servicePriceMicro} micro-units` : '—');
    setText('da-fee', review ? `${review.maxFeeMicro} micro-units` : '—');
    setText('da-total', review ? `${review.maxTotalMicro} micro-units` : '—');
    setText('da-expiry', Number.isSafeInteger(review?.expiresAtMs) && Math.abs(review.expiresAtMs) <= 8640000000000000 ? new Date(review.expiresAtMs).toISOString() : '—');

    const check = validateReviewForDisplay(review);
    if (!check.valid) {
      setAlert(check.reason);
      setButtonsDisabled(true, false);
    } else {
      setAlert('');
      setButtonsDisabled(!invokeFn, !invokeFn);
    }

    // WCAG 2.1 AA safe focus: land focus on summary heading, never on Approve.
    const heading = document.getElementById('da-summary-heading');
    if (heading && typeof heading.focus === 'function') {
      heading.focus();
    }
  }

  async function decide(approve) {
    if (busy || !activeReview) return;
    if (approve) {
      const check = validateReviewForDisplay(activeReview);
      if (!check.valid) {
        setAlert(check.reason);
        setButtonsDisabled(true, false);
        return;
      }
    }
    busy = true;
    setButtonsDisabled(true, true);
    setAlert('');
    try {
      if (!invokeFn) throw new Error('No desktop wallet connection. No decision recorded.');
      const outcome = await invokeFn('submit_single_approval_decision', {
        operationId: activeReview.operationId,
        approve,
        source: 'window',
      });
      if (outcome?.operationId !== activeReview.operationId || outcome.approved !== approve || !outcome.walletLockedAfter) {
        throw new Error('Decision could not be confirmed. Check wallet history.');
      }
      const badge = document.getElementById('da-lock-badge');
      if (badge) badge.textContent = 'Locked';
      setDone(outcome.message || 'Done. Wallet is locked.');
      activeReview = null;
    } catch (err) {
      const msg = typeof err === 'string' ? err : err?.message || 'Approval decision failed.';
      setAlert(msg);
      setButtonsDisabled(true, false);
    } finally {
      busy = false;
    }
  }

  function mount() {
    const approveBtn = document.getElementById('da-approve-btn');
    const declineBtn = document.getElementById('da-decline-btn');
    approveBtn?.addEventListener('click', () => { void decide(true); });
    declineBtn?.addEventListener('click', () => { void decide(false); });
    document.addEventListener('keydown', (evt) => {
      if (evt.key === 'Escape') {
        void decide(false);
      }
    });
    const heading = document.getElementById('da-summary-heading');
    heading?.focus();
    setButtonsDisabled(true, true);
    if (!invokeFn) {
      setAlert('Open a pending request from the desktop wallet.');
      return;
    }
    void invokeFn('current_wallet_review').then(renderReview).catch(() => {
      setAlert('No matching pending review. Close this window and check the wallet.');
    });
    const timer = setInterval(() => {
      if (activeReview && !busy && Date.now() >= activeReview.expiresAtMs) {
        setAlert('Request expired. You can decline it or close this window.');
        setButtonsDisabled(true, false);
        clearInterval(timer);
      }
    }, 1000);
  }

  return { mount, renderReview, decide };
}

if (typeof document !== 'undefined' && document.getElementById('desktop-approval-app')) {
  createApprovalWindowController().mount();
}
