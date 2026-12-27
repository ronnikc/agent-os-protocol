// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

//! Tauri v2 Desktop Application entrypoint for Agent OS Protocol.
//! Supports both the full Workbench Desktop mode and the lightweight `--wallet-only`
//! Agent Wallet mode (Phase 38 Sprints 38.0.8 & 38.0.9).

pub mod approval_window;
pub mod device_auth;
pub mod keychain;
pub mod os_sandbox;
pub mod sidecar;
pub mod tray;
pub mod wallet_mode;

use approval_window::{
    parse_review_only_deep_link, ApprovalDecisionOutcome, ApprovalReviewRequest, ApprovalWindowState,
    DisposableVaultImportResult, ValidatedApprovalReview,
};
use device_auth::{DeviceAuthState, DeviceAuthStatus, RelockTrigger};
use keychain::{
    clear_wallet_unlock_key, delete_os_secret, get_os_secret_status, get_wallet_keychain_status,
    seal_wallet_unlock_key, set_os_secret, unseal_wallet_unlock_key, KeychainStatus,
};
use os_sandbox::{detect_host_sandbox_status, OsSandboxStatus};
use sidecar::{
    build_sanitized_diagnostics, detect_desktop_platform_info, inspect_migration_status,
    parse_handoff_deep_link, parse_identity_callback_deep_link, resolve_node_binary,
    restore_latest_snapshot, retry_sidecar_once as retry_sidecar_once_impl, spawn_sidecar,
    DesktopPlatformInfo,
    MigrationStatusReport, ResolvedNodeBinary, RetrySidecarOutcome, SanitizedDiagnosticsReport,
    SidecarReadyInfo, SidecarState, SnapshotRestoreReport,
};
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_autostart::ManagerExt as AutostartExt;
use tray::{
    parse_approval_deep_link, should_start_minimized, TrayDaemonState, TrayDaemonStatus,
    TrayDecisionCockpitInput,
};
use wallet_mode::{
    parse_wallet_only_flag, WalletHistoryPage, WalletModeState, WalletModeStatus,
};

fn current_time_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[tauri::command]
fn get_sidecar_info(state: State<'_, SidecarState>) -> Option<SidecarReadyInfo> {
    if state.is_child_alive() { state.get_info() } else { None }
}

/// One-shot hand-off of the Panel's single-use operator pairing code to the bundled bootstrap page.
#[tauri::command]
fn take_operator_pair_code(state: State<'_, SidecarState>) -> Option<String> {
    state.take_operator_pair_code()
}

#[tauri::command]
fn get_node_runtime_info(state: State<'_, SidecarState>) -> Option<ResolvedNodeBinary> {
    state.get_node_runtime()
}

#[tauri::command]
fn retry_sidecar_once(state: State<'_, SidecarState>) -> Result<RetrySidecarOutcome, String> {
    retry_sidecar_once_impl(&state)
}

#[tauri::command]
fn get_migration_status(app: AppHandle) -> MigrationStatusReport {
    let dir = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| PathBuf::from(".agent-os-data"));
    inspect_migration_status(&dir)
}

fn with_stopped_runtime<T>(
    state: &SidecarState,
    operation: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    let busy = state.spawn_in_progress.try_lock().map_err(|_| "Startup is busy.".to_string())?;
    if *busy || state.is_child_alive() {
        return Err("Close the active runtime before repairing a profile.".into());
    }
    operation()
}

#[tauri::command]
async fn prepare_desktop_profile(app: AppHandle) -> Result<(), String> {
    let dir = app.path().app_data_dir().map_err(|_| "Profile location unavailable.".to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<SidecarState>();
        with_stopped_runtime(&state, || sidecar::prepare_profile_copy(&dir))
    }).await.map_err(|_| "Profile preparation was interrupted.".to_string())?
}

#[tauri::command]
async fn restore_profile_snapshot(
    app: AppHandle,
    snapshot_name: Option<String>,
) -> Result<SnapshotRestoreReport, String> {
    let dir = app.path().app_data_dir().map_err(|_| "Profile location unavailable.".to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<SidecarState>();
        with_stopped_runtime(&state, || restore_latest_snapshot(&dir, snapshot_name.as_deref()))
    }).await.map_err(|_| "Snapshot recovery was interrupted.".to_string())?
}

