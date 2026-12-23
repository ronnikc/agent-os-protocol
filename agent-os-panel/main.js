// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Legacy Panel entry module. Kept out of index.html because every Panel page is served with a strict
 * Content-Security-Policy (`script-src 'self'`, no inline script / handlers): the Panel origin holds
 * the operator session secret, so injected markup must never be able to run script.
 */
import './lib/operator-pairing.js';
import { init, hostedSession, switchTab } from './app.js';
import './tabs/agents.js';
import './tabs/scheduled.js';
import './tabs/lobby.js';
import './tabs/apps.js';
import './tabs/messages.js';
import './tabs/tasks.js';
import './tabs/requests.js';
import './tabs/sprint.js';
import './tabs/files.js';
import './tabs/gantt.js';
import './tabs/kb.js';
import './tabs/loop.js';
import './tabs/identity.js';
import './tabs/uiassist.js';
import './tabs/memory.js';
import './tabs/desktop-ux.js';
import './tabs/ops-cockpit.js';
import './tabs/control-plane-live.js';
import './tabs/identity-wallet.js';
import './tabs/welcome-blueprints.js';
import './tabs/voice-bar.js';
import './tabs/marketplace-browser.js';
import { initHostedRolePanelShell, isLegacyPanelMode } from './hosted-role-shell.js';

try {
  if (window.AGENT_OS_HOSTED && !isLegacyPanelMode(location.search)) {
    // The legacy initializer opens its own auth screen and selects Agents.
    await initHostedRolePanelShell(hostedSession);
  } else {
    const ready = init();
    if (window.AGENT_OS_HOSTED && hostedSession()) {
      const target = location.hash.slice(1);
      if (['requests', 'apps', 'lobby', 'tasks'].includes(target)) {
        void ready.then(() => switchTab(target));
      }
    }
  }
  window.__AGENT_OS_PANEL_BOOTED = true;
  if (typeof window.__AGENT_OS_CLEAR_PANEL_RECOVERY === 'function') {
    window.__AGENT_OS_CLEAR_PANEL_RECOVERY();
  }
} catch (err) {
  if (typeof window.__AGENT_OS_SHOW_PANEL_RECOVERY === 'function') {
    window.__AGENT_OS_SHOW_PANEL_RECOVERY('init_error');
  }
  throw err;
}
