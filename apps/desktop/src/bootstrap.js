// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Bundled Desktop bootstrap & self-contained modern startup repair controller
 * (Sprint 37.1.0 strict CSP + Phase 40 Sprint 40.0.1 DESK-03 recovery).
 *
 * Invariants:
 * - Zero inline scripts or handlers (`script-src 'self' http://127.0.0.1:*;`).
 * - Separates first_install, upgrade, returning, offline, delayed (>10s), failed, and repair states.
 * - Surfaces actionable DESK-03 repair UI within <= 10 seconds with zero dependency on classic UI.
 * - Single-instance retry guard prevents duplicate sidecar spawns on repeated clicks.
 * - Keeps original profile untouched, work admission closed, and wallet locked during repair.
 */

const STALL_TIMEOUT_MS = 10_000;
const POLL_INTERVAL_MS = 300;

const BOOT_PHASES = Object.freeze({
  FIRST_INSTALL: 'first_install',
  UPGRADE: 'upgrade',
  RETURNING: 'returning',
  OFFLINE: 'offline',
  DELAYED: 'delayed',
  FAILED: 'failed',
  REPAIR: 'repair',
});

let bootStartedAt = Date.now();
let pollTimer = null;
let stallTimer = null;
let actionBusy = false;
let currentPhase = BOOT_PHASES.RETURNING;

function getEl(id) {
  return document.getElementById(id);
}

function parseError(err) {
  if (!err) return 'Operation failed.';
  if (typeof err === 'string') return err;
  if (err.response && err.response.data && err.response.data.error) {
    return String(err.response.data.error);
  }
  return err.message ? String(err.message) : String(err);
}

function setStage(phase, label, statusText, facts = {}) {
  currentPhase = phase;
  const pill = getEl('boot-stage-pill');
  const dot = getEl('boot-dot');
  const statusEl = getEl('status');
  const factProfile = getEl('fact-profile');
  const factWork = getEl('fact-work');
  const factWallet = getEl('fact-wallet');

  if (pill) {
    pill.textContent = label;
    pill.className = phase === BOOT_PHASES.DELAYED || phase === BOOT_PHASES.FAILED || phase === BOOT_PHASES.REPAIR
      ? 'pill pill-warn'
      : 'pill';
  }
  if (dot) {
    dot.className = phase === BOOT_PHASES.DELAYED || phase === BOOT_PHASES.FAILED || phase === BOOT_PHASES.REPAIR
      ? 'dot dot-warn'
      : 'dot';
  }
  if (statusEl && statusText) statusEl.textContent = statusText;
  if (factProfile && facts.profile) factProfile.textContent = facts.profile;
  if (factWork && facts.work) factWork.textContent = facts.work;
  if (factWallet && facts.wallet) factWallet.textContent = facts.wallet;
}

function showError(message) {
  const errEl = getEl('err');
  if (!errEl) return;
  if (!message) {
    errEl.hidden = true;
    errEl.textContent = '';
    return;
  }
  errEl.hidden = false;
  errEl.textContent = message;
}

function showRepairPanel(heading, detail, refCode = 'DESK-03') {
  const panel = getEl('repair-panel');
  const headingEl = getEl('repair-heading');
  const detailEl = getEl('repair-detail');
  const refEl = getEl('repair-ref');
  if (headingEl && heading) headingEl.textContent = heading;
  if (detailEl && detail) detailEl.textContent = detail;
  if (refEl) refEl.textContent = refCode;
  if (panel) panel.hidden = false;
}

function setRepairButtonsDisabled(disabled) {
  actionBusy = disabled;
  for (const id of ['btn-retry-startup', 'btn-recheck-copy', 'btn-restore-snapshot', 'btn-export-diagnostics']) {
    const btn = getEl(id);
    if (btn) btn.disabled = disabled;
  }
}

function clearTimers() {
  if (pollTimer !== null) {
    window.clearTimeout(pollTimer);
    pollTimer = null;
  }
  if (stallTimer !== null) {
    window.clearTimeout(stallTimer);
    stallTimer = null;
  }
}