#[tauri::command]
fn export_sanitized_diagnostics(state: State<'_, SidecarState>) -> SanitizedDiagnosticsReport {
    build_sanitized_diagnostics(&state)
}

#[tauri::command]
fn get_desktop_platform_info(ready: State<'_, TrayReady>) -> DesktopPlatformInfo {
    detect_desktop_platform_info(ready.0)
}

#[tauri::command]
fn get_os_sandbox_status() -> OsSandboxStatus {
    detect_host_sandbox_status()
}

#[tauri::command]
fn keychain_set_secret(provider: String, secret: String) -> Result<KeychainStatus, String> {
    set_os_secret(&provider, &secret)
}

#[tauri::command]
fn keychain_get_status(provider: String) -> Result<KeychainStatus, String> {
    get_os_secret_status(&provider)
}

#[tauri::command]
fn keychain_delete_secret(provider: String) -> Result<bool, String> {
    delete_os_secret(&provider)
}

#[tauri::command]
fn wallet_seal_unlock_key(wallet_id: String, key_hex: String) -> Result<KeychainStatus, String> {
    seal_wallet_unlock_key(&wallet_id, &key_hex)
}

#[tauri::command]
fn wallet_unseal_unlock_key(wallet_id: String) -> Result<Option<String>, String> {
    unseal_wallet_unlock_key(&wallet_id)
}

#[tauri::command]
fn wallet_clear_unlock_key(wallet_id: String) -> Result<bool, String> {
    clear_wallet_unlock_key(&wallet_id)
}

#[tauri::command]
fn wallet_keychain_status(wallet_id: String) -> Result<KeychainStatus, String> {
    get_wallet_keychain_status(&wallet_id)
}

#[derive(Default)]
struct ReviewSelection(std::sync::Mutex<Option<String>>);

struct TrayReady(bool);

fn sync_wallet_menu(app: &AppHandle) {
    let status = app.state::<WalletModeState>().snapshot();
    if let Some(items) = app.try_state::<tray::WalletMenu>() {
        items.sync(&status);
    }
    let _ = app.emit("wallet-status-changed", status);
}

// Only a previously validated native request can populate a review. A link supplies
// an identifier, never display terms. Keep the visible review pinned until closed.
#[tauri::command]
async fn open_wallet_review(app: AppHandle, request_id: Option<String>) -> Result<(), String> {
    let review = app.state::<ApprovalWindowState>().pending_review(request_id.as_deref())?;
    let selection = app.state::<ReviewSelection>();
    {
        let mut selected = selection.0.lock().map_err(|_| "Review unavailable".to_string())?;
        if let Some(window) = app.get_webview_window("approval") {
            let _ = window.show();
            let _ = window.set_focus();
            return if selected.as_ref() == Some(&review.operation_id) { Ok(()) }
                else { Err("Close the current approval before reviewing another request.".into()) };
        }
        if selected.is_some() { return Err("A review is opening.".into()); }
        *selected = Some(review.operation_id);
    }
    if tauri::WebviewWindowBuilder::new(&app, "approval", tauri::WebviewUrl::App("approval.html".into()))
        .title("Agent Wallet · Private review").inner_size(570.0, 740.0)
        .content_protected(true).build().is_err() {
        if let Ok(mut selected) = selection.0.lock() { *selected = None; }
        return Err("Cannot open the private review window.".into());
    }
    Ok(())
}

#[tauri::command]
fn current_wallet_review(window: tauri::WebviewWindow, state: State<'_, ApprovalWindowState>,
    selection: State<'_, ReviewSelection>) -> Result<ValidatedApprovalReview, String> {
    if window.label() != "approval" { return Err("Private review window required.".into()); }
    let id = selection.0.lock().map_err(|_| "Review unavailable".to_string())?
        .clone().ok_or_else(|| "No active review.".to_string())?;
    state.pending_review(Some(&id))
}

