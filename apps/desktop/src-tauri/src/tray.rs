// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

//! Native OS system tray daemon setup (Phase 14 / AO-14D):
//! - Open Agent OS / Open in System Browser / Quit
//! - Background Agents: Active / Pause All (instant kill switch)
//! - Pending Approvals (N) badge & approval deep-link routing
//! - Launch Minimized at Login (`tauri-plugin-autostart`)

use crate::device_auth::{DeviceAuthState, RelockTrigger};
use crate::sidecar::SidecarState;
use crate::wallet_mode::{
    format_automatic_spend_label, format_wallet_autostart_label, format_wallet_open_label,
    format_wallet_pause_label, format_wallet_pending_label, format_wallet_quit_label,
    WalletModeState,
};
use serde::{Deserialize, Serialize};
use std::sync::{Arc, Mutex};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_opener::OpenerExt;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TrayDaemonStatus {
    pub background_paused: bool,
    pub pending_approvals: usize,
    pub launch_at_login: bool,
}

impl Default for TrayDaemonStatus {
    fn default() -> Self {
        Self {
            background_paused: false,
            pending_approvals: 0,
            launch_at_login: false,
        }
    }
}

#[derive(Default, Clone)]
pub struct TrayDaemonState {
    inner: Arc<Mutex<TrayDaemonStatus>>,
}

impl TrayDaemonState {
    pub fn snapshot(&self) -> TrayDaemonStatus {
        self.inner.lock().map(|g| g.clone()).unwrap_or_default()
    }

    pub fn set_status(&self, background_paused: bool, pending_approvals: usize) -> TrayDaemonStatus {
        if let Ok(mut guard) = self.inner.lock() {
            guard.background_paused = background_paused;
            guard.pending_approvals = pending_approvals;
            return guard.clone();
        }
        TrayDaemonStatus::default()
    }

    pub fn toggle_background_paused(&self) -> bool {
        if let Ok(mut guard) = self.inner.lock() {
            guard.background_paused = !guard.background_paused;
            return guard.background_paused;
        }
        false
    }

    pub fn set_launch_at_login(&self, enabled: bool) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.launch_at_login = enabled;
        }
    }
}

pub fn format_background_toggle_label(paused: bool) -> String {
    if paused {
        "Background Agents: Paused (Click to Resume)".to_string()
    } else {
        "Background Agents: Active (Click to Pause All)".to_string()
    }
}

pub fn format_pending_approvals_label(count: usize) -> String {
    format!("Pending Approvals ({count})")
}

pub fn format_autostart_label(enabled: bool) -> String {
    if enabled {
        "✓ Launch Minimized at Login".to_string()
    } else {
        "Launch Minimized at Login".to_string()
    }
}

/// Parse an `agent-os://open-approval?request_id=<id>` deep-link URI.
pub fn parse_approval_deep_link(url: &str) -> Option<String> {
    let trimmed = url.trim();
    if !trimmed.starts_with("agent-os://open-approval") {
        return None;
    }
    let query = trimmed.split_once('?')?.1;
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == "request_id" && !v.trim().is_empty() {
                return Some(v.trim().to_string());
            }
        }
    }
    None
}

pub fn should_start_minimized(args: &[String]) -> bool {
    args.iter().any(|a| a == "--minimized")
}

