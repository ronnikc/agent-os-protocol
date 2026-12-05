// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

//! Native OS system tray setup (Open Agent OS, Open in Browser, Quit).

use crate::sidecar::SidecarState;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Manager};
use tauri_plugin_opener::OpenerExt;

pub fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let open_item = MenuItem::with_id(app, "open", "Open Agent OS", true, None::<&str>)?;
    let browser_item = MenuItem::with_id(app, "open_browser", "Open in System Browser", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, "quit", "Quit Agent OS", true, None::<&str>)?;

    let menu = Menu::with_items(app, &[&open_item, &browser_item, &quit_item])?;

    let mut builder = TrayIconBuilder::new()
        .menu(&menu)
        .tooltip("Agent OS Protocol")
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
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