function armStallWatchdog() {
  if (stallTimer !== null) window.clearTimeout(stallTimer);
  bootStartedAt = Date.now();
  stallTimer = window.setTimeout(() => {
    setStage(
      BOOT_PHASES.DELAYED,
      'Delayed (>10s)',
      'Local runtime is taking longer than expected. Your profile is safe and new work remains blocked.',
      {
        profile: 'Untouched',
        work: 'Blocked',
        wallet: 'Locked in repair mode',
      },
    );
    showRepairPanel(
      'Local runtime did not respond within 10 seconds',
      'Your original profile is untouched, new work is blocked, and your wallet stays locked in repair mode. Retry startup once without spawning duplicate runtimes, recheck your upgrade copy, restore a verified snapshot, or export sanitized diagnostics.',
      'DESK-03',
    );
  }, STALL_TIMEOUT_MS);
}

async function inspectMigrationNotice(invoke) {
  try {
    const mig = await invoke('get_migration_status');
    if (!mig) return;
    if (mig.status === 'interrupted') {
      setStage(
        BOOT_PHASES.REPAIR,
        'Migration interrupted',
        'A previous upgrade stopped before completion. Your original profile is retained untouched.',
        { profile: 'Original retained', work: 'Closed', wallet: 'Locked in repair mode' },
      );
      showRepairPanel(
        'Previous upgrade was interrupted',
        'Your original profile was not modified. Choose Recheck copy or Restore snapshot while work admission stays closed.',
        'DESK-03',
      );
    } else if (mig.status === 'upgrade_available') {
      setStage(
        BOOT_PHASES.UPGRADE,
        'Upgrade preview',
        'Verifying copy-before-mutate profile compatibility with work admission closed…',
        { profile: 'Original preserved', work: 'Closed', wallet: 'Locked (No new grants)' },
      );
    } else if (mig.status === 'first_install') {
      setStage(
        BOOT_PHASES.FIRST_INSTALL,
        'First install',
        'Preparing your private offline workspace (no model, wallet, or account required)…',
        { profile: 'New local profile', work: 'Paused until ready', wallet: 'Locked · $0' },
      );
    }
  } catch {
    // Non-fatal: continue normal sidecar startup handshake
  }
}

async function pollSidecarReady() {
  const invoke = window.__TAURI__?.core?.invoke;
  if (!invoke) {
    clearTimers();
    setStage(
      BOOT_PHASES.OFFLINE,
      'Browser preview',
      'Running outside Tauri shell — open http://127.0.0.1:4800 in your browser.',
      { profile: 'Untouched', work: 'Browser session', wallet: 'Locked · $0' },
    );
    return;
  }

  try {
    const info = await invoke('get_sidecar_info');
    if (info && info.panelPort && info.token) {
      clearTimers();
      let pair = null;
      try {
        pair = await invoke('take_operator_pair_code');
      } catch {
        pair = null;
      }
      const pairFragment = typeof pair === 'string' && pair ? `#operatorPair=${encodeURIComponent(pair)}` : '';
      // Preserves transition entry until Sprint 40.0.9 Cutover PR switches default `/` to unified desktop shell.
      window.location.replace(
        `http://127.0.0.1:${info.panelPort}/?token=${encodeURIComponent(info.token)}&desktop=1${pairFragment}`,
      );
      return;
    }

    if (Date.now() - bootStartedAt >= STALL_TIMEOUT_MS && currentPhase !== BOOT_PHASES.DELAYED && currentPhase !== BOOT_PHASES.REPAIR) {
      setStage(
        BOOT_PHASES.DELAYED,
        'Delayed (>10s)',
        'Still waiting for local runtime…',
        { profile: 'Untouched', work: 'Blocked', wallet: 'Locked in repair mode' },
      );
      showRepairPanel(
        'Local runtime did not respond within 10 seconds',
        'Your original profile is untouched, new work is blocked, and your wallet stays locked in repair mode.',
        'DESK-03',
      );
    }
    pollTimer = window.setTimeout(pollSidecarReady, POLL_INTERVAL_MS);
  } catch (err) {
    clearTimers();
    const message = parseError(err);
    setStage(
      BOOT_PHASES.FAILED,
      'Startup failure',
      'Local runtime could not start. Your profile is untouched and new work is blocked.',
      { profile: 'Untouched', work: 'Blocked', wallet: 'Locked in repair mode' },
    );
    showError(`Startup diagnostic (DESK-03): ${message}`);
    showRepairPanel(
      'Unable to start local runtime',
      'Use Retry startup to attempt one clean restart without spawning duplicate processes, or export sanitized diagnostics.',
      'DESK-03',
    );
  }
}

