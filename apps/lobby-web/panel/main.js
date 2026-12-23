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
    window.__AGENT_OS_PANEL_BOOTED = true;
    if (typeof window.__AGENT_OS_CLEAR_PANEL_RECOVERY === 'function') {
      window.__AGENT_OS_CLEAR_PANEL_RECOVERY();
    }
    await initHostedRolePanelShell(readHostedSession);
  } catch (err) {
    if (typeof window.__AGENT_OS_SHOW_PANEL_RECOVERY === 'function') {
      window.__AGENT_OS_SHOW_PANEL_RECOVERY('init_error');
    } else {
      console.error('Hosted Panel startup error:', err);
    }
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => void boot(), { once: true });
} else {
  void boot();
}
