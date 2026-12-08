// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

//! Rootless Cross-Platform OS Process Sandbox policy & diagnostics for Agent OS Desktop
//! (Phase 15 Sprint 15.4.0 — AO-15E).
//!
//! Provides deterministic Seatbelt profile generation (macOS), rootless `bubblewrap` (`bwrap`)
//! argument building (Linux), Win32 Job Object / Restricted Token policy specs (Windows),
//! and fail-closed `os-native-strict` capability checks with zero privileged daemon required.

use serde::{Deserialize, Serialize};

pub const DENIED_SENSITIVE_PATHS: &[&str] = &[
    ".ssh",
    ".aws",
    ".gnupg",
    "Library/Keychains",
    ".ccd-wallet",
    "local-wallet.vault.json",
    ".vault-device-key",
    ".npmrc",
    ".kube",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum OsSandboxTier {
    Snapshot,
    OsNative,
    OsNativeStrict,
    Container,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowsJobLimits {
    pub kill_on_job_close: bool,
    pub memory_limit_bytes: u64,
    pub active_process_limit: u32,
    pub restricted_token: bool,
    pub network_allowed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OsSandboxStatus {
    pub ok: bool,
    pub platform: String,
    pub configured_tier: OsSandboxTier,
    pub active_tier: OsSandboxTier,
    pub native_backend: String,
    pub native_available: bool,
    pub rootless: bool,
    pub error: Option<String>,
    pub install_guidance: Vec<String>,
}

pub fn build_macos_seatbelt_profile(
    workspace_root: &str,
    temp_dir: &str,
    allow_network: bool,
) -> String {
    let mut lines = vec![
        "(version 1)".to_string(),
        "(deny default)".to_string(),
        "(import \"system.sb\")".to_string(),
        "(allow process-exec)".to_string(),
        "(allow process-fork)".to_string(),
        "(allow file-read* (subpath \"/usr\") (subpath \"/System\") (subpath \"/Library\") (subpath \"/bin\") (subpath \"/sbin\"))".to_string(),
    ];

    for sensitive in DENIED_SENSITIVE_PATHS {
        lines.push(format!(
            "(deny file-read* file-write* (regex #\"/{}(/|$)\"))",
            sensitive
        ));
    }

    lines.push(format!(
        "(allow file-read* file-write* (subpath \"{}\") (subpath \"{}\"))",
        workspace_root.replace('"', "\\\""),
        temp_dir.replace('"', "\\\"")
    ));

    if allow_network {
        lines.push("(allow network*)".to_string());
    } else {
        lines.push("(deny network*)".to_string());
    }

    lines.join("\n")
}

pub fn build_linux_bwrap_args(
    workspace_root: &str,
    command: &str,
    args: &[&str],
    allow_network: bool,
) -> Vec<String> {
    let mut out: Vec<String> = vec![
        "--unshare-pid",
        "--die-with-parent",
        "--new-session",
        "--ro-bind", "/usr", "/usr",
        "--ro-bind", "/lib", "/lib",
        "--ro-bind-try", "/lib64", "/lib64",
        "--ro-bind", "/bin", "/bin",
        "--ro-bind", "/sbin", "/sbin",
        "--proc", "/proc",
        "--dev", "/dev",
        "--tmpfs", "/tmp",
        "--bind", workspace_root, workspace_root,
        "--chdir", workspace_root,
    ]
    .into_iter()
    .map(String::from)
    .collect();

    if !allow_network {
        out.push("--unshare-net".to_string());
    } else {
        out.push("--ro-bind-try".to_string());
        out.push("/etc/resolv.conf".to_string());
        out.push("/etc/resolv.conf".to_string());
    }

    out.push("--".to_string());
    out.push(command.to_string());
    for arg in args {
        out.push((*arg).to_string());
    }
    out
}

pub fn build_windows_job_limits(
    memory_limit_mb: u64,
    active_process_limit: u32,
    allow_network: bool,
) -> WindowsJobLimits {
    let clamped_mb = memory_limit_mb.clamp(64, 16_384);
    let clamped_procs = active_process_limit.clamp(1, 128);
    WindowsJobLimits {
        kill_on_job_close: true,
        memory_limit_bytes: clamped_mb * 1024 * 1024,
        active_process_limit: clamped_procs,
        restricted_token: true,
        network_allowed: allow_network,
    }
}

pub fn resolve_sandbox_status(
    platform: &str,
    configured_tier: OsSandboxTier,
    native_available: bool,
) -> OsSandboxStatus {
    let (native_backend, install_guidance) = match platform {
        "macos" | "darwin" => (
            "macos-seatbelt".to_string(),
            vec![
                "Verify /usr/bin/sandbox-exec is present (bundled with macOS).".to_string(),
            ],
        ),
        "windows" | "win32" => (
            "windows-job-object".to_string(),
            vec![
                "Windows Job Objects & Restricted Tokens are built into Windows 10/11.".to_string(),
            ],
        ),
        _ => (
            "linux-bubblewrap".to_string(),
            vec![
                "Ubuntu / Debian: sudo apt-get install -y bubblewrap".to_string(),
                "Fedora / RHEL: sudo dnf install -y bubblewrap".to_string(),
            ],
        ),
    };

    if configured_tier == OsSandboxTier::OsNativeStrict && !native_available {
        return OsSandboxStatus {
            ok: false,
            platform: platform.to_string(),
            configured_tier,
            active_tier: OsSandboxTier::OsNativeStrict,
            native_backend: native_backend.clone(),
            native_available: false,
            rootless: true,
            error: Some(format!(
                "Fail-closed: os-native-strict requested on {} but {} is unavailable.",
                platform, native_backend
            )),
            install_guidance,
        };
    }

    let active_tier = match configured_tier {
        OsSandboxTier::OsNative if !native_available => OsSandboxTier::Snapshot,
        other => other,
    };

    OsSandboxStatus {
        ok: true,
        platform: platform.to_string(),
        configured_tier,
        active_tier,
        native_backend,
        native_available,
        rootless: true,
        error: None,
        install_guidance,
    }
}

pub fn detect_host_sandbox_status() -> OsSandboxStatus {
    let platform = std::env::consts::OS;
    let configured_tier = match std::env::var("AGENT_OS_SANDBOX_TIER")
        .unwrap_or_default()
        .trim()
        .to_lowercase()
        .as_str()
    {
        "os-native-strict" => OsSandboxTier::OsNativeStrict,
        "os-native" => OsSandboxTier::OsNative,
        "container" => OsSandboxTier::Container,
        _ => OsSandboxTier::Snapshot,
    };

    let native_available = match platform {
        "macos" => std::path::Path::new("/usr/bin/sandbox-exec").exists(),
        "windows" => true, // Win32 Job Objects + Restricted Tokens are kernel-native
        _ => std::path::Path::new("/usr/bin/bwrap").exists()
            || std::path::Path::new("/bin/bwrap").exists(),
    };

    resolve_sandbox_status(platform, configured_tier, native_available)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn macos_seatbelt_denies_vaults_and_toggles_network() {
        let offline = build_macos_seatbelt_profile("/tmp/ws", "/tmp/scratch", false);
        assert!(offline.contains("(deny default)"));
        assert!(offline.contains("/.ssh(/|$)"));
        assert!(offline.contains("/.aws(/|$)"));
        assert!(offline.contains("/Library/Keychains(/|$)"));
        assert!(offline.contains("/local-wallet.vault.json(/|$)"));
        assert!(offline.contains("(subpath \"/tmp/ws\")"));
        assert!(offline.contains("(deny network*)"));

        let online = build_macos_seatbelt_profile("/tmp/ws", "/tmp/scratch", true);
        assert!(online.contains("(allow network*)"));
        assert!(!online.contains("(deny network*)"));
    }

    #[test]
    fn linux_bwrap_scopes_workspace_and_unshares_network() {
        let args = build_linux_bwrap_args("/home/dev/project", "node", &["test.mjs"], false);
        assert!(args.contains(&"--unshare-pid".to_string()));
        assert!(args.contains(&"--die-with-parent".to_string()));
        assert!(args.contains(&"--unshare-net".to_string()));
        assert!(args.contains(&"--tmpfs".to_string()));
        let bind_idx = args.iter().position(|a| a == "--bind").expect("bind flag");
        assert_eq!(args[bind_idx + 1], "/home/dev/project");
        assert_eq!(args[bind_idx + 2], "/home/dev/project");
    }

    #[test]
    fn windows_job_limits_enforce_kill_on_close_and_clamping() {
        let limits = build_windows_job_limits(512, 8, false);
        assert!(limits.kill_on_job_close);
        assert!(limits.restricted_token);
        assert_eq!(limits.memory_limit_bytes, 512 * 1024 * 1024);
        assert_eq!(limits.active_process_limit, 8);
        assert!(!limits.network_allowed);

        let clamped = build_windows_job_limits(1, 0, true);
        assert_eq!(clamped.memory_limit_bytes, 64 * 1024 * 1024);
        assert_eq!(clamped.active_process_limit, 1);
    }

    #[test]
    fn strict_tier_fails_closed_when_backend_missing() {
        let status = resolve_sandbox_status("linux", OsSandboxTier::OsNativeStrict, false);
        assert!(!status.ok);
        assert_eq!(status.active_tier, OsSandboxTier::OsNativeStrict);
        assert!(status.error.as_deref().unwrap_or("").contains("Fail-closed"));
        assert!(!status.install_guidance.is_empty());

        let fallback = resolve_sandbox_status("linux", OsSandboxTier::OsNative, false);
        assert!(fallback.ok);
        assert_eq!(fallback.active_tier, OsSandboxTier::Snapshot);
    }
}
