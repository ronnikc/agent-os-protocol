// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

//! Compiled Node 22 Sidecar lifecycle management & `AGENT_OS_READY:` handshake parser.

use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};

pub const READY_PREFIX: &str = "AGENT_OS_READY:";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SidecarReadyInfo {
    pub ready: bool,
    pub mode: String,
    pub panel_port: u16,
    pub relay_port: u16,
    pub token: Option<String>,
    pub pid: u32,
}

#[derive(Default)]
pub struct SidecarState {
    pub info: Arc<Mutex<Option<SidecarReadyInfo>>>,
    pub child: Arc<Mutex<Option<Child>>>,
}

impl SidecarState {
    pub fn get_info(&self) -> Option<SidecarReadyInfo> {
        self.info.lock().ok().and_then(|g| g.clone())
    }

    pub fn shutdown(&self) {
        if let Ok(mut guard) = self.child.lock() {
            if let Some(mut child) = guard.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}

/// Parse a single stdout line emitted by the compiled Node 22 sidecar.
pub fn parse_ready_line(line: &str) -> Option<SidecarReadyInfo> {
    let trimmed = line.trim();
    let json_part = trimmed.strip_prefix(READY_PREFIX)?;
    serde_json::from_str::<SidecarReadyInfo>(json_part).ok()
}

/// Parse an `agent-os://handoff-complete?nonce=<nonce>` deep link URL.
pub fn parse_handoff_deep_link(url: &str) -> Option<String> {
    let rest = url.strip_prefix("agent-os://handoff-complete")?;
    let query = rest.split_once('?')?.1;
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == "nonce" && !v.is_empty() && v.len() <= 128 && v.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
                return Some(v.to_string());
            }
        }
    }
    None
}

/// Parse an `agent-os://identity-callback?code_uri=<url>` deep link URL (Sprint 12.1.0).
pub fn parse_identity_callback_deep_link(url: &str) -> Option<String> {
    let rest = url.strip_prefix("agent-os://identity-callback")?;
    let query = rest.split_once('?')?.1;
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == "code_uri" && !v.is_empty() && v.len() <= 2048 {
                let lower = v.to_ascii_lowercase();
                if lower.starts_with("https%3a%2f%2f")
                    || lower.starts_with("https://")
                    || lower.starts_with("http%3a%2f%2f127.0.0.1")
                    || lower.starts_with("http://127.0.0.1")
                    || lower.starts_with("http%3a%2f%2flocalhost")
                    || lower.starts_with("http://localhost")
                {
                    return Some(v.to_string());
                }
            }
        }
    }
    None
}

/// Launch the compiled Node 22 sidecar in `--desktop --watch-parent` mode.
pub fn spawn_sidecar(
    node_bin: &str,
    sidecar_script: PathBuf,
    app_resources_dir: PathBuf,
    user_data_dir: PathBuf,
    state: &SidecarState,
) -> Result<(), String> {
    let mut child = Command::new(node_bin)
        .arg(&sidecar_script)
        .arg("--desktop")
        .arg("--watch-parent")
        .env("AGENT_OS_DESKTOP_MODE", "1")
        .env("AGENT_OS_APP_RESOURCES_DIR", &app_resources_dir)
        .env("AGENT_OS_USER_DATA_DIR", &user_data_dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .map_err(|e| format!("Failed to launch Node sidecar ({node_bin}): {e}"))?;

    if let Some(stdout) = child.stdout.take() {
        let info_arc = Arc::clone(&state.info);
        std::thread::spawn(move || {
            let reader = BufReader::new(stdout);
            for line in reader.lines().map_while(Result::ok) {
                if let Some(parsed) = parse_ready_line(&line) {
                    if let Ok(mut guard) = info_arc.lock() {
                        *guard = Some(parsed);
                    }
                }
            }
        });
    }

    if let Ok(mut guard) = state.child.lock() {
        *guard = Some(child);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_ready_handshake_json() {
        let line = r#"AGENT_OS_READY:{"ready":true,"mode":"desktop","panelPort":4812,"relayPort":4722,"token":"abc123","pid":999}"#;
        let info = parse_ready_line(line).expect("should parse handshake");
        assert!(info.ready);
        assert_eq!(info.mode, "desktop");
        assert_eq!(info.panel_port, 4812);
        assert_eq!(info.relay_port, 4722);
        assert_eq!(info.token.as_deref(), Some("abc123"));
        assert_eq!(info.pid, 999);
    }

    #[test]
    fn ignores_non_handshake_lines() {
        assert!(parse_ready_line("Agent OS Panel running at http://127.0.0.1:4800").is_none());
        assert!(parse_ready_line("AGENT_OS_READY:{bad json").is_none());
    }

    #[test]
    fn parses_valid_wallet_handoff_deep_link() {
        let nonce = parse_handoff_deep_link("agent-os://handoff-complete?nonce=deadbeef01234567");
        assert_eq!(nonce.as_deref(), Some("deadbeef01234567"));
        assert!(parse_handoff_deep_link("agent-os://handoff-complete?nonce=../bad").is_none());
        assert!(parse_handoff_deep_link("https://evil.example/?nonce=abc").is_none());
    }

    #[test]
    fn parses_valid_identity_callback_deep_link() {
        let ok = parse_identity_callback_deep_link(
            "agent-os://identity-callback?code_uri=https%3A%2F%2Fip.concordium.com%2Fstatus%2Fabc",
        );
        assert!(ok.is_some());
        assert!(parse_identity_callback_deep_link("agent-os://identity-callback?code_uri=javascript:alert(1)").is_none());
        assert!(parse_identity_callback_deep_link("agent-os://identity-callback?code_uri=http://evil.com/x").is_none());
    }
}