#[tauri::command]
fn quit_wallet(app: AppHandle) -> Result<(), String> {
    let state = app.state::<WalletModeState>();
    if !state.snapshot().wallet_only_mode { return Err("Wallet mode required.".into()); }
    app.state::<DeviceAuthState>().trigger_relock(RelockTrigger::AppRestart);
    state.request_clean_quit();
    app.exit(0);
    Ok(())
}

#[tauri::command]
fn set_wallet_autostart(app: AppHandle, enabled: bool) -> Result<WalletModeStatus, String> {
    let manager = app.autolaunch();
    (if enabled { manager.enable() } else { manager.disable() })
        .map_err(|_| "Could not change start at login.".to_string())?;
    let actual = manager.is_enabled().map_err(|_| "Cannot verify login settings.".to_string())?;
    let status = app.state::<WalletModeState>().set_launch_at_login(actual)?;
    sync_wallet_menu(&app);
    Ok(status)
}

#[tauri::command]
fn get_wallet_mode_status(state: State<'_, WalletModeState>) -> WalletModeStatus {
    state.snapshot()
}

#[tauri::command]
fn set_wallet_requests_paused(
    app: AppHandle,
    wallet_state: State<'_, WalletModeState>,
    auth_state: State<'_, DeviceAuthState>,
    paused: bool,
) -> Result<WalletModeStatus, String> {
    let updated = wallet_state.set_requests_paused(paused)?;
    if paused {
        auth_state.trigger_relock(RelockTrigger::PauseAll);
    }
    sync_wallet_menu(&app);
    Ok(updated)
}

#[tauri::command]
fn set_wallet_close_to_tray(
    ready: State<'_, TrayReady>,
    wallet_state: State<'_, WalletModeState>,
    enabled: bool,
) -> Result<WalletModeStatus, String> {
    if enabled && !ready.0 { return Err("System tray unavailable. Keep the window open.".into()); }
    wallet_state.set_close_to_tray(enabled)
}

#[tauri::command]
fn list_wallet_history(
    wallet_state: State<'_, WalletModeState>,
    limit: Option<usize>,
) -> WalletHistoryPage {
    wallet_state.list_history(limit)
}

#[tauri::command]
fn get_device_auth_status(auth_state: State<'_, DeviceAuthState>) -> DeviceAuthStatus {
    auth_state.check_idle_timeout(current_time_ms())
}

#[tauri::command]
fn request_approval_review(
    app: AppHandle,
    approval_state: State<'_, ApprovalWindowState>,
    wallet_state: State<'_, WalletModeState>,
    request: ApprovalReviewRequest,
) -> Result<ValidatedApprovalReview, String> {
    let review = approval_state.stage_review(&request, current_time_ms(), &wallet_state)?;
    sync_wallet_menu(&app);
    Ok(review)
}

#[tauri::command]
fn submit_single_approval_decision(
    app: AppHandle,
    window: tauri::WebviewWindow,
    selection: State<'_, ReviewSelection>,
    approval_state: State<'_, ApprovalWindowState>,
    auth_state: State<'_, DeviceAuthState>,
    wallet_state: State<'_, WalletModeState>,
    operation_id: String,
    approve: bool,
    source: String,
) -> Result<ApprovalDecisionOutcome, String> {
    if window.label() != "approval" || source != "window"
        || selection.0.lock().map_err(|_| "Review unavailable".to_string())?.as_deref() != Some(operation_id.as_str()) {
        return Err("A matching private review is required.".into());
    }
    let outcome = approval_state.submit_decision(
        &operation_id,
        approve,
        &source,
        current_time_ms(),
        &auth_state,
        &wallet_state,
    )?;
    sync_wallet_menu(&app);
    Ok(outcome)
}

#[tauri::command]
fn trigger_wallet_relock(
    auth_state: State<'_, DeviceAuthState>,
    wallet_state: State<'_, WalletModeState>,
    reason: Option<RelockTrigger>,
) -> DeviceAuthStatus {
    let status = auth_state.trigger_relock(reason.unwrap_or(RelockTrigger::ManualLock));
    wallet_state.set_locked(true);
    status
}