async function handleRetryStartup() {
  if (actionBusy) return;
  const invoke = window.__TAURI__?.core?.invoke;
  if (!invoke) return;
  setRepairButtonsDisabled(true);
  showError('');
  setStage(
    BOOT_PHASES.RETURNING,
    'Retrying once',
    'Checking existing runtime and retrying startup cleanly (single-instance guard active)…',
    { profile: 'Untouched', work: 'Blocked until ready', wallet: 'Locked' },
  );
  try {
    await invoke('retry_sidecar_once');
    const panel = getEl('repair-panel');
    if (panel) panel.hidden = true;
    armStallWatchdog();
    void pollSidecarReady();
  } catch (err) {
    showError(`Retry refused (DESK-03): ${parseError(err)}`);
    setStage(
      BOOT_PHASES.FAILED,
      'Startup failure',
      'Retry did not complete. Your profile remains untouched.',
      { profile: 'Untouched', work: 'Blocked', wallet: 'Locked in repair mode' },
    );
  } finally {
    setRepairButtonsDisabled(false);
  }
}

async function handleRecheckCopy() {
  if (actionBusy) return;
  const invoke = window.__TAURI__?.core?.invoke;
  if (!invoke) return;
  setRepairButtonsDisabled(true);
  showError('');
  try {
    const mig = await invoke('get_migration_status');
    const preview = getEl('diagnostics-preview');
    if (preview) {
      preview.hidden = false;
      preview.textContent = JSON.stringify(mig, null, 2);
    }
    setStage(
      BOOT_PHASES.REPAIR,
      'Profile verified',
      mig && mig.summary ? String(mig.summary) : 'Profile copy checked. Original profile remains untouched.',
      { profile: 'Untouched', work: 'Closed', wallet: 'Locked in repair mode' },
    );
  } catch (err) {
    showError(`Recheck failed (DESK-03): ${parseError(err)}`);
  } finally {
    setRepairButtonsDisabled(false);
  }
}

async function handleRestoreSnapshot() {
  if (actionBusy) return;
  const invoke = window.__TAURI__?.core?.invoke;
  if (!invoke) return;
  setRepairButtonsDisabled(true);
  showError('');
  try {
    const restored = await invoke('restore_profile_snapshot', { snapshotName: null });
    const preview = getEl('diagnostics-preview');
    if (preview) {
      preview.hidden = false;
      preview.textContent = JSON.stringify(restored, null, 2);
    }
    setStage(
      BOOT_PHASES.REPAIR,
      'Snapshot ready',
      restored && restored.message ? String(restored.message) : 'Verified snapshot restored with work admission closed.',
      { profile: 'Snapshot verified', work: 'Closed', wallet: 'Locked' },
    );
  } catch (err) {
    showError(`Snapshot restore unavailable (DESK-03): ${parseError(err)}`);
  } finally {
    setRepairButtonsDisabled(false);
  }
}

async function handleExportDiagnostics() {
  if (actionBusy) return;
  const invoke = window.__TAURI__?.core?.invoke;
  if (!invoke) return;
  setRepairButtonsDisabled(true);
  showError('');
  try {
    const report = await invoke('export_sanitized_diagnostics');
    const preview = getEl('diagnostics-preview');
    if (preview) {
      preview.hidden = false;
      preview.textContent = JSON.stringify(report, null, 2);
    }
  } catch (err) {
    showError(`Diagnostics export failed (DESK-03): ${parseError(err)}`);
  } finally {
    setRepairButtonsDisabled(false);
  }
}

async function bootDesktop() {
  const retryBtn = getEl('btn-retry-startup');
  const recheckBtn = getEl('btn-recheck-copy');
  const restoreBtn = getEl('btn-restore-snapshot');
  const diagBtn = getEl('btn-export-diagnostics');

  if (retryBtn) retryBtn.addEventListener('click', () => void handleRetryStartup());
  if (recheckBtn) recheckBtn.addEventListener('click', () => void handleRecheckCopy());
  if (restoreBtn) restoreBtn.addEventListener('click', () => void handleRestoreSnapshot());
  if (diagBtn) diagBtn.addEventListener('click', () => void handleExportDiagnostics());

  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    setStage(
      BOOT_PHASES.OFFLINE,
      'Offline ready',
      'Starting offline local runtime — no network or account required…',
      { profile: 'Untouched', work: 'Local offline', wallet: 'Locked · $0' },
    );
  }

  const invoke = window.__TAURI__?.core?.invoke;
  if (invoke) {
    await inspectMigrationNotice(invoke);
  }
  armStallWatchdog();
  await pollSidecarReady();
}

void bootDesktop();
