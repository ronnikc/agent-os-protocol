// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 38 Sprint 38.0.8 — Lightweight Desktop Agent Wallet Controller.
 * Enforces disabled-while-saving toggle states, safe error.message parsing,
 * R-23 bounded history unwrap ({ items, total }), and zero raw key access.
 */

function getTauriInvoke() {
  return window.__TAURI__?.core?.invoke || window.__TAURI_INTERNALS__?.invoke || null;
}

export function extractSafeErrorMessage(err) {
  if (!err) return 'Operation could not be completed.';
  if (typeof err === 'string') return err.slice(0, 220);
  if (typeof err.message === 'string' && err.message.trim()) return err.message.trim().slice(0, 220);
  return 'Operation could not be completed.';
}

export function unwrapWalletHistory(payload) {
  if (Array.isArray(payload)) {
    return { items: payload, total: payload.length };
  }
  if (payload && Array.isArray(payload.items)) {
    return {
      items: payload.items,
      total: typeof payload.total === 'number' ? payload.total : payload.items.length,
    };
  }
  return { items: [], total: 0 };
}

export function createDesktopWalletController(invokeFn = getTauriInvoke()) {
  let state = {
    walletOnlyMode: true,
    locked: true,
    requestsPaused: false,
    closeToTray: false,
    launchAtLogin: false,
    pendingApprovals: 0,
    automaticSpendLimitUsd: 0,
    automaticSpendLabel: 'Automatic spend: $0 · Off',
    cleanQuitRequested: false,
  };

  function showError(msg) {
    const el = document.getElementById('dw-error-banner');
    if (!el) return;
    if (!msg) {
      el.hidden = true;
      el.textContent = '';
      return;
    }
    el.hidden = false;
    el.textContent = msg;
  }

  function announceStatus(msg) {
    const el = document.getElementById('dw-live-status');
    if (!el) return;
    if (!msg) {
      el.hidden = true;
      el.textContent = '';
      return;
    }
    el.hidden = false;
    el.textContent = msg;
  }

  function renderStatus() {
    const lockPill = document.getElementById('dw-lock-pill');
    const spendPill = document.getElementById('dw-spend-pill');
    const pendingPill = document.getElementById('dw-pending-pill');
    const pauseBtn = document.getElementById('dw-toggle-pause');
    const trayBtn = document.getElementById('dw-toggle-close-to-tray');
    const autoBadge = document.getElementById('dw-autostart-badge');

    if (lockPill) {
      lockPill.textContent = state.locked ? 'Locked' : 'Single-op active';
      lockPill.className = state.requestsPaused ? 'dw-pill dw-pill--paused' : 'dw-pill dw-pill--locked';
    }
    if (spendPill) spendPill.textContent = state.automaticSpendLabel || 'Automatic spend: $0 · Off';
    if (pendingPill) pendingPill.textContent = `Pending approval requests (${state.pendingApprovals || 0})`;
    if (pauseBtn) pauseBtn.textContent = state.requestsPaused ? 'Resume requests' : 'Pause all requests';
    if (trayBtn) {
      trayBtn.textContent = state.closeToTray ? 'On' : 'Off';
      trayBtn.setAttribute('aria-pressed', state.closeToTray ? 'true' : 'false');
    }
    autoBadge?.setAttribute('aria-pressed', String(state.launchAtLogin));
    if (autoBadge) autoBadge.textContent = state.launchAtLogin ? 'On (starts locked)' : 'Off (opt-in)';

    if (state.requestsPaused) {
      announceStatus('All approval requests are paused. New requests are blocked across restarts until you resume.');
    } else if (state.cleanQuitRequested) {
      announceStatus('Agent Wallet is closed and offline. Reopen anytime to review requests.');
    } else {
      announceStatus('');
    }
  }

  function renderHistory(payload) {
    const { items, total } = unwrapWalletHistory(payload);
    const totalEl = document.getElementById('dw-history-total');
    const listEl = document.getElementById('dw-history-list');
    if (totalEl) totalEl.textContent = `${total} total`;
    if (!listEl) return;
    listEl.textContent = '';
    if (!items.length) {
      const p = document.createElement('p');
      p.className = 'dw-subtitle';
      p.textContent = 'No recent approvals yet.';
      listEl.appendChild(p);
      return;
    }
    for (const item of items) {
      const row = document.createElement('div');
      row.className = 'dw-row';
      const left = document.createElement('div');
      const title = document.createElement('strong');
      title.textContent = String(item.summary || item.operationId || 'Order');
      const meta = document.createElement('p');
      meta.className = 'dw-subtitle dw-mono';
      meta.textContent = `${item.network || 'ccd:mainnet'} · ${item.amountLabel || ''} · payment:${item.paymentStatus || 'unknown'} · delivery:${item.deliveryStatus || 'unknown'}`;
      left.appendChild(title);
      left.appendChild(meta);
      row.appendChild(left);
      listEl.appendChild(row);
    }
  }

  async function refresh() {
    showError('');
    if (!invokeFn) {
      renderStatus();
      showError('Open the desktop app to manage wallet settings. This preview is read-only.');
      return state;
    }
    try {
      const next = await invokeFn('get_wallet_mode_status');
      if (next && typeof next === 'object') state = { ...state, ...next };
      renderStatus();
      const hist = await invokeFn('list_wallet_history', { limit: 25 });
      renderHistory(hist);
    } catch (err) {
      showError(extractSafeErrorMessage(err));
    }
    return state;
  }

  async function togglePause(btn) {
    const previous = state.requestsPaused;
    if (btn) btn.disabled = true;
    showError('');
    try {
      if (invokeFn) {
        const updated = await invokeFn('set_wallet_requests_paused', { paused: !previous });
        state = { ...state, ...updated };
      } else {
        throw new Error('Desktop wallet unavailable.');
      }
      renderStatus();
    } catch (err) {
      state.requestsPaused = previous;
      renderStatus();
      showError(extractSafeErrorMessage(err));
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function toggleCloseToTray(btn) {
    const previous = state.closeToTray;
    if (btn) btn.disabled = true;
    showError('');
    try {
      if (invokeFn) {
        const updated = await invokeFn('set_wallet_close_to_tray', { enabled: !previous });
        state = { ...state, ...updated };
      } else {
        throw new Error('Desktop wallet unavailable.');
      }
      renderStatus();
    } catch (err) {
      state.closeToTray = previous;
      renderStatus();
      showError(extractSafeErrorMessage(err));
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function relockNow(btn) {
    if (btn) btn.disabled = true;
    showError('');
    try {
      if (invokeFn) {
        await invokeFn('trigger_wallet_relock', { reason: 'manual_lock' });
      }
      state = { ...state, locked: true };
      renderStatus();
      announceStatus('Agent Wallet locked.');
    } catch (err) {
      showError(extractSafeErrorMessage(err));
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function mount() {
    const pauseBtn = document.getElementById('dw-toggle-pause');
    const trayBtn = document.getElementById('dw-toggle-close-to-tray');
    const lockBtn = document.getElementById('dw-relock-now');
    pauseBtn?.addEventListener('click', () => { void togglePause(pauseBtn); });
    trayBtn?.addEventListener('click', () => { void toggleCloseToTray(trayBtn); });
    lockBtn?.addEventListener('click', () => { void relockNow(lockBtn); });
    if (!invokeFn) {
      for (const button of document.querySelectorAll('#desktop-wallet-app button')) button.disabled = true;
    } else {
      function command(id, name, args) {
        const btn = document.getElementById(id);
        btn?.addEventListener('click', async () => {
          btn.disabled = true;
          showError('');
          try {
            await invokeFn(name, args());
            if (name !== 'quit_wallet') await refresh();
          } catch (err) {
            showError(extractSafeErrorMessage(err));
          } finally {
            btn.disabled = false;
          }
        });
      }
      command('dw-review', 'open_wallet_review', () => ({ requestId: null }));
      command('dw-quit', 'quit_wallet', () => ({}));
      command('dw-autostart-badge', 'set_wallet_autostart', () => ({ enabled: !state.launchAtLogin }));
      window.addEventListener('focus', refresh);
      const listen = window.__TAURI__?.event?.listen;
      if (listen) {
        void listen('wallet-status-changed', refresh);
        void listen('wallet-review-error', event => showError(extractSafeErrorMessage(event.payload)));
      }
    }
    void refresh();
  }

  return { mount, refresh, togglePause, toggleCloseToTray, relockNow };
}

if (typeof document !== 'undefined' && document.getElementById('desktop-wallet-app')) {
  createDesktopWalletController().mount();
}