#[tauri::command]
fn verify_disposable_vault_import(
    approval_state: State<'_, ApprovalWindowState>,
    vault_json: String,
    expected_address: Option<String>,
    expected_network: Option<String>,
    pending_operation_id: Option<String>,
    existing_signer_owner: Option<String>,
) -> Result<DisposableVaultImportResult, String> {
    approval_state.verify_disposable_vault_import(
        &vault_json,
        expected_address.as_deref(),
        expected_network.as_deref(),
        pending_operation_id.as_deref(),
        existing_signer_owner.as_deref(),
    )
}

fn wallet_handoff_url(raw: &str) -> Result<tauri::Url, String> {
    let url = tauri::Url::parse(raw).map_err(|_| "Invalid wallet handoff URL".to_string())?;
    let loopback = raw.starts_with("http://127.0.0.1:")
        && url.host_str() == Some("127.0.0.1");
    if !(loopback || raw.starts_with("https://"))
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("Wallet handoff URL must use loopback HTTP or HTTPS.".to_string());
    }
    Ok(url)
}

#[tauri::command]
fn open_wallet_handoff_in_browser(url: String) -> Result<(), String> {
    open::that_detached(wallet_handoff_url(&url)?.as_str())
        .map_err(|e| format!("Failed to launch system browser: {e}"))
}

#[cfg(test)]
mod handoff_tests {
    use super::wallet_handoff_url;

    #[test]
    fn accepts_only_web_handoffs_without_userinfo() {
        assert!(wallet_handoff_url("http://127.0.0.1:3321/home").is_ok());
        assert!(wallet_handoff_url("https://wallet.example.org/").is_ok());
        for url in ["file:///tmp/test", "http://example.org/", "https://user@example.org/",
                    "http://127.0.0.1:1234@example.org/"] {
            assert!(wallet_handoff_url(url).is_err());
        }
    }
}

#[tauri::command]
fn set_tray_daemon_status(
    app: AppHandle,
    state: State<'_, TrayDaemonState>,
    background_paused: bool,
    pending_approvals: usize,
) -> TrayDaemonStatus {
    let updated = state.set_status(background_paused, pending_approvals);
    if let Some(menu) = app.try_state::<tray::TrayMenu>() {
        menu.sync(&updated);
    }
    updated
}

#[tauri::command]
fn set_tray_decision_cockpit(
    app: AppHandle,
    state: State<'_, TrayDaemonState>,
    input: TrayDecisionCockpitInput,
) -> TrayDaemonStatus {
    let updated = state.set_decision_cockpit(input);
    if let Some(menu) = app.try_state::<tray::TrayMenu>() {
        menu.sync(&updated);
    }
    let _ = app.emit("tray-decision-cockpit-changed", &updated);
    updated
}

#[tauri::command]
async fn send_background_notification(
    app: AppHandle,
    title: String,
    body: String,
    request_id: Option<String>,
) -> Result<(), String> {
    // OS notifications are strictly informational alerts (NOTIFICATION_CANNOT_SIGN).
    #[cfg(any(windows, target_os = "macos"))]
    let identifier = app.config().identifier.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut alert = notify_rust::Notification::new();
        alert.summary(&title).body(&body).auto_icon();
        #[cfg(windows)]
        if !tauri::is_dev() {
            alert.app_id(&identifier);
        }
        #[cfg(target_os = "macos")]
        let _ = notify_rust::set_application(if tauri::is_dev() { "com.apple.Terminal" } else { &identifier });
        alert.show().map(|_| ()).map_err(|e| format!("Failed to show OS notification: {e}"))
    })
    .await
    .map_err(|e| format!("Notification task failed: {e}"))??;
    if let Some(req_id) = request_id {
        let _ = app.emit("background-approval-alert", req_id);
    }
    Ok(())
}

