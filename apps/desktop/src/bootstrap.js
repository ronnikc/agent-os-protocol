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

let pollTimer = null;
let stallTimer = null;
let actionBusy = false;
let attempt = 0;
let currentPhase = BOOT_PHASES.RETURNING;

function getEl(id) {
  return document.getElementById(id);
}

// Native errors may include paths or operating-system details. Keep recovery copy actionable.
function parseError() {
  return 'Operation unavailable. Recheck your profile and local runtime before retrying.';
}

function confirmRepair(title, description, action) {
  const dialog = getEl('repair-confirm');
  getEl('confirm-title').textContent = title;
  getEl('confirm-detail').textContent = description;
  getEl('confirm-action').textContent = action;
  dialog.returnValue = 'cancel';
  return new Promise(resolve => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'accept'), { once: true });
    dialog.showModal();
  });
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
  for (const id of ['btn-prepare-profile', 'btn-retry-startup', 'btn-recheck-copy', 'btn-restore-snapshot', 'btn-export-diagnostics']) {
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
  stallTimer = window.setTimeout(() => {
    // Once repair is shown, a late response must not navigate over an owner's decision.
    attempt++;
    clearTimers();
    setRepairButtonsDisabled(false);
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

async function inspectMigrationNotice(invoke, run) {
  const mig = await invoke('get_migration_status').catch(() => null);
  if (run !== attempt) return false;
  const ready = ['first_install', 'current'].includes(mig?.status);
  const upgrade = mig?.status === 'upgrade_available';
  getEl('btn-prepare-profile').hidden = !upgrade;
  getEl('btn-retry-startup').hidden = !ready && !!mig;
  if (!ready) {
    clearTimers();
    const title = upgrade ? 'Upgrade preview' : mig?.status === 'interrupted' ? 'Migration interrupted' : 'Profile check required';
    const message = mig?.summary || 'Cannot verify this profile. Recheck the copy before starting.';
    setStage(BOOT_PHASES.REPAIR, title, message, { profile: 'Inactive', work: 'Closed', wallet: 'Locked' });
    showRepairPanel(title, upgrade ? 'Keep the original and prepare a separate copy. Confirm before starting the new workspace.' : message);
    return false;
  }
  return true;
}

async function handlePrepareProfile() {
  if (actionBusy) return;
  const invoke = window.__TAURI__?.core?.invoke;
  if (!invoke) return;
  setRepairButtonsDisabled(true);
  try {
    const mig = await invoke('get_migration_status');
    if (mig?.status !== 'upgrade_available') throw new Error();
    const confirm = await confirmRepair('Create verified copy?',
      'Save a snapshot of profile schema ' + mig.profileSchemaVersion + ' and prepare an isolated schema 3 workspace. Existing files stay in place. This may require twice the profile size in free space.',
      'Create copy');
    if (!confirm) return;
    setStage(BOOT_PHASES.UPGRADE, 'Preparing copy', 'Copying and checking your profile. Keep the app open.');
    await invoke('prepare_desktop_profile');
    if (!await inspectMigrationNotice(invoke, attempt)) return;
    setStage(BOOT_PHASES.REPAIR, 'Copy verified', 'Your new workspace is ready for review.', { profile: 'Verified copy', work: 'Closed', wallet: 'Locked' });
    showRepairPanel('Copy verified', 'Choose Retry startup to open the verified copy. The original remains in place.');
  } catch {
    showError('Copy verification failed (DESK-03). Keep the original profile and recheck the copy.');
    await inspectMigrationNotice(invoke, attempt);
  } finally {
    setRepairButtonsDisabled(false);
  }
}

async function pollSidecarReady(run) {
  if (run !== attempt) return;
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
    if (run !== attempt) return;
    if (info && info.panelPort && info.token) {
      let pair = null;
      try {
        pair = await invoke('take_operator_pair_code');
      } catch {
        pair = null;
      }
      if (run !== attempt) return;
      clearTimers();
      const pairFragment = typeof pair === 'string' && pair ? `#operatorPair=${encodeURIComponent(pair)}` : '';
      // Sprint 40.0.9 Cutover PR A (DEL-01): `/` serves the unified 11-workspace desktop shell by default.
      window.location.replace(
        `http://127.0.0.1:${info.panelPort}/?token=${encodeURIComponent(info.token)}&desktop=1${pairFragment}`,
      );
      return;
    }

    pollTimer = window.setTimeout(() => void pollSidecarReady(run), POLL_INTERVAL_MS);
  } catch (err) {
    if (run !== attempt) return;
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
  const run = ++attempt;
  clearTimers();
  armStallWatchdog();
  try {
    if (!await inspectMigrationNotice(invoke, run)) return;
    await invoke('retry_sidecar_once');
    if (run !== attempt) return;
    const panel = getEl('repair-panel');
    if (panel) panel.hidden = true;
    void pollSidecarReady(run);
  } catch (err) {
    if (run !== attempt) return;
    clearTimers();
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
    if (await inspectMigrationNotice(invoke, attempt)) {
      setStage(BOOT_PHASES.REPAIR, 'Version checked', 'Choose Retry startup to open the local workspace.');
      showRepairPanel('Version checked', 'The local workspace can start. No snapshot has been restored.');
    }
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
    const mig = await invoke('get_migration_status');
    const snapshotName = mig?.availableSnapshots?.at(-1);
    if (!snapshotName) {
      showError('No saved snapshot is available. Keep your original profile.');
      return;
    }
    if (!await confirmRepair('Restore snapshot?', 'Verify ' + snapshotName + ' and create a separate recovery copy. The current workspace will stay closed.', 'Restore copy')) return;
    const restored = await invoke('restore_profile_snapshot', { snapshotName });
    if (!restored?.ok || restored.snapshotName !== snapshotName) throw new Error();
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
    if (!await confirmRepair('Export diagnostics?', 'Save local startup status, platform and retry count to a JSON file.', 'Export file')) return;
    const report = await invoke('export_sanitized_diagnostics');
    if (report?.secretsIncluded !== false || report.reference !== 'DESK-03') throw new Error();
    const { schema, reference, platform, sidecarReady, retryCount, secretsIncluded } = report;
    const data = JSON.stringify({ schema, reference, platform, sidecarReady, retryCount, secretsIncluded }, null, 2);
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([data], { type: 'application/json' }));
    link.download = 'desktop-diagnostics.json';
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    const preview = getEl('diagnostics-preview');
    if (preview) {
      preview.hidden = false;
      preview.textContent = data;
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

  getEl('btn-prepare-profile').addEventListener('click', () => void handlePrepareProfile());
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
  const run = ++attempt;
  armStallWatchdog();
  if (invoke && !await inspectMigrationNotice(invoke, run)) return;
  await pollSidecarReady(run);
}

void bootDesktop();