pub fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let autostart_enabled = app.autolaunch().is_enabled().unwrap_or(false);
    if let Some(tray_state) = app.try_state::<TrayDaemonState>() {
        tray_state.set_launch_at_login(autostart_enabled);
    }

    let status = app
        .try_state::<TrayDaemonState>()
        .map(|s| s.snapshot())
        .unwrap_or_default();

    let open_item = MenuItem::with_id(app, "open", "Open Agent OS", true, None::<&str>)?;
    let bg_toggle_item = MenuItem::with_id(
        app,
        "toggle_background",
        format_background_toggle_label(status.background_paused),
        true,
        None::<&str>,
    )?;
    let approvals_item = MenuItem::with_id(
        app,
        "pending_approvals",
        format_pending_approvals_label(status.pending_approvals),
        true,
        None::<&str>,
    )?;
    let autostart_item = MenuItem::with_id(
        app,
        "toggle_autostart",
        format_autostart_label(autostart_enabled),
        true,
        None::<&str>,
    )?;
    let browser_item = MenuItem::with_id(app, "open_browser", "Open in System Browser", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, "quit", "Quit Agent OS", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &open_item,
            &bg_toggle_item,
            &approvals_item,
            &autostart_item,
            &browser_item,
            &quit_item,
        ],
    )?;

    let bg_item_handle = bg_toggle_item.clone();
    let autostart_item_handle = autostart_item.clone();

    let mut builder = TrayIconBuilder::new()
        .menu(&menu)
        .tooltip("Agent OS Protocol — Sovereign Background Daemon")
        .on_menu_event(move |app, event| match event.id.as_ref() {
            "open" => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
            "toggle_background" => {
                if let Some(tray_state) = app.try_state::<TrayDaemonState>() {
                    let now_paused = tray_state.toggle_background_paused();
                    let _ = bg_item_handle.set_text(format_background_toggle_label(now_paused));
                    let _ = app.emit("tray-toggle-background-agents", now_paused);
                }
            }
            "pending_approvals" => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
                let _ = app.emit("open-approvals-modal", "tray");
            }
            "toggle_autostart" => {
                let manager = app.autolaunch();
                let currently_enabled = manager.is_enabled().unwrap_or(false);
                let next_enabled = if currently_enabled {
                    let _ = manager.disable();
                    false
                } else {
                    let _ = manager.enable();
                    true
                };
                if let Some(tray_state) = app.try_state::<TrayDaemonState>() {
                    tray_state.set_launch_at_login(next_enabled);
                }
                let _ = autostart_item_handle.set_text(format_autostart_label(next_enabled));
            }
            "open_browser" => {
                if let Some(state) = app.try_state::<SidecarState>() {
                    if let Some(info) = state.get_info() {
                        let url = match info.token {
                            Some(tok) => format!("http://127.0.0.1:{}/?token={tok}", info.panel_port),
                            None => format!("http://127.0.0.1:{}/", info.panel_port),
                        };
                        let _ = app.opener().open_url(url, None::<&str>);
                    }
                }
            }
            "quit" => {
                if let Some(state) = app.try_state::<SidecarState>() {
                    state.shutdown();
                }
                app.exit(0);
            }
            _ => {}
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    builder.build(app)?;
    Ok(())
}

