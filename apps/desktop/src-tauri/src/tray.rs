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

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TrayDaemonStatus {
    pub background_paused: bool,
    pub pending_approvals: usize,
    pub launch_at_login: bool,
    #[serde(default)]
    pub stalled_work_count: usize,
    #[serde(default)]
    pub confirmed_spend_label: String,
    #[serde(default)]
    pub reserved_spend_label: String,
    #[serde(default)]
    pub quota_status_label: String,
    #[serde(default)]
    pub gpu_thermal_label: Option<String>,
    /// Phase 60 (`V9-18`) — Optional Local Inference Compositor telemetry label (`unavailable` when absent).
    #[serde(default)]
    pub local_compositor_label: Option<String>,
    #[serde(default)]
    pub observed_at: Option<String>,
    /// Phase 54 (P25) — Optional hideable Quick-Dictate Desktop widget (OFF/hidden by default; VOICE_CANNOT_SIGN).
    #[serde(default)]
    pub quick_dictate_visible: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct TrayDecisionCockpitInput {
    #[serde(default)]
    pub background_paused: bool,
    #[serde(default)]
    pub pending_approvals: usize,
    #[serde(default)]
    pub stalled_work_count: usize,
    #[serde(default)]
    pub confirmed_spend_label: String,
    #[serde(default)]
    pub reserved_spend_label: String,
    #[serde(default)]
    pub quota_status_label: String,
    #[serde(default)]
    pub gpu_thermal_label: Option<String>,
    /// Phase 60 (`V9-18`) — Optional Local Inference Compositor telemetry label (`unavailable` when absent).
    #[serde(default)]
    pub local_compositor_label: Option<String>,
    #[serde(default)]
    pub observed_at: Option<String>,
}

impl Default for TrayDaemonStatus {
    fn default() -> Self {
        Self {
            background_paused: false,
            pending_approvals: 0,
            launch_at_login: false,
            stalled_work_count: 0,
            confirmed_spend_label: "unavailable".to_string(),
            reserved_spend_label: "unavailable".to_string(),
            quota_status_label: "Provider limits: unavailable".to_string(),
            gpu_thermal_label: None,
            local_compositor_label: None,
            observed_at: None,
            quick_dictate_visible: false,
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

    /// Phase 48 / Sprint 48.0.4 — Updates the full decision cockpit snapshot displayed in the tray.
    pub fn set_decision_cockpit(&self, input: TrayDecisionCockpitInput) -> TrayDaemonStatus {
        if let Ok(mut guard) = self.inner.lock() {
            guard.background_paused = input.background_paused;
            guard.pending_approvals = input.pending_approvals;
            guard.stalled_work_count = input.stalled_work_count;
            guard.confirmed_spend_label = if input.confirmed_spend_label.trim().is_empty() {
                "unavailable".to_string()
            } else {
                input.confirmed_spend_label
            };
            guard.reserved_spend_label = if input.reserved_spend_label.trim().is_empty() {
                "unavailable".to_string()
            } else {
                input.reserved_spend_label
            };
            guard.quota_status_label = if input.quota_status_label.trim().is_empty() {
                "Provider limits: unavailable".to_string()
            } else {
                input.quota_status_label
            };
            guard.gpu_thermal_label = input
                .gpu_thermal_label
                .and_then(|s| if s.trim().is_empty() { None } else { Some(s) });
            guard.local_compositor_label = input
                .local_compositor_label
                .and_then(|s| if s.trim().is_empty() { None } else { Some(s) });
            guard.observed_at = input
                .observed_at
                .and_then(|s| if s.trim().is_empty() { None } else { Some(s) });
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

    /// Phase 54 (P25) — Toggles optional Quick-Dictate widget visibility (drafts only; never signs).
    pub fn toggle_quick_dictate_visible(&self) -> bool {
        if let Ok(mut guard) = self.inner.lock() {
            guard.quick_dictate_visible = !guard.quick_dictate_visible;
            return guard.quick_dictate_visible;
        }
        false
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

pub fn format_stalled_work_label(count: usize) -> String {
    if count == 0 {
        "Active Work: Healthy (0 stalled)".to_string()
    } else {
        format!("Stalled Work Alert ({count}) — Inspect")
    }
}

pub fn format_spend_cockpit_label(confirmed: &str, reserved: &str) -> String {
    let c = if confirmed.trim().is_empty() {
        "unavailable"
    } else {
        confirmed.trim()
    };
    let r = if reserved.trim().is_empty() {
        "unavailable"
    } else {
        reserved.trim()
    };
    format!("Spend: {c} · Reserved: {r}")
}

pub fn format_quota_status_label(label: &str, observed_at: Option<&str>) -> String {
    let base = if label.trim().is_empty() {
        "Provider limits: unavailable"
    } else {
        label.trim()
    };
    match observed_at.map(str::trim).filter(|s| !s.is_empty()) {
        Some(ts) if !base.contains(ts) => format!("{base} · observed {ts}"),
        _ => base.to_string(),
    }
}

/// Optional GPU thermal sensor label — always reports `unavailable` when unsupported or absent.
pub fn format_gpu_thermal_label(thermal: Option<&str>) -> String {
    match thermal.map(str::trim).filter(|s| !s.is_empty()) {
        Some(val) => format!("GPU thermal: {val}"),
        None => "GPU thermal: unavailable".to_string(),
    }
}

/// Phase 60 (`V9-18`) — Local Inference Compositor status label (`unavailable` when absent).
pub fn format_local_compositor_label(compositor: Option<&str>) -> String {
    match compositor.map(str::trim).filter(|s| !s.is_empty()) {
        Some(val) => format!("Local compositor: {val}"),
        None => "Local compositor: unavailable".to_string(),
    }
}

/// Phase 54 (P25) — Optional hideable Quick-Dictate tray toggle label (strictly drafts only; VOICE_CANNOT_SIGN).
pub fn format_quick_dictate_label(visible: bool) -> String {
    if visible {
        "Quick-Dictate Widget: Shown (Drafts Only · VOICE_CANNOT_SIGN)".to_string()
    } else {
        "Quick-Dictate Widget: Hidden (Drafts Only)".to_string()
    }
}

pub struct TrayMenu {
    bg_toggle: MenuItem<tauri::Wry>,
    approvals: MenuItem<tauri::Wry>,
    stalled: MenuItem<tauri::Wry>,
    spend: MenuItem<tauri::Wry>,
    quota: MenuItem<tauri::Wry>,
    thermal: MenuItem<tauri::Wry>,
    local_compositor: MenuItem<tauri::Wry>,
    quick_dictate: MenuItem<tauri::Wry>,
}

impl TrayMenu {
    pub fn sync(&self, status: &TrayDaemonStatus) {
        let _ = self
            .bg_toggle
            .set_text(format_background_toggle_label(status.background_paused));
        let _ = self
            .approvals
            .set_text(format_pending_approvals_label(status.pending_approvals));
        let _ = self
            .stalled
            .set_text(format_stalled_work_label(status.stalled_work_count));
        let _ = self.spend.set_text(format_spend_cockpit_label(
            &status.confirmed_spend_label,
            &status.reserved_spend_label,
        ));
        let _ = self.quota.set_text(format_quota_status_label(
            &status.quota_status_label,
            status.observed_at.as_deref(),
        ));
        let _ = self
            .thermal
            .set_text(format_gpu_thermal_label(status.gpu_thermal_label.as_deref()));
        let _ = self
            .local_compositor
            .set_text(format_local_compositor_label(
                status.local_compositor_label.as_deref(),
            ));
        let _ = self
            .quick_dictate
            .set_text(format_quick_dictate_label(status.quick_dictate_visible));
    }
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
    let stalled_item = MenuItem::with_id(
        app,
        "stalled_work",
        format_stalled_work_label(status.stalled_work_count),
        true,
        None::<&str>,
    )?;
    let spend_item = MenuItem::with_id(
        app,
        "spend_cockpit",
        format_spend_cockpit_label(&status.confirmed_spend_label, &status.reserved_spend_label),
        false,
        None::<&str>,
    )?;
    let quota_item = MenuItem::with_id(
        app,
        "quota_status",
        format_quota_status_label(&status.quota_status_label, status.observed_at.as_deref()),
        false,
        None::<&str>,
    )?;
    let thermal_item = MenuItem::with_id(
        app,
        "gpu_thermal",
        format_gpu_thermal_label(status.gpu_thermal_label.as_deref()),
        false,
        None::<&str>,
    )?;
    let local_compositor_item = MenuItem::with_id(
        app,
        "local_compositor",
        format_local_compositor_label(status.local_compositor_label.as_deref()),
        false,
        None::<&str>,
    )?;
    let quick_dictate_item = MenuItem::with_id(
        app,
        "toggle_quick_dictate",
        format_quick_dictate_label(status.quick_dictate_visible),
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
    let wallet_item = MenuItem::with_id(app, "open_wallet", "Open Wallet", true, None::<&str>)?;
    let browser_item = MenuItem::with_id(app, "open_browser", "Open in System Browser", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, "quit", "Quit Agent OS", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &open_item,
            &bg_toggle_item,
            &approvals_item,
            &stalled_item,
            &spend_item,
            &quota_item,
            &thermal_item,
            &local_compositor_item,
            &quick_dictate_item,
            &autostart_item,
            &wallet_item,
            &browser_item,
            &quit_item,
        ],
    )?;

    let bg_item_handle = bg_toggle_item.clone();
    let quick_dictate_item_handle = quick_dictate_item.clone();
    let autostart_item_handle = autostart_item.clone();
    app.manage(TrayMenu {
        bg_toggle: bg_toggle_item,
        approvals: approvals_item,
        stalled: stalled_item,
        spend: spend_item,
        quota: quota_item,
        thermal: thermal_item,
        local_compositor: local_compositor_item,
        quick_dictate: quick_dictate_item,
    });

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
                    let requested = !tray_state.snapshot().background_paused;
                    // A menu click requests a change. Only a confirmed server snapshot may show it.
                    let _ = bg_item_handle.set_text("Checking background status...");
                    let _ = app.emit("tray-toggle-background-agents", requested);
                }
            }
            "open_wallet" => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
                let _ = app.emit("open-desktop-wallet", "tray");
            }
            "pending_approvals" => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
                let _ = app.emit("open-approvals-modal", "tray");
            }
            "stalled_work" => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
                let _ = app.emit("open-stalled-work", "tray");
            }
            "toggle_quick_dictate" => {
                if let Some(tray_state) = app.try_state::<TrayDaemonState>() {
                    let visible = tray_state.toggle_quick_dictate_visible();
                    let _ = quick_dictate_item_handle.set_text(format_quick_dictate_label(visible));
                    let _ = app.emit("tray-toggle-quick-dictate", visible);
                }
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
                        let _ = open::that_detached(url);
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
pub struct WalletMenu {
    pending: MenuItem<tauri::Wry>,
    pause: MenuItem<tauri::Wry>,
    login: MenuItem<tauri::Wry>,
}

impl WalletMenu {
    pub fn sync(&self, status: &crate::wallet_mode::WalletModeStatus) {
        let _ = self.pending.set_text(format_wallet_pending_label(status.pending_approvals));
        let _ = self.pause.set_text(format_wallet_pause_label(status.requests_paused));
        let _ = self.login.set_text(format_wallet_autostart_label(status.launch_at_login));
    }
}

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

    app.manage(WalletMenu { pending: pending_item, pause: pause_item, login: autostart_item });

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
                let handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(msg) = crate::open_wallet_review(handle.clone(), None).await {
                        let _ = handle.emit("wallet-review-error", msg);
                    }
                });
            }
            "wallet_pause" => {
                let state = app.state::<WalletModeState>();
                let paused = !state.snapshot().requests_paused;
                if let Err(msg) = crate::set_wallet_requests_paused(app.clone(), state, app.state(), paused) {
                    let _ = app.emit("wallet-review-error", msg);
                }
            }
            "wallet_autostart" => {
                let enabled = !app.state::<WalletModeState>().snapshot().launch_at_login;
                if let Err(msg) = crate::set_wallet_autostart(app.clone(), enabled) {
                    let _ = app.emit("wallet-review-error", msg);
                }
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

    #[test]
    fn updates_decision_cockpit_and_formats_truthful_unavailable_labels() {
        let state = TrayDaemonState::default();
        assert_eq!(state.snapshot().confirmed_spend_label, "unavailable");
        assert_eq!(format_spend_cockpit_label("", ""), "Spend: unavailable · Reserved: unavailable");
        assert_eq!(format_gpu_thermal_label(None), "GPU thermal: unavailable");
        assert_eq!(format_gpu_thermal_label(Some("  ")), "GPU thermal: unavailable");
        assert_eq!(format_stalled_work_label(0), "Active Work: Healthy (0 stalled)");

        let updated = state.set_decision_cockpit(TrayDecisionCockpitInput {
            background_paused: false,
            pending_approvals: 2,
            stalled_work_count: 1,
            confirmed_spend_label: "$1.25 (reported)".to_string(),
            reserved_spend_label: "$0.50 (estimated)".to_string(),
            quota_status_label: "Anthropic: stale (reset unavailable)".to_string(),
            gpu_thermal_label: None,
            local_compositor_label: None,
            observed_at: Some("2026-12-27T12:00:00Z".to_string()),
        });
        assert_eq!(updated.pending_approvals, 2);
        assert_eq!(updated.stalled_work_count, 1);
        assert_eq!(format_stalled_work_label(updated.stalled_work_count), "Stalled Work Alert (1) — Inspect");
        assert_eq!(
            format_spend_cockpit_label(&updated.confirmed_spend_label, &updated.reserved_spend_label),
            "Spend: $1.25 (reported) · Reserved: $0.50 (estimated)"
        );
        assert_eq!(
            format_quota_status_label(&updated.quota_status_label, updated.observed_at.as_deref()),
            "Anthropic: stale (reset unavailable) · observed 2026-12-27T12:00:00Z"
        );
        assert_eq!(format_gpu_thermal_label(updated.gpu_thermal_label.as_deref()), "GPU thermal: unavailable");
    }

    #[test]
    fn quick_dictate_defaults_hidden_and_toggles_drafts_only() {
        let state = TrayDaemonState::default();
        assert!(!state.snapshot().quick_dictate_visible);
        assert_eq!(
            format_quick_dictate_label(false),
            "Quick-Dictate Widget: Hidden (Drafts Only)"
        );
        let shown = state.toggle_quick_dictate_visible();
        assert!(shown);
        assert!(format_quick_dictate_label(shown).contains("VOICE_CANNOT_SIGN"));
        assert!(!state.toggle_quick_dictate_visible());
    }

    #[test]
    fn local_compositor_tray_label_defaults_unavailable_and_updates() {
        let state = TrayDaemonState::default();
        assert_eq!(state.snapshot().local_compositor_label, None);
        assert_eq!(
            format_local_compositor_label(None),
            "Local compositor: unavailable"
        );
        assert_eq!(
            format_local_compositor_label(Some("   ")),
            "Local compositor: unavailable"
        );
        let updated = state.set_decision_cockpit(TrayDecisionCockpitInput {
            local_compositor_label: Some("127.0.0.1:11435 · 2 enrolled · $0".to_string()),
            ..TrayDecisionCockpitInput::default()
        });
        assert_eq!(
            format_local_compositor_label(updated.local_compositor_label.as_deref()),
            "Local compositor: 127.0.0.1:11435 · 2 enrolled · $0"
        );
    }
}
