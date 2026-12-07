// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

//! Tauri v2 Desktop Application entrypoint for Agent OS Protocol.

pub mod keychain;
pub mod sidecar;
pub mod tray;

use keychain::{
    clear_wallet_unlock_key, delete_os_secret, get_os_secret_status, seal_wallet_unlock_key,
    set_os_secret, unseal_wallet_unlock_key, KeychainStatus,
};
use sidecar::{
    parse_handoff_deep_link, parse_identity_callback_deep_link, resolve_node_binary,
    spawn_sidecar, ResolvedNodeBinary, SidecarReadyInfo, SidecarState,
};
use std::path::PathBuf;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_opener::OpenerExt;

#[tauri::command]
fn get_sidecar_info(state: State<'_, SidecarState>) -> Option<SidecarReadyInfo> {
    state.get_info()
}

#[tauri::command]
fn get_node_runtime_info(state: State<'_, SidecarState>) -> Option<ResolvedNodeBinary> {
    state.get_node_runtime()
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
fn open_wallet_handoff_in_browser(app: AppHandle, url: String) -> Result<(), String> {
    if !url.starts_with("http://127.0.0.1:") && !url.starts_with("https://") {
        return Err("Wallet handoff URL must use loopback HTTP or HTTPS.".to_string());
    }
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| format!("Failed to launch system browser: {e}"))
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
    let sidecar_state = SidecarState::default();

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
        .invoke_handler(tauri::generate_handler![
            get_sidecar_info,
            get_node_runtime_info,
            keychain_set_secret,
            keychain_get_status,
            keychain_delete_secret,
            wallet_seal_unlock_key,
            wallet_unseal_unlock_key,
            wallet_clear_unlock_key,
            open_wallet_handoff_in_browser
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            let _ = tray::setup_tray(&handle);

            // Listen for agent-os://handoff-complete and agent-os://identity-callback deep links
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
                    }
                }
            });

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
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                if let Some(state) = window.app_handle().try_state::<SidecarState>() {
                    state.shutdown();
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running Agent OS Desktop");
}
