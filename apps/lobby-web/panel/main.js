// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Modern Hosted Panel entrypoint (/panel/main.js).
 * Zero classic agent-os-panel/ dependencies.
 */

import { initHostedRolePanelShell } from '/panel/hosted-role-shell.js';

function readHostedSession() {
  try {
    const raw = localStorage.getItem('agentos.hosted.session');
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

async function boot() {
  try {
    if (!window.AGENT_OS_HOSTED) throw new Error('Hosted configuration unavailable');
    await initHostedRolePanelShell(readHostedSession);
    window.__AGENT_OS_PANEL_BOOTED = true;
    if (typeof window.__AGENT_OS_CLEAR_PANEL_RECOVERY === 'function') {
      window.__AGENT_OS_CLEAR_PANEL_RECOVERY();
    }
  } catch {
    if (typeof window.__AGENT_OS_SHOW_PANEL_RECOVERY === 'function') {
      window.__AGENT_OS_SHOW_PANEL_RECOVERY('init_error');
    } else {
      // A failed configuration script also removes the normal startup watchdog.
      const root = document.getElementById('p41-hosted-panel-root');
      const message = document.createElement('p');
      message.setAttribute('role', 'alert');
      message.textContent = 'The Hosted Panel could not start. Check your connection and reload.';
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'p39-btn-primary';
      retry.textContent = 'Reload Panel';
      retry.addEventListener('click', () => location.reload());
      const back = document.createElement('a');
      back.className = 'p39-btn-secondary';
      back.href = '/';
      back.textContent = 'Back to Public Lobby';
      root.replaceChildren(message, retry, back);
    }
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => void boot(), { once: true });
} else {
  void boot();
}