fn resolve_sidecar_paths(app: &AppHandle) -> (PathBuf, PathBuf, PathBuf) {
    let resource_dir = app
        .path()
        .resource_dir()
        .unwrap_or_else(|_| PathBuf::from("."));
    let user_data_dir = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| PathBuf::from(".agent-os-data"));

    let bundled_script = resource_dir.join("dist").join("sidecar").join("agent-os-panel-server.mjs");
    let script_path = if bundled_script.exists() {
        bundled_script
    } else {
        // Dev checkout fallback
        PathBuf::from("../../dist/sidecar/agent-os-panel-server.mjs")
    };
    (script_path, resource_dir, user_data_dir)
}

pub fn run() {
    let launch_args: Vec<String> = std::env::args().collect();
    let wallet_only = parse_wallet_only_flag(&launch_args) || cfg!(feature = "wallet-only");
    let sidecar_state = SidecarState::default();
    let tray_state = TrayDaemonState::default();
    let mut context = tauri::generate_context!();
    if wallet_only {
        let config = context.config_mut().app.windows.iter_mut()
            .find(|w| w.label == "main").expect("main window configuration");
        config.url = tauri::WebviewUrl::App("wallet.html".into());
        config.title = "Agent Wallet".into();
        config.min_width = Some(340.0);
        config.min_height = Some(480.0);
        config.width = 600.0;
        config.height = 760.0;
    }
    let device_auth_state = DeviceAuthState::default();
    let approval_window_state = ApprovalWindowState::default();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(if wallet_only { vec!["--minimized", "--wallet-only"] } else { vec!["--minimized"] }),
        ))
        .plugin(tauri_plugin_deep_link::init())
        .manage(sidecar_state)
        .manage(tray_state)
        .manage(ReviewSelection::default())
        .manage(device_auth_state)
        .manage(approval_window_state)
        .invoke_handler(tauri::generate_handler![
            get_sidecar_info,
            take_operator_pair_code,
            get_node_runtime_info,
            retry_sidecar_once,
            get_migration_status,
            prepare_desktop_profile,
            restore_profile_snapshot,
            export_sanitized_diagnostics,
            get_desktop_platform_info,
            get_os_sandbox_status,
            keychain_set_secret,
            keychain_get_status,
            keychain_delete_secret,
            wallet_seal_unlock_key,
            wallet_unseal_unlock_key,
            wallet_clear_unlock_key,
            wallet_keychain_status,
            open_wallet_review,
            current_wallet_review,
            quit_wallet,
            set_wallet_autostart,
            get_wallet_mode_status,
            set_wallet_requests_paused,
            set_wallet_close_to_tray,
            list_wallet_history,
            get_device_auth_status,
            request_approval_review,
            submit_single_approval_decision,
            trigger_wallet_relock,
            verify_disposable_vault_import,
            open_wallet_handoff_in_browser,
            set_tray_daemon_status,
            set_tray_decision_cockpit,
            send_background_notification
        ])
        .setup(move |app| {
            let handle = app.handle().clone();
            let state_dir = app.path().app_data_dir()?;
            app.manage(WalletModeState::new_with_args(&launch_args, Some(&state_dir)));
            let ready = if wallet_only {
                tray::setup_wallet_tray(&handle).is_ok()
            } else {
                tray::setup_tray(&handle).is_ok()
            };
            app.manage(TrayReady(ready));

            // Launch minimized to system tray when autostart passes --minimized
            if ready && should_start_minimized(&launch_args) {
                if let Some(window) = handle.get_webview_window("main") {
                    let _ = window.hide();
                }
            }

            // Listen for agent-os://handoff-complete, identity-callback, and open-approval deep links
            let deep_handle = handle.clone();
            app.deep_link().on_open_url(move |event| {
                for url in event.urls() {
                    if let Some(nonce) = parse_handoff_deep_link(url.as_str()) {
                        let _ = deep_handle.emit("wallet-handoff-return", nonce);
                        if let Some(window) = deep_handle.get_webview_window("main") {
                            let _ = window.show();
                            let _ = window.set_focus();
                        }
                    } else if let Some(code_uri) = parse_identity_callback_deep_link(url.as_str()) {
                        let _ = deep_handle.emit("identity-callback-return", code_uri);
                        if let Some(window) = deep_handle.get_webview_window("main") {
                            let _ = window.show();
                            let _ = window.set_focus();
                        }
                    } else if let Some(review_intent) = parse_review_only_deep_link(url.as_str()) {
                        if wallet_only || deep_handle.state::<ApprovalWindowState>()
                            .pending_review(Some(&review_intent.request_id)).is_ok() {
                            let app = deep_handle.clone();
                            tauri::async_runtime::spawn(async move {
                                if let Err(message) = open_wallet_review(app.clone(), Some(review_intent.request_id)).await {
                                    if let Some(main) = app.get_webview_window("main") {
                                        let _ = main.show();
                                        let _ = main.emit("wallet-review-error", message);
                                    }
                                }
                            });
                            continue;
                        }
                        // Review-only private approval flow: deep link NEVER auto-signs.
                        let _ = deep_handle.emit("open-approval-review", &review_intent);
                        let _ = deep_handle.emit("open-approvals-modal", review_intent.request_id);
                        if let Some(window) = deep_handle.get_webview_window("main") {
                            let _ = window.show();
                            let _ = window.set_focus();
                        }
                    } else if let Some(req_id) = parse_approval_deep_link(url.as_str()) {
                        let _ = deep_handle.emit("open-approvals-modal", req_id);
                        if let Some(window) = deep_handle.get_webview_window("main") {
                            let _ = window.show();
                            let _ = window.set_focus();
                        }
                    }
                }
            });

            // In lightweight --wallet-only mode, skip spawning the full Workbench Node.js sidecar.
            if !wallet_only {
                let (script_path, resources_dir, user_data_dir) = resolve_sidecar_paths(&handle);
                let env_node = std::env::var("AGENT_OS_NODE_BIN").ok();
                let exe_dir = std::env::current_exe()
                    .ok()
                    .and_then(|p| p.parent().map(|d| d.to_path_buf()));
                let resolved_node = resolve_node_binary(
                    env_node.as_deref(),
                    exe_dir.as_deref(),
                    Some(resources_dir.as_path()),
                );
                if let Some(state) = handle.try_state::<SidecarState>() {
                    let _ = spawn_sidecar(&resolved_node, script_path, resources_dir, user_data_dir, &state);
                }
            }
            Ok(())
        })
        .on_window_event(|window, event| match event {
            tauri::WindowEvent::CloseRequested { api, .. } => {
                if let Some(auth) = window.app_handle().try_state::<DeviceAuthState>() {
                    auth.trigger_relock(RelockTrigger::WindowClose);
                }
                if let Some(wallet_state) = window.app_handle().try_state::<WalletModeState>() {
                    wallet_state.set_locked(true);
                    if window.label() == "main" && wallet_state.snapshot().wallet_only_mode
                        && window.app_handle().try_state::<TrayReady>().is_some_and(|t| t.0)
                        && wallet_state.should_hide_window_on_close() {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                }
            }
            tauri::WindowEvent::Focused(false) => {
                if let Some(auth) = window.app_handle().try_state::<DeviceAuthState>() {
                    auth.trigger_relock(RelockTrigger::ManualLock);
                }
            }
            tauri::WindowEvent::Destroyed => {
                if window.label() == "approval" {
                    if let Some(selection) = window.app_handle().try_state::<ReviewSelection>() {
                        if let Ok(mut id) = selection.0.lock() { *id = None; }
                    }
                    return;
                }
                if window.label() != "main" { return; }
                if let Some(review) = window.app_handle().get_webview_window("approval") {
                    let _ = review.close();
                }
                if let Some(auth) = window.app_handle().try_state::<DeviceAuthState>() {
                    auth.trigger_relock(RelockTrigger::AppRestart);
                }
                if let Some(state) = window.app_handle().try_state::<SidecarState>() {
                    state.shutdown();
                }
            }
            _ => {}
        })
        .run(context)
        .expect("error while running Agent OS Desktop");
}
