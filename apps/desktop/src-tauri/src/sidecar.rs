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

#[derive(Debug, Clone)]
pub struct SidecarLaunchConfig {
    pub resolved_node: ResolvedNodeBinary,
    pub sidecar_script: PathBuf,
    pub app_resources_dir: PathBuf,
    pub user_data_dir: PathBuf,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RetrySidecarOutcome {
    pub spawned: bool,
    pub action: String,
    pub retry_count: u32,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MigrationStatusReport {
    pub status: String,
    pub profile_schema_version: u32,
    pub original_untouched: bool,
    pub work_admission: String,
    pub wallet_state: String,
    pub available_snapshots: Vec<String>,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotRestoreReport {
    pub ok: bool,
    pub snapshot_name: String,
    pub restored_files: usize,
    pub work_admission: String,
    pub wallet_state: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SanitizedDiagnosticsReport {
    pub schema: String,
    pub reference: String,
    pub platform: String,
    pub work_admission: String,
    pub wallet_state: String,
    pub sidecar_ready: bool,
    pub retry_count: u32,
    pub node_source: String,
    pub sanitized_error: String,
    pub secrets_included: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopPlatformInfo {
    pub os: String,
    pub tray_label: String,
    pub tray_available: bool,
    pub launch_at_login_default: bool,
    pub fallback_guidance: String,
}

#[derive(Default)]
pub struct SidecarState {
    pub info: Arc<Mutex<Option<SidecarReadyInfo>>>,
    pub child: Arc<Mutex<Option<Child>>>,
    pub node_runtime: Arc<Mutex<Option<ResolvedNodeBinary>>>,
    pub operator_pair_code: Arc<Mutex<Option<String>>>,
    pub launch_config: Arc<Mutex<Option<SidecarLaunchConfig>>>,
    pub spawn_in_progress: Arc<Mutex<bool>>,
    pub retry_count: Arc<Mutex<u32>>,
    pub last_error: Arc<Mutex<Option<String>>>,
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

    pub fn is_child_alive(&self) -> bool {
        if let Ok(mut guard) = self.child.lock() {
            if let Some(child) = guard.as_mut() {
                return matches!(child.try_wait(), Ok(None));
            }
        }
        false
    }

    pub fn retry_count(&self) -> u32 {
        self.retry_count.lock().map(|g| *g).unwrap_or(0)
    }

    pub fn last_error(&self) -> Option<String> {
        self.last_error.lock().ok().and_then(|g| g.clone())
    }

    pub fn record_error(&self, err: &str) {
        if let Ok(mut guard) = self.last_error.lock() {
            *guard = Some(redact_diagnostics_text(err));
        }
    }

    pub fn shutdown(&self) {
        if let Ok(mut guard) = self.child.lock() {
            if let Some(mut child) = guard.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
        if let Ok(mut info) = self.info.lock() {
            *info = None;
        }
    }
}

/// Redact secret tokens, Bearer headers, passphrases, and local home usernames for DESK-03 diagnostics.
pub fn redact_diagnostics_text(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for token in raw.split_whitespace() {
        if !out.is_empty() {
            out.push(' ');
        }
        let lower = token.to_ascii_lowercase();
        if lower.starts_with("aosop_")
            || lower.starts_with("aos_")
            || lower.starts_with("sk-")
            || lower.starts_with("ghp_")
            || lower.starts_with("gho_")
            || lower.starts_with("xai-")
        {
            out.push_str("[REDACTED_TOKEN]");
        } else if lower.contains("passphrase=")
            || lower.contains("password=")
            || lower.contains("secret=")
            || lower.contains("token=")
            || lower.contains("apikey=")
            || lower.contains("privatekey=")
        {
            if let Some((k, _)) = token.split_once('=') {
                out.push_str(k);
                out.push_str("=[REDACTED]");
            } else {
                out.push_str("[REDACTED]");
            }
        } else {
            out.push_str(token);
        }
    }
    out
}

pub fn detect_desktop_platform_info(tray_available: bool) -> DesktopPlatformInfo {
    let (os, tray_label, fallback_guidance) = if cfg!(target_os = "macos") {
        (
            "macos",
            "Menu bar",
            "Launch at login is off by default. Cmd+W closes the window while explaining what continues; Cmd+Q respects in-flight work.",
        )
    } else if cfg!(target_os = "windows") {
        (
            "windows",
            "System tray",
            "Launch at login is off by default. All tray controls remain reachable from the Settings workspace.",
        )
    } else {
        (
            "linux",
            "Status menu",
            "If the desktop has no status menu, use the same actions from Settings.",
        )
    };
    DesktopPlatformInfo {
        os: os.to_string(),
        tray_label: tray_label.to_string(),
        tray_available,
        launch_at_login_default: false,
        fallback_guidance: fallback_guidance.to_string(),
    }
}

pub fn inspect_migration_status(user_data_dir: &Path) -> MigrationStatusReport {
    let snapshots_dir = user_data_dir.join("profile-backups");
    let mut available_snapshots = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&snapshots_dir) {
        for entry in entries.flatten() {
            if entry.path().is_dir() {
                if let Some(name) = entry.file_name().to_str() {
                    available_snapshots.push(name.to_string());
                }
            }
        }
    }
    available_snapshots.sort();

    let staging_marker = user_data_dir.join("profile.staging").join(".migration-state.json");
    if staging_marker.is_file() {
        return MigrationStatusReport {
            status: "interrupted".to_string(),
            profile_schema_version: 3,
            original_untouched: true,
            work_admission: "closed".to_string(),
            wallet_state: "locked".to_string(),
            available_snapshots,
            summary: "A prior upgrade stopped before finishing. Original profile retained untouched.".to_string(),
        };
    }

    let meta_path = user_data_dir.join("profile-meta.json");
    if meta_path.is_file() {
        if let Ok(text) = std::fs::read_to_string(&meta_path) {
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&text) {
                let ver = val
                    .get("profileSchemaVersion")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(2) as u32;
                if ver > 3 {
                    return MigrationStatusReport {
                        status: "refused_downgrade".to_string(),
                        profile_schema_version: ver,
                        original_untouched: true,
                        work_admission: "closed".to_string(),
                        wallet_state: "locked".to_string(),
                        available_snapshots,
                        summary: format!(
                            "Profile schema v{ver} is newer than supported v3 (MIGRATION_SCHEMA_NEWER_UNSUPPORTED)."
                        ),
                    };
                }
                if ver < 3 {
                    return MigrationStatusReport {
                        status: "upgrade_available".to_string(),
                        profile_schema_version: ver,
                        original_untouched: true,
                        work_admission: "closed".to_string(),
                        wallet_state: "locked".to_string(),
                        available_snapshots,
                        summary: format!("Copy-before-mutate upgrade ready from profile schema v{ver} to v3."),
                    };
                }
                return MigrationStatusReport {
                    status: "current".to_string(),
                    profile_schema_version: ver,
                    original_untouched: true,
                    work_admission: "closed".to_string(),
                    wallet_state: "locked".to_string(),
                    available_snapshots,
                    summary: "Profile schema v3 verified.".to_string(),
                };
            }
        }
    }

    let workbench_file = user_data_dir.join("workbench").join("workbench.json");
    if workbench_file.is_file() {
        return MigrationStatusReport {
            status: "upgrade_available".to_string(),
            profile_schema_version: 2,
            original_untouched: true,
            work_admission: "closed".to_string(),
            wallet_state: "locked".to_string(),
            available_snapshots,
            summary: "Existing desktop profile detected. Original profile preserved during verification.".to_string(),
        };
    }

    MigrationStatusReport {
        status: "first_install".to_string(),
        profile_schema_version: 3,
        original_untouched: true,
        work_admission: "closed".to_string(),
        wallet_state: "locked".to_string(),
        available_snapshots,
        summary: "Fresh desktop profile ready offline with Browse only · $0.".to_string(),
    }
}

pub fn restore_latest_snapshot(
    user_data_dir: &Path,
    snapshot_name: Option<&str>,
) -> Result<SnapshotRestoreReport, String> {
    let backups_dir = user_data_dir.join("profile-backups");
    let chosen = if let Some(name) = snapshot_name {
        if name.contains("..") || name.contains('/') || name.contains('\\') {
            return Err("Invalid snapshot name.".to_string());
        }
        name.to_string()
    } else {
        let mut names = Vec::new();
        if let Ok(entries) = std::fs::read_dir(&backups_dir) {
            for entry in entries.flatten() {
                if entry.path().is_dir() {
                    if let Some(n) = entry.file_name().to_str() {
                        names.push(n.to_string());
                    }
                }
            }
        }
        names.sort();
        names
            .pop()
            .ok_or_else(|| "No saved pre-upgrade snapshot was found for this profile.".to_string())?
    };

    let snap_dir = backups_dir.join(&chosen);
    let manifest_path = snap_dir.join("snapshot-manifest.json");
    let files_dir = snap_dir.join("files");
    if !manifest_path.is_file() || !files_dir.is_dir() {
        return Err(format!("Snapshot '{chosen}' is missing its verified manifest."));
    }

    let restore_dir = user_data_dir.join("profile-restored").join(&chosen);
    std::fs::create_dir_all(&restore_dir)
        .map_err(|e| format!("Failed to prepare isolated restore directory: {e}"))?;

    let mut restored_files = 0usize;
    let mut stack = vec![files_dir.clone()];
    while let Some(dir) = stack.pop() {
        if let Ok(entries) = std::fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.is_dir() {
                    stack.push(p);
                } else if p.is_file() {
                    if let Ok(rel) = p.strip_prefix(&files_dir) {
                        let dst = restore_dir.join(rel);
                        if let Some(parent) = dst.parent() {
                            let _ = std::fs::create_dir_all(parent);
                        }
                        std::fs::copy(&p, &dst)
                            .map_err(|e| format!("Failed copying snapshot file: {e}"))?;
                        restored_files += 1;
                    }
                }
            }
        }
    }

    Ok(SnapshotRestoreReport {
        ok: true,
        snapshot_name: chosen,
        restored_files,
        work_admission: "closed".to_string(),
        wallet_state: "locked".to_string(),
        message: format!(
            "Restored {restored_files} file(s) into an isolated recovery copy with work admission closed and wallet locked."
        ),
    })
}

pub fn build_sanitized_diagnostics(state: &SidecarState) -> SanitizedDiagnosticsReport {
    let info = state.get_info();
    let node_source = state
        .get_node_runtime()
        .map(|n| n.source)
        .unwrap_or_else(|| "unresolved".to_string());
    let platform_info = detect_desktop_platform_info(false);
    SanitizedDiagnosticsReport {
        schema: "agent-os-sanitized-diagnostics/v1".to_string(),
        reference: "DESK-03".to_string(),
        platform: platform_info.os,
        work_admission: "closed".to_string(),
        wallet_state: "locked".to_string(),
        sidecar_ready: info.is_some(),
        retry_count: state.retry_count(),
        node_source,
        sanitized_error: state.last_error().unwrap_or_default(),
        secrets_included: false,
    }
}

/// Single-instance guarded retry (`D02` / `DESK-03`): prevents rapid clicks from spawning duplicate sidecars.
pub fn retry_sidecar_once(state: &SidecarState) -> Result<RetrySidecarOutcome, String> {
    {
        let mut busy = state
            .spawn_in_progress
            .lock()
            .map_err(|_| "Sidecar retry lock unavailable.".to_string())?;
        if *busy {
            return Ok(RetrySidecarOutcome {
                spawned: false,
                action: "retry_in_progress".to_string(),
                retry_count: state.retry_count(),
                message: "Startup retry is already running; duplicate launch blocked.".to_string(),
            });
        }
        if state.is_child_alive() {
            return Ok(RetrySidecarOutcome {
                spawned: false,
                action: "already_running".to_string(),
                retry_count: state.retry_count(),
                message: "Local runtime process is already active; no duplicate sidecar spawned.".to_string(),
            });
        }
        *busy = true;
    }

    let config = state
        .launch_config
        .lock()
        .ok()
        .and_then(|g| g.clone());

    let result = match config {
        Some(cfg) => {
            if let Ok(mut count) = state.retry_count.lock() {
                *count = count.saturating_add(1);
            }
            spawn_sidecar_inner(
                &cfg.resolved_node,
                cfg.sidecar_script,
                cfg.app_resources_dir,
                cfg.user_data_dir,
                state,
            )
            .map(|_| RetrySidecarOutcome {
                spawned: true,
                action: "restarted".to_string(),
                retry_count: state.retry_count(),
                message: "Clean single-instance runtime restart initiated.".to_string(),
            })
        }
        None => Err("Desktop runtime launch configuration is not initialized.".to_string()),
    };

    if let Ok(mut busy) = state.spawn_in_progress.lock() {
        *busy = false;
    }
    if let Err(ref err) = result {
        state.record_error(err);
    }
    result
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

/// Launch the compiled Node 22 sidecar in `--desktop --watch-parent` mode with single-instance protection.
pub fn spawn_sidecar(
    resolved_node: &ResolvedNodeBinary,
    sidecar_script: PathBuf,
    app_resources_dir: PathBuf,
    user_data_dir: PathBuf,
    state: &SidecarState,
) -> Result<(), String> {
    if let Ok(mut cfg) = state.launch_config.lock() {
        *cfg = Some(SidecarLaunchConfig {
            resolved_node: resolved_node.clone(),
            sidecar_script: sidecar_script.clone(),
            app_resources_dir: app_resources_dir.clone(),
            user_data_dir: user_data_dir.clone(),
        });
    }
    if state.is_child_alive() {
        return Ok(());
    }
    let res = spawn_sidecar_inner(resolved_node, sidecar_script, app_resources_dir, user_data_dir, state);
    if let Err(ref err) = res {
        state.record_error(err);
    }
    res
}

fn spawn_sidecar_inner(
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

    #[test]
    fn retry_guard_blocks_duplicate_spawn_when_in_progress() {
        let state = SidecarState::default();
        *state.spawn_in_progress.lock().unwrap() = true;
        let outcome = retry_sidecar_once(&state).expect("should gracefully refuse duplicate retry");
        assert!(!outcome.spawned);
        assert_eq!(outcome.action, "retry_in_progress");
        assert_eq!(outcome.retry_count, 0);
    }

    #[test]
    fn redacts_tokens_and_secrets_from_desk03_diagnostics() {
        let raw = "Sidecar failed with aosop_abcdef0123456789 passphrase=super-secret-value token=abc123 sk-livekey999";
        let redacted = redact_diagnostics_text(raw);
        assert!(!redacted.contains("aosop_abcdef"));
        assert!(!redacted.contains("super-secret-value"));
        assert!(!redacted.contains("abc123"));
        assert!(!redacted.contains("sk-livekey999"));
        assert!(redacted.contains("[REDACTED_TOKEN]"));
        assert!(redacted.contains("passphrase=[REDACTED]"));
    }

    #[test]
    fn inspects_migration_states_and_refuses_downgrade_schema() {
        let base = std::env::temp_dir().join(format!("agent-os-p40-mig-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();

        let fresh = inspect_migration_status(&base);
        assert_eq!(fresh.status, "first_install");
        assert!(fresh.original_untouched);
        assert_eq!(fresh.work_admission, "closed");

        std::fs::write(base.join("profile-meta.json"), r#"{"profileSchemaVersion":99}"#).unwrap();
        let downgrade = inspect_migration_status(&base);
        assert_eq!(downgrade.status, "refused_downgrade");
        assert!(downgrade.summary.contains("MIGRATION_SCHEMA_NEWER_UNSUPPORTED"));

        std::fs::create_dir_all(base.join("profile.staging")).unwrap();
        std::fs::write(base.join("profile.staging").join(".migration-state.json"), r#"{"status":"interrupted"}"#).unwrap();
        let interrupted = inspect_migration_status(&base);
        assert_eq!(interrupted.status, "interrupted");
        assert!(interrupted.original_untouched);

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn detects_desktop_platform_with_autostart_off_default() {
        let info = detect_desktop_platform_info(false);
        assert!(!info.launch_at_login_default);
        assert!(!info.tray_available);
        assert!(!info.tray_label.is_empty());
        assert!(!info.fallback_guidance.is_empty());
    }
}
