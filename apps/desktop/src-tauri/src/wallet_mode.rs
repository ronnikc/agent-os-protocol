// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

//! Phase 38 Sprint 38.0.8 — Lightweight Desktop Agent Wallet Mode (`--wallet-only`),
//! Persistent Emergency Pause-All, Close-to-Tray Semantics, and Bounded Transaction History (`R-23`).

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

pub const MAX_WALLET_HISTORY_ITEMS: usize = 50;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WalletModeStatus {
    pub wallet_only_mode: bool,
    pub locked: bool,
    pub requests_paused: bool,
    pub close_to_tray: bool,
    pub launch_at_login: bool,
    pub pending_approvals: usize,
    pub automatic_spend_limit_usd: u64,
    pub automatic_spend_label: String,
    pub clean_quit_requested: bool,
}

impl Default for WalletModeStatus {
    fn default() -> Self {
        Self {
            wallet_only_mode: false,
            // Locked-by-default invariant: startup ALWAYS begins with signing authority locked.
            locked: true,
            requests_paused: false,
            close_to_tray: false,
            // Opt-in start-locked-at-login defaults strictly to false.
            launch_at_login: false,
            pending_approvals: 0,
            // Browse-Only $0 automatic spending default.
            automatic_spend_limit_usd: 0,
            automatic_spend_label: format_automatic_spend_label(0),
            clean_quit_requested: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WalletHistoryEntry {
    pub operation_id: String,
    pub summary: String,
    pub recipient: String,
    pub network: String,
    pub amount_label: String,
    pub payment_status: String,
    pub delivery_status: String,
    pub recovery_status: String,
    pub recorded_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WalletHistoryPage {
    pub items: Vec<WalletHistoryEntry>,
    pub total: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedWalletPrefs {
    requests_paused: bool,
    close_to_tray: bool,
    launch_at_login: bool,
}

#[derive(Clone)]
pub struct WalletModeState {
    status: Arc<Mutex<WalletModeStatus>>,
    history: Arc<Mutex<Vec<WalletHistoryEntry>>>,
    state_file: Arc<Mutex<Option<PathBuf>>>,
}

impl Default for WalletModeState {
    fn default() -> Self {
        Self {
            status: Arc::new(Mutex::new(WalletModeStatus::default())),
            history: Arc::new(Mutex::new(Vec::new())),
            state_file: Arc::new(Mutex::new(None)),
        }
    }
}

impl WalletModeState {
    pub fn new_with_args(args: &[String], state_dir: Option<&Path>) -> Self {
        let state = Self::default();
        let wallet_only = cfg!(feature = "wallet-only") || parse_wallet_only_flag(args);
        if let Ok(mut guard) = state.status.lock() {
            guard.wallet_only_mode = wallet_only;
            // Startup invariant: signing authority ALWAYS starts locked.
            guard.locked = true;
        }
        if let Some(dir) = state_dir {
            let path = dir.join("wallet-mode-state.json");
            if let Ok(mut fp) = state.state_file.lock() {
                *fp = Some(path.clone());
            }
            state.load_persisted_prefs(&path);
        }
        state
    }

    fn load_persisted_prefs(&self, path: &Path) {
        let prefs = match fs::read_to_string(path) {
            Ok(raw) => serde_json::from_str::<PersistedWalletPrefs>(&raw).ok(),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return,
            Err(_) => None,
        };
        if let Ok(mut guard) = self.status.lock() {
            guard.locked = true;
            guard.requests_paused = true;
            if let Some(prefs) = prefs {
                guard.requests_paused = prefs.requests_paused;
                guard.close_to_tray = prefs.close_to_tray;
                guard.launch_at_login = prefs.launch_at_login;
            }
        }
    }

    fn persist_prefs(&self, snapshot: &WalletModeStatus) -> Result<(), String> {
        let path_opt = self.state_file.lock().ok().and_then(|g| g.clone());
        let Some(path) = path_opt else {
            return Ok(());
        };
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("WALLET_STATE_DIR_ERROR: {e}"))?;
        }
        let prefs = PersistedWalletPrefs {
            requests_paused: snapshot.requests_paused,
            close_to_tray: snapshot.close_to_tray,
            launch_at_login: snapshot.launch_at_login,
        };
        let encoded = serde_json::to_string_pretty(&prefs)
            .map_err(|e| format!("WALLET_STATE_SERIALIZE_ERROR: {e}"))?;
        let staged = path.with_extension(format!("{}.tmp", std::process::id()));
        fs::write(&staged, encoded)
            .and_then(|_| fs::rename(&staged, &path))
            .map_err(|_| "WALLET_STATE_WRITE_ERROR: Cannot save wallet preferences.".to_string())
    }

    pub fn snapshot(&self) -> WalletModeStatus {
        self.status
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    pub fn set_locked(&self, locked: bool) -> WalletModeStatus {
        if let Ok(mut guard) = self.status.lock() {
            guard.locked = locked;
            return guard.clone();
        }
        WalletModeStatus::default()
    }

    // Serialize read/modify/persist. Never resume after a failed write.
    fn update_prefs(&self, change: impl FnOnce(&mut WalletModeStatus)) -> Result<WalletModeStatus, String> {
        let mut guard = self.status.lock().map_err(|_| "WALLET_STATE_LOCK_POISONED".to_string())?;
        let mut next = guard.clone();
        change(&mut next);
        self.persist_prefs(&next)?;
        *guard = next.clone();
        Ok(next)
    }

    pub fn set_requests_paused(&self, paused: bool) -> Result<WalletModeStatus, String> {
        self.update_prefs(|s| {
            s.requests_paused = paused;
            if paused { s.locked = true; }
        })
    }

    pub fn set_close_to_tray(&self, enabled: bool) -> Result<WalletModeStatus, String> {
        self.update_prefs(|s| s.close_to_tray = enabled)
    }

    pub fn set_launch_at_login(&self, enabled: bool) -> Result<WalletModeStatus, String> {
        self.update_prefs(|s| s.launch_at_login = enabled)
    }

    pub fn set_pending_approvals(&self, count: usize) -> WalletModeStatus {
        if let Ok(mut guard) = self.status.lock() {
            guard.pending_approvals = count;
            return guard.clone();
        }
        WalletModeStatus::default()
    }

    pub fn request_clean_quit(&self) -> WalletModeStatus {
        if let Ok(mut guard) = self.status.lock() {
            guard.locked = true;
            guard.clean_quit_requested = true;
            return guard.clone();
        }
        WalletModeStatus::default()
    }

    pub fn should_hide_window_on_close(&self) -> bool {
        let snap = self.snapshot();
        should_hide_to_tray_on_close(
            snap.close_to_tray,
            snap.launch_at_login || snap.wallet_only_mode,
            snap.clean_quit_requested,
        )
    }

    pub fn record_history_entry(&self, entry: WalletHistoryEntry) {
        if let Ok(mut guard) = self.history.lock() {
            guard.insert(0, entry);
            if guard.len() > 250 {
                guard.truncate(250);
            }
        }
    }

    pub fn list_history(&self, limit: Option<usize>) -> WalletHistoryPage {
        let bounded = limit
            .unwrap_or(MAX_WALLET_HISTORY_ITEMS)
            .clamp(1, MAX_WALLET_HISTORY_ITEMS);
        let Ok(guard) = self.history.lock() else {
            return WalletHistoryPage {
                items: Vec::new(),
                total: 0,
            };
        };
        let total = guard.len();
        let items = guard.iter().take(bounded).cloned().collect();
        WalletHistoryPage { items, total }
    }
}

/// Returns `true` when the desktop app was started in lightweight `--wallet-only` mode,
/// which skips spawning the full Workbench Node.js sidecar.
pub fn parse_wallet_only_flag(args: &[String]) -> bool {
    args.iter().any(|arg| arg == "--wallet-only")
}

/// Returns `true` when closing the wallet window should hide to the system tray / menu bar
/// instead of exiting: requires explicit close-to-tray opt-in, active background/wallet mode,
/// and that clean quit was NOT requested.
pub fn should_hide_to_tray_on_close(
    close_to_tray: bool,
    background_mode_active: bool,
    clean_quit_requested: bool,
) -> bool {
    close_to_tray && background_mode_active && !clean_quit_requested
}

pub fn format_wallet_open_label() -> String {
    "Open Agent Wallet".to_string()
}

pub fn format_wallet_pending_label(count: usize) -> String {
    format!("Pending approval requests ({count})")
}

pub fn format_automatic_spend_label(limit_usd: u64) -> String {
    if limit_usd == 0 {
        "Automatic spend: $0 · Off".to_string()
    } else {
        format!("Automatic spend: ${limit_usd} cap")
    }
}

pub fn format_wallet_pause_label(paused: bool) -> String {
    if paused {
        "Resume requests (All paused)".to_string()
    } else {
        "Pause all requests".to_string()
    }
}

pub fn format_wallet_autostart_label(enabled: bool) -> String {
    if enabled {
        "✓ Start locked at login".to_string()
    } else {
        "Start locked at login".to_string()
    }
}

pub fn format_wallet_quit_label() -> String {
    "Quit wallet".to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_wallet_only_cli_flag_accurately() {
        assert!(parse_wallet_only_flag(&[
            "agent-os-desktop".into(),
            "--wallet-only".into(),
            "--minimized".into(),
        ]));
        assert!(!parse_wallet_only_flag(&[
            "agent-os-desktop".into(),
            "--minimized".into(),
        ]));
    }

    #[test]
    fn enforces_locked_and_autostart_off_defaults() {
        let state = WalletModeState::new_with_args(&["bin".into(), "--wallet-only".into()], None);
        let snap = state.snapshot();
        assert!(snap.wallet_only_mode);
        assert!(snap.locked, "startup must always begin locked");
        assert!(!snap.launch_at_login, "start locked at login must default false");
        assert!(!snap.requests_paused);
        assert_eq!(snap.automatic_spend_limit_usd, 0);
        assert_eq!(snap.automatic_spend_label, "Automatic spend: $0 · Off");
    }

    #[test]
    fn persists_pause_all_across_restarts_and_re_locks() {
        let dir = std::env::temp_dir().join(format!(
            "agent-os-wallet-mode-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let state1 = WalletModeState::new_with_args(&["bin".into(), "--wallet-only".into()], Some(&dir));
        state1.set_locked(false);
        let paused = state1.set_requests_paused(true).unwrap();
        assert!(paused.requests_paused);
        assert!(paused.locked, "emergency pause-all must lock immediately");

        // Simulate restart reading same state directory
        let state2 = WalletModeState::new_with_args(&["bin".into(), "--wallet-only".into()], Some(&dir));
        let restored = state2.snapshot();
        assert!(restored.requests_paused, "pause-all must persist across restarts");
        assert!(restored.locked, "restart must stay locked");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn close_to_tray_and_clean_quit_transitions() {
        assert!(!should_hide_to_tray_on_close(false, true, false));
        assert!(!should_hide_to_tray_on_close(true, false, false));
        assert!(should_hide_to_tray_on_close(true, true, false));
        assert!(!should_hide_to_tray_on_close(true, true, true));

        let state = WalletModeState::new_with_args(&["bin".into(), "--wallet-only".into()], None);
        state.set_close_to_tray(true).unwrap();
        assert!(state.should_hide_window_on_close());

        let quit = state.request_clean_quit();
        assert!(quit.clean_quit_requested);
        assert!(quit.locked);
        assert!(!state.should_hide_window_on_close());
    }

    #[test]
    fn bounded_history_returns_items_and_total_per_r23() {
        let state = WalletModeState::default();
        for i in 0..75 {
            state.record_history_entry(WalletHistoryEntry {
                operation_id: format!("op_{i}"),
                summary: format!("Order {i}"),
                recipient: "4UC8o4m8AgTxt5VBFbcWOtmhJQhZoJpSyuNXvwSNZkLMJjQnZo".into(),
                network: "ccd:mainnet".into(),
                amount_label: "0.25 CCD".into(),
                payment_status: "settled".into(),
                delivery_status: "delivered".into(),
                recovery_status: "not_needed".into(),
                recorded_at_ms: 1_700_000_000_000 + i as u64,
            });
        }
        let page = state.list_history(Some(100));
        assert_eq!(page.total, 75);
        assert_eq!(page.items.len(), MAX_WALLET_HISTORY_ITEMS);
        assert_eq!(page.items[0].operation_id, "op_74");
    }

    #[test]
    fn formats_wallet_tray_labels_cleanly() {
        assert_eq!(format_wallet_open_label(), "Open Agent Wallet");
        assert_eq!(format_wallet_pending_label(2), "Pending approval requests (2)");
        assert_eq!(format_automatic_spend_label(0), "Automatic spend: $0 · Off");
        assert_eq!(format_wallet_pause_label(false), "Pause all requests");
        assert_eq!(format_wallet_pause_label(true), "Resume requests (All paused)");
        assert_eq!(format_wallet_autostart_label(false), "Start locked at login");
        assert_eq!(format_wallet_autostart_label(true), "✓ Start locked at login");
        assert_eq!(format_wallet_quit_label(), "Quit wallet");
    }

    #[test]
    fn unreadable_settings_pause_and_failed_write_never_resumes() {
        let dir = std::env::temp_dir().join(format!("aos-prefs-{}", std::process::id()));
        let file = dir.join("wallet-mode-state.json");
        fs::create_dir_all(&file).unwrap();
        let state = WalletModeState::new_with_args(&[], Some(&dir));
        assert!(state.snapshot().requests_paused);
        assert!(state.set_requests_paused(false).is_err());
        assert!(state.snapshot().requests_paused);
        fs::remove_dir_all(dir).unwrap();
    }
}
