// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

//! Compiled Node 22 Sidecar lifecycle management & `AGENT_OS_READY:` handshake parser.

use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};

pub const READY_PREFIX: &str = "AGENT_OS_READY:";
pub const BUNDLED_NODE_BASENAME: &str = "agent-os-node";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedNodeBinary {
    pub path: String,
    pub source: String,
}

fn bundled_node_filename() -> &'static str {
    if cfg!(windows) {
        "agent-os-node.exe"
    } else {
        "agent-os-node"
    }
}

/// Resolve the Node.js 22 runtime binary for launching the compiled sidecar (Sprint 12.4.0).
///
/// Precedence:
/// 1. `AGENT_OS_NODE_BIN` environment override (explicit user/CI pin)
/// 2. Bundled Tauri v2 `externalBin` sidecar next to the app executable (`agent-os-node[.exe]`)
/// 3. Bundled binary inside `<resource_dir>/binaries/agent-os-node[.exe]`
/// 4. System `node` on `PATH` (local developer checkout fallback)
pub fn resolve_node_binary(
    env_override: Option<&str>,
    exe_dir: Option<&Path>,
    resource_dir: Option<&Path>,
) -> ResolvedNodeBinary {
    if let Some(raw) = env_override {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return ResolvedNodeBinary {
                path: trimmed.to_string(),
                source: "env-override".to_string(),
            };
        }
    }

    let filename = bundled_node_filename();
    if let Some(dir) = exe_dir {
        let candidate = dir.join(filename);
        if candidate.is_file() {
            return ResolvedNodeBinary {
                path: candidate.to_string_lossy().to_string(),
                source: "bundled-exe-dir".to_string(),
            };
        }
    }

    if let Some(res_dir) = resource_dir {
        let candidate = res_dir.join("binaries").join(filename);
        if candidate.is_file() {
            return ResolvedNodeBinary {
                path: candidate.to_string_lossy().to_string(),
                source: "bundled-resource-dir".to_string(),
            };
        }
    }

    ResolvedNodeBinary {
        path: "node".to_string(),
        source: "system-path".to_string(),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SidecarReadyInfo {
    pub ready: bool,
    pub mode: String,
    pub panel_port: u16,
    pub relay_port: u16,
    pub token: Option<String>,
    pub pid: u32,
    /// Single-use operator pairing code (human-presence factor for the isolation controllers).
    /// Read from the private sidecar stdout pipe; never serialized back to any webview
    /// (`get_sidecar_info` omits it) and handed out once via `take_operator_pair_code`.
    #[serde(default, skip_serializing)]
    pub operator_pair_code: Option<String>,
}

#[derive(Default)]
pub struct SidecarState {
    pub info: Arc<Mutex<Option<SidecarReadyInfo>>>,
    pub child: Arc<Mutex<Option<Child>>>,
    pub node_runtime: Arc<Mutex<Option<ResolvedNodeBinary>>>,
    pub operator_pair_code: Arc<Mutex<Option<String>>>,
}

/// Accept only the Panel's pairing-code shape (`aosop_` + 32..128 lowercase hex).
pub fn is_valid_operator_pair_code(code: &str) -> bool {
    match code.strip_prefix("aosop_") {
        Some(hex) => (32..=128).contains(&hex.len()) && hex.chars().all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c)),
        None => false,
    }
}

/// Split the pairing code out of a parsed handshake so the stored info never carries it.
pub fn split_operator_pair_code(mut info: SidecarReadyInfo) -> (SidecarReadyInfo, Option<String>) {
    let code = info.operator_pair_code.take().filter(|c| is_valid_operator_pair_code(c));
    (info, code)
}

impl SidecarState {
    pub fn get_info(&self) -> Option<SidecarReadyInfo> {
        self.info.lock().ok().and_then(|g| g.clone())
    }

    /// Hand the pairing code out exactly once (the Panel also consumes it exactly once).
    pub fn take_operator_pair_code(&self) -> Option<String> {
        self.operator_pair_code.lock().ok().and_then(|mut g| g.take())
    }

