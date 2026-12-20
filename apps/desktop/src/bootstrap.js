// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Bundled Desktop bootstrap script (Sprint 37.1.0 / PR 1 of 3).
 *
 * Replaces the former inline <script> in apps/desktop/src/index.html so Tauri
 * can enforce strict `script-src 'self' http://127.0.0.1:*;` without `'unsafe-inline'`.
 *
 * Preserves the legacy panel as the default startup surface on `/` until
 * installed offline Workbench verification passes.
 */

async function bootDesktop() {
  const statusEl = document.getElementById('status');
  const errEl = document.getElementById('err');
  try {
    const invoke = window.__TAURI__?.core?.invoke;
    if (!invoke) {
      if (statusEl) {
        statusEl.textContent = 'Running outside Tauri shell — open http://127.0.0.1:4800 in your browser.';
      }
      return;
    }
    const info = await invoke('get_sidecar_info');
    if (info && info.panelPort && info.token) {
      // One-shot operator pairing code (human-presence factor for the isolation controllers). It goes
      // in the URL FRAGMENT, which is never sent to the Panel, logs or referrers: the legacy Panel page
      // POSTs it once and keeps the returned operator session secret in the Panel origin's
      // localStorage (no cookie: cookies are not port-isolated across 127.0.0.1 ports).
      let pair = null;
      try {
        pair = await invoke('take_operator_pair_code');
      } catch {
        pair = null;
      }
      const pairFragment = typeof pair === 'string' && pair ? `#operatorPair=${encodeURIComponent(pair)}` : '';
      // Keep legacy panel as the default landing surface until installed Workbench verification passes.
      window.location.replace(
        `http://127.0.0.1:${info.panelPort}/?token=${encodeURIComponent(info.token)}&desktop=1${pairFragment}`,
      );
      return;
    }
    window.setTimeout(bootDesktop, 300);
  } catch (e) {
    if (errEl) {
      errEl.style.display = 'block';
      errEl.textContent = `Startup diagnostic: ${e && e.message ? e.message : String(e)}`;
    }
  }
}

void bootDesktop();
