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
    parse_handoff_deep_link, parse_identity_callback_deep_link, resolve_node_binary,
    spawn_sidecar, ResolvedNodeBinary, SidecarReadyInfo, SidecarState,
};
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;
use tray::{parse_approval_deep_link, should_start_minimized, TrayDaemonState, TrayDaemonStatus};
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
    state.get_info()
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

#[tauri::command]
fn get_wallet_mode_status(state: State<'_, WalletModeState>) -> WalletModeStatus {
    state.snapshot()
}

#[tauri::command]
fn set_wallet_requests_paused(
    wallet_state: State<'_, WalletModeState>,
    auth_state: State<'_, DeviceAuthState>,
    paused: bool,
) -> Result<WalletModeStatus, String> {
    let updated = wallet_state.set_requests_paused(paused)?;
    if paused {
        auth_state.trigger_relock(RelockTrigger::PauseAll);
    }
    Ok(updated)
}

#[tauri::command]
fn set_wallet_close_to_tray(
    wallet_state: State<'_, WalletModeState>,
    enabled: bool,
) -> Result<WalletModeStatus, String> {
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
    approval_state: State<'_, ApprovalWindowState>,
    wallet_state: State<'_, WalletModeState>,
    request: ApprovalReviewRequest,
) -> Result<ValidatedApprovalReview, String> {
    approval_state.stage_review(&request, current_time_ms(), &wallet_state)
}

#[tauri::command]
fn submit_single_approval_decision(
    approval_state: State<'_, ApprovalWindowState>,
    auth_state: State<'_, DeviceAuthState>,
    wallet_state: State<'_, WalletModeState>,
    operation_id: String,
    approve: bool,
    source: String,
) -> Result<ApprovalDecisionOutcome, String> {
    approval_state.submit_decision(
        &operation_id,
        approve,
        &source,
        current_time_ms(),
        &auth_state,
        &wallet_state,
    )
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

#[tauri::command]
fn open_wallet_handoff_in_browser(app: AppHandle, url: String) -> Result<(), String> {
    if !url.starts_with("http://127.0.0.1:") && !url.starts_with("https://") {
        return Err("Wallet handoff URL must use loopback HTTP or HTTPS.".to_string());
    }
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| format!("Failed to launch system browser: {e}"))
}

#[tauri::command]
fn set_tray_daemon_status(
    state: State<'_, TrayDaemonState>,
    background_paused: bool,
    pending_approvals: usize,
) -> TrayDaemonStatus {
    state.set_status(background_paused, pending_approvals)
}

#[tauri::command]
fn send_background_notification(
    app: AppHandle,
    title: String,
    body: String,
    request_id: Option<String>,
) -> Result<(), String> {
    // OS notifications are strictly informational alerts (NOTIFICATION_CANNOT_SIGN).
    app.notification()
        .builder()
        .title(&title)
        .body(&body)
        .show()
        .map_err(|e| format!("Failed to show OS notification: {e}"))?;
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
    let wallet_mode_state = WalletModeState::new_with_args(&launch_args, None);
    let device_auth_state = DeviceAuthState::default();
    let approval_window_state = ApprovalWindowState::default();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--minimized"]),
        ))
        .plugin(tauri_plugin_deep_link::init())
        .manage(sidecar_state)
        .manage(tray_state)
        .manage(wallet_mode_state)
        .manage(device_auth_state)
        .manage(approval_window_state)
        .invoke_handler(tauri::generate_handler![
            get_sidecar_info,
            take_operator_pair_code,
            get_node_runtime_info,
            get_os_sandbox_status,
            keychain_set_secret,
            keychain_get_status,
            keychain_delete_secret,
            wallet_seal_unlock_key,
            wallet_unseal_unlock_key,
            wallet_clear_unlock_key,
            wallet_keychain_status,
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
            send_background_notification
        ])
        .setup(move |app| {
            let handle = app.handle().clone();
            if wallet_only {
                let _ = tray::setup_wallet_tray(&handle);
            } else {
                let _ = tray::setup_tray(&handle);
            }

            // Launch minimized to system tray when autostart passes --minimized
            if should_start_minimized(&launch_args) {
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
                    if wallet_state.should_hide_window_on_close() {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                }
            }
            tauri::WindowEvent::Destroyed => {
                if let Some(auth) = window.app_handle().try_state::<DeviceAuthState>() {
                    auth.trigger_relock(RelockTrigger::AppRestart);
                }
                if let Some(state) = window.app_handle().try_state::<SidecarState>() {
                    state.shutdown();
                }
            }
            _ => {}
        })
        .run(tauri::generate_context!())
        .expect("error while running Agent OS Desktop");
}