    pub fn get_node_runtime(&self) -> Option<ResolvedNodeBinary> {
        self.node_runtime.lock().ok().and_then(|g| g.clone())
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
    resolved_node: &ResolvedNodeBinary,
    sidecar_script: PathBuf,
    app_resources_dir: PathBuf,
    user_data_dir: PathBuf,
    state: &SidecarState,
) -> Result<(), String> {
    eprintln!(
        "[agent-os-desktop] Launching compiled Node 22 sidecar via {} ({})",
        resolved_node.source, resolved_node.path
    );
    if let Ok(mut guard) = state.node_runtime.lock() {
        *guard = Some(resolved_node.clone());
    }
    let mut child = Command::new(&resolved_node.path)
        .arg(&sidecar_script)
        .arg("--desktop")
        .arg("--watch-parent")
        .env("AGENT_OS_DESKTOP_MODE", "1")
        .env("AGENT_OS_NODE_RUNTIME_SOURCE", &resolved_node.source)
        .env("AGENT_OS_APP_RESOURCES_DIR", &app_resources_dir)
        .env("AGENT_OS_USER_DATA_DIR", &user_data_dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .map_err(|e| format!("Failed to launch Node sidecar ({} [{}]): {e}", resolved_node.path, resolved_node.source))?;

    if let Some(stdout) = child.stdout.take() {
        let info_arc = Arc::clone(&state.info);
        let pair_arc = Arc::clone(&state.operator_pair_code);
        std::thread::spawn(move || {
            let reader = BufReader::new(stdout);
            for line in reader.lines().map_while(Result::ok) {
                if let Some(parsed) = parse_ready_line(&line) {
                    let (info, code) = split_operator_pair_code(parsed);
                    if let Ok(mut guard) = pair_arc.lock() {
                        *guard = code;
                    }
                    if let Ok(mut guard) = info_arc.lock() {
                        *guard = Some(info);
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
        assert!(info.operator_pair_code.is_none());
    }

    #[test]
    fn operator_pair_code_is_split_out_and_never_serialized() {
        let code = "aosop_0123456789abcdef0123456789abcdef";
        let line = format!(
            r#"AGENT_OS_READY:{{"ready":true,"mode":"desktop","panelPort":4812,"relayPort":4722,"token":"abc123","pid":7,"operatorPairCode":"{code}"}}"#
        );
        let parsed = parse_ready_line(&line).expect("should parse handshake with pair code");
        assert_eq!(parsed.operator_pair_code.as_deref(), Some(code));
        // Serializing (what get_sidecar_info returns to the webview) never includes the code.
        let json = serde_json::to_string(&parsed).expect("serialize");
        assert!(!json.contains(code));
        assert!(!json.contains("operatorPairCode"));

        let (info, taken) = split_operator_pair_code(parsed);
        assert_eq!(taken.as_deref(), Some(code));
        assert!(info.operator_pair_code.is_none());

        let state = SidecarState::default();
        *state.operator_pair_code.lock().unwrap() = taken;
        assert_eq!(state.take_operator_pair_code().as_deref(), Some(code));
        assert!(state.take_operator_pair_code().is_none(), "the pair code is handed out once");
    }

    #[test]
    fn rejects_malformed_operator_pair_codes() {
        assert!(is_valid_operator_pair_code("aosop_0123456789abcdef0123456789abcdef"));
        assert!(!is_valid_operator_pair_code("aosop_short"));
        assert!(!is_valid_operator_pair_code("aosop_0123456789ABCDEF0123456789ABCDEF"));
        assert!(!is_valid_operator_pair_code("x_0123456789abcdef0123456789abcdef"));
        assert!(!is_valid_operator_pair_code("aosop_0123456789abcdef0123456789abcdef&x=1"));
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

    #[test]
    fn resolves_node_binary_with_bundled_precedence() {
        let base = std::env::temp_dir().join(format!("agent-os-node-resolve-test-{}", std::process::id()));
        let exe_dir = base.join("exe");
        let res_dir = base.join("res");
        let res_bin_dir = res_dir.join("binaries");
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&exe_dir).expect("create exe_dir");
        std::fs::create_dir_all(&res_bin_dir).expect("create res_bin_dir");

        // 1. System fallback when nothing is bundled
        let fallback = resolve_node_binary(None, Some(&exe_dir), Some(&res_dir));
        assert_eq!(fallback.path, "node");
        assert_eq!(fallback.source, "system-path");

        // 2. Bundled inside resources/binaries/
        let res_bin = res_bin_dir.join(bundled_node_filename());
        std::fs::write(&res_bin, b"stub").expect("write res bin");
        let from_res = resolve_node_binary(None, Some(&exe_dir), Some(&res_dir));
        assert_eq!(from_res.source, "bundled-resource-dir");
        assert_eq!(from_res.path, res_bin.to_string_lossy());

        // 3. Bundled next to main executable takes precedence over resource dir
        let exe_bin = exe_dir.join(bundled_node_filename());
        std::fs::write(&exe_bin, b"stub").expect("write exe bin");
        let from_exe = resolve_node_binary(None, Some(&exe_dir), Some(&res_dir));
        assert_eq!(from_exe.source, "bundled-exe-dir");
        assert_eq!(from_exe.path, exe_bin.to_string_lossy());

        // 4. Explicit AGENT_OS_NODE_BIN env override wins over everything
        let from_env = resolve_node_binary(Some("/custom/node22"), Some(&exe_dir), Some(&res_dir));
        assert_eq!(from_env.source, "env-override");
        assert_eq!(from_env.path, "/custom/node22");

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn resolves_node_binary_in_path_with_spaces_and_non_ascii() {
        let base = std::env::temp_dir().join(format!("Agent OS ÆØÅ App {}", std::process::id()));
        let exe_dir = base.join("bin dir");
        let res_dir = base.join("resources dir");
        let res_bin_dir = res_dir.join("binaries");
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&exe_dir).expect("create exe_dir");
        std::fs::create_dir_all(&res_bin_dir).expect("create res_bin_dir");

        let res_bin = res_bin_dir.join(bundled_node_filename());
        std::fs::write(&res_bin, b"stub").expect("write res bin");
        let from_res = resolve_node_binary(None, Some(&exe_dir), Some(&res_dir));
        assert_eq!(from_res.source, "bundled-resource-dir");
        assert_eq!(from_res.path, res_bin.to_string_lossy());

        let exe_bin = exe_dir.join(bundled_node_filename());
        std::fs::write(&exe_bin, b"stub").expect("write exe bin");
        let from_exe = resolve_node_binary(None, Some(&exe_dir), Some(&res_dir));
        assert_eq!(from_exe.source, "bundled-exe-dir");
        assert_eq!(from_exe.path, exe_bin.to_string_lossy());

        let _ = std::fs::remove_dir_all(&base);
    }
}