/// Phase 38 Sprint 38.0.8 — Lightweight Agent Wallet system tray / menu bar / status menu.
/// Exposes Open Agent Wallet, Pending approval requests (N), Automatic spend ($0 · Off),
/// Pause all requests / Resume, opt-in Start locked at login, and Quit wallet.
pub fn setup_wallet_tray(app: &AppHandle) -> tauri::Result<()> {
    let autostart_enabled = app.autolaunch().is_enabled().unwrap_or(false);
    if let Some(wallet_state) = app.try_state::<WalletModeState>() {
        let _ = wallet_state.set_launch_at_login(autostart_enabled);
    }

    let status = app
        .try_state::<WalletModeState>()
        .map(|s| s.snapshot())
        .unwrap_or_default();

    let open_item = MenuItem::with_id(app, "wallet_open", format_wallet_open_label(), true, None::<&str>)?;
    let pending_item = MenuItem::with_id(
        app,
        "wallet_pending",
        format_wallet_pending_label(status.pending_approvals),
        true,
        None::<&str>,
    )?;
    let spend_item = MenuItem::with_id(
        app,
        "wallet_spend",
        format_automatic_spend_label(status.automatic_spend_limit_usd),
        false,
        None::<&str>,
    )?;
    let pause_item = MenuItem::with_id(
        app,
        "wallet_pause",
        format_wallet_pause_label(status.requests_paused),
        true,
        None::<&str>,
    )?;
    let autostart_item = MenuItem::with_id(
        app,
        "wallet_autostart",
        format_wallet_autostart_label(autostart_enabled),
        true,
        None::<&str>,
    )?;
    let quit_item = MenuItem::with_id(app, "wallet_quit", format_wallet_quit_label(), true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &open_item,
            &pending_item,
            &spend_item,
            &pause_item,
            &autostart_item,
            &quit_item,
        ],
    )?;

    let pause_item_handle = pause_item.clone();
    let autostart_item_handle = autostart_item.clone();

    let mut builder = TrayIconBuilder::new()
        .menu(&menu)
        .tooltip("Agent OS Wallet — Locked by default · Automatic spend $0")
        .on_menu_event(move |app, event| match event.id.as_ref() {
            "wallet_open" => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
            "wallet_pending" => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
                let _ = app.emit("open-approval-review", "tray");
            }
            "wallet_pause" => {
                if let Some(wallet_state) = app.try_state::<WalletModeState>() {
                    let next_paused = !wallet_state.snapshot().requests_paused;
                    if let Ok(updated) = wallet_state.set_requests_paused(next_paused) {
                        if updated.requests_paused {
                            if let Some(auth) = app.try_state::<DeviceAuthState>() {
                                auth.trigger_relock(RelockTrigger::PauseAll);
                            }
                        }
                        let _ = pause_item_handle.set_text(format_wallet_pause_label(updated.requests_paused));
                        let _ = app.emit("wallet-pause-changed", updated);
                    }
                }
            }
            "wallet_autostart" => {
                let manager = app.autolaunch();
                let currently_enabled = manager.is_enabled().unwrap_or(false);
                let next_enabled = if currently_enabled {
                    let _ = manager.disable();
                    false
                } else {
                    let _ = manager.enable();
                    true
                };
                if let Some(wallet_state) = app.try_state::<WalletModeState>() {
                    let _ = wallet_state.set_launch_at_login(next_enabled);
                }
                let _ = autostart_item_handle.set_text(format_wallet_autostart_label(next_enabled));
            }
            "wallet_quit" => {
                if let Some(auth) = app.try_state::<DeviceAuthState>() {
                    auth.trigger_relock(RelockTrigger::AppRestart);
                }
                if let Some(wallet_state) = app.try_state::<WalletModeState>() {
                    wallet_state.request_clean_quit();
                }
                if let Some(state) = app.try_state::<SidecarState>() {
                    state.shutdown();
                }
                app.exit(0);
            }
            _ => {}
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    builder.build(app)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tray_state_toggles_kill_switch_and_counts_approvals() {
        let state = TrayDaemonState::default();
        assert!(!state.snapshot().background_paused);
        assert_eq!(state.snapshot().pending_approvals, 0);

        let paused = state.toggle_background_paused();
        assert!(paused);
        assert_eq!(
            format_background_toggle_label(paused),
            "Background Agents: Paused (Click to Resume)"
        );

        let updated = state.set_status(false, 3);
        assert!(!updated.background_paused);
        assert_eq!(updated.pending_approvals, 3);
        assert_eq!(format_pending_approvals_label(3), "Pending Approvals (3)");
    }

    #[test]
    fn parses_approval_deep_links_and_rejects_invalid_urls() {
        assert_eq!(
            parse_approval_deep_link("agent-os://open-approval?request_id=req_12345"),
            Some("req_12345".to_string())
        );
        assert_eq!(
            parse_approval_deep_link("agent-os://open-approval?foo=1&request_id=req_abc"),
            Some("req_abc".to_string())
        );
        assert_eq!(parse_approval_deep_link("https://evil.example/?request_id=req_1"), None);
        assert_eq!(parse_approval_deep_link("agent-os://open-approval"), None);
    }

    #[test]
    fn detects_minimized_autostart_flag() {
        assert!(should_start_minimized(&[
            "agent-os-desktop".to_string(),
            "--minimized".to_string()
        ]));
        assert!(!should_start_minimized(&["agent-os-desktop".to_string()]));
    }
}
