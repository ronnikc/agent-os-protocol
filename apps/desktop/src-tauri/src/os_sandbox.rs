// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

//! Rootless Cross-Platform OS Process Sandbox policy & diagnostics for Agent OS Desktop
//! (Phase 15 Sprint 15.4.0 — AO-15E; zero-credential env scrub — Sprint 37.3.0 AO-37C).
//!
//! Provides deterministic Seatbelt profile generation (macOS), rootless `bubblewrap` (`bwrap`)
//! argument building (Linux), Win32 Job Object / Restricted Token policy specs (Windows),
//! and fail-closed `os-native-strict` capability checks with zero privileged daemon required.
//!
//! Spawn paths: this crate does not itself spawn sandboxed agent processes on any platform
//! (the only process it spawns is the trusted host Panel sidecar, which must keep the owner's
//! credentials). Sandboxed children are launched by `packages/local-sandbox`. Every Linux
//! argument vector this module builds is zero-credential (`--clearenv` + explicit `--setenv`
//! of a verified scrubbed env) — there is no env-inheriting builder.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

pub const SANDBOX_CREDENTIAL_LEAK_BLOCKED: &str = "SANDBOX_CREDENTIAL_LEAK_BLOCKED";

/// Env names the sandbox owns: incoming copies are always dropped and only the values passed
/// explicitly by the host are injected.
pub const SANDBOX_PROXY_URL_ENV: &str = "AGENT_OS_PROXY_URL";
pub const SANDBOX_SESSION_TOKEN_ENV: &str = "AGENT_OS_SESSION_TOKEN";
pub const SANDBOX_PROXY_SOCKET_ENV: &str = "AGENT_OS_PROXY_SOCKET";
const RESERVED_SANDBOX_ENV_KEYS: &[&str] = &[
    SANDBOX_PROXY_URL_ENV,
    SANDBOX_SESSION_TOKEN_ENV,
    SANDBOX_PROXY_SOCKET_ENV,
];

/// In-sandbox path the host credential-proxy unix socket is bound to (Linux).
pub const SANDBOX_PROXY_SOCKET_MOUNT: &str = "/run/agent-os/proxy.sock";

pub const ALLOWED_SANDBOX_BASE_ENV_KEYS: &[&str] = &[
    "PATH",
    "HOME",
    "USERPROFILE",
    "TMPDIR",
    "TEMP",
    "TMP",
    "LANG",
    "LC_ALL",
    "TERM",
    "COLORTERM",
    "NO_COLOR",
    "TZ",
    "NODE_ENV",
    "SystemRoot",
    "ComSpec",
    "PATHEXT",
    "WINDIR",
];

pub const SENSITIVE_ENV_EXACT_KEYS: &[&str] = &[
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "XAI_API_KEY",
    "DEEPSEEK_API_KEY",
    "OPENROUTER_API_KEY",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "HF_TOKEN",
    "AGENT_OS_FORGE_HF_TOKEN",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "NPM_TOKEN",
    "CARGO_REGISTRY_TOKEN",
    "DATABASE_PASSWORD",
];

/// Case-insensitive name fragments that mark an env entry as a credential. Mirrors
/// `SECRET_ENV_NAME_RE` in `packages/local-sandbox/src/os-sandbox.ts` (plus `PASSPHRASE`).
pub const SENSITIVE_ENV_NAME_FRAGMENTS: &[&str] = &[
    "KEY",
    "TOKEN",
    "SECRET",
    "PASSWORD",
    "PASSWD",
    "PASSPHRASE",
    "CREDENTIAL",
    "AUTH",
    "COOKIE",
    "PRIVATE",
    "SEED",
    "MNEMONIC",
    "APIKEY",
    "SIGNING",
];

/// Case-insensitive whole name segments (split on `_`, `-`, `.`) that mark a credential but are
/// too short to match as fragments (`PASS` would hit `COMPASS`, `PAT` would hit `PATH`).
pub const SENSITIVE_ENV_NAME_SEGMENTS: &[&str] = &["PASS", "PAT"];

/// Case-insensitive provider name prefixes. Mirrors `SENSITIVE_ENV_PREFIX_RE` in
/// `packages/local-sandbox/src/os-sandbox.ts` plus BYOK providers added since.
pub const SENSITIVE_ENV_KEY_PREFIXES: &[&str] = &[
    "ANTHROPIC_",
    "OPENAI_",
    "GEMINI_",
    "GOOGLE_API",
    "XAI_",
    "DEEPSEEK_",
    "OPENROUTER_",
    "AWS_",
    "AZURE_",
    "GCP_",
    "GH_",
    "GITHUB_",
    "SLACK_",
    "DISCORD_",
    "TELEGRAM_",
    "SUPABASE_",
    "DREAMBASE_",
    "CONCORDIUM_",
    "VERCEL_",
    "DAYTONA_",
    "E2B_",
    "MODAL_",
    "UPSTASH_",
    "AGENT37_",
    "NPM_TOKEN",
];

/// Token-shaped credential value: `prefix` must start the value or follow a non-word character
/// (`[A-Za-z0-9_]`, i.e. JS `\b`), and be followed by at least `min_body` body characters.
struct ValueTokenPattern {
    prefix: &'static str,
    min_body: usize,
    body: fn(char) -> bool,
    /// Characters that, when immediately preceding `prefix`, mean it does NOT start a token.
    blocks_prefix: fn(char) -> bool,
}

fn is_token_body(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_' || c == '-'
}

fn is_alnum_body(c: char) -> bool {
    c.is_ascii_alphanumeric()
}

fn is_github_pat_body(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

fn is_upper_alnum_body(c: char) -> bool {
    c.is_ascii_uppercase() || c.is_ascii_digit()
}

fn is_hex_body(c: char) -> bool {
    c.is_ascii_hexdigit()
}

const fn token(prefix: &'static str, min_body: usize, body: fn(char) -> bool) -> ValueTokenPattern {
    ValueTokenPattern {
        prefix,
        min_body,
        body,
        blocks_prefix: is_word_char,
    }
}

/// Like [`token`], but only an alphanumeric character blocks the prefix, so `FOO_xai-…` is still
/// a token start (TS: `(?<![A-Za-z0-9])`). Used for the xAI key shape.
const fn alnum_bounded_token(
    prefix: &'static str,
    min_body: usize,
    body: fn(char) -> bool,
) -> ValueTokenPattern {
    ValueTokenPattern {
        prefix,
        min_body,
        body,
        blocks_prefix: is_alnum_body,
    }
}

const SENSITIVE_VALUE_TOKENS: &[ValueTokenPattern] = &[
    token("sk-", 12, is_token_body),
    token("ghp_", 16, is_alnum_body),
    token("gho_", 16, is_alnum_body),
    token("ghu_", 16, is_alnum_body),
    token("ghs_", 16, is_alnum_body),
    token("ghr_", 16, is_alnum_body),
    token("github_pat_", 16, is_github_pat_body),
    token("glpat-", 20, is_token_body),
    token("hf_", 20, is_alnum_body),
    token("npm_", 30, is_alnum_body),
    // xAI: `xai-` + >= 20 alphanumerics (identical to guardrails.ts, sandbox-env-secrets.ts, byok.ts).
    alnum_bounded_token("xai-", 20, is_alnum_body),
    token("xoxa-", 10, is_token_body),
    token("xoxb-", 10, is_token_body),
    token("xoxp-", 10, is_token_body),
    token("xoxr-", 10, is_token_body),
    token("xoxs-", 10, is_token_body),
    token("AKIA", 16, is_upper_alnum_body),
    token("ASIA", 16, is_upper_alnum_body),
    token("AIza", 20, is_token_body),
    token("aosop_", 24, is_hex_body),
];

/// Minimum length of a bare hex run treated as raw key material (32-byte keys). Shorter runs
/// (40-char git SHAs etc.) are not secrets.
const RAW_HEX_KEY_MIN_LEN: usize = 64;
const BEARER_MIN_BODY: usize = 16;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScrubbedSandboxEnv {
    pub env: Vec<(String, String)>,
    pub stripped_keys: Vec<String>,
    pub zero_secret_verified: bool,
}

fn is_reserved_sandbox_env_key(key: &str) -> bool {
    RESERVED_SANDBOX_ENV_KEYS
        .iter()
        .any(|reserved| reserved.eq_ignore_ascii_case(key))
}

fn is_word_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// True when `value[idx..]` starts at a token boundary: start of value, or the preceding char is
/// not one that `blocks_prefix` (word chars for most shapes, alphanumerics for `xai-`).
fn at_token_boundary(value: &str, idx: usize, blocks_prefix: fn(char) -> bool) -> bool {
    value[..idx]
        .chars()
        .next_back()
        .is_none_or(|prev| !blocks_prefix(prev))
}

/// Case-insensitive (ASCII) name classifier.
pub fn is_sensitive_env_name(key: &str) -> bool {
    let upper = key.to_ascii_uppercase();
    if SENSITIVE_ENV_EXACT_KEYS.contains(&upper.as_str())
        || SENSITIVE_ENV_KEY_PREFIXES
            .iter()
            .any(|prefix| upper.starts_with(prefix))
        || SENSITIVE_ENV_NAME_FRAGMENTS
            .iter()
            .any(|fragment| upper.contains(fragment))
    {
        return true;
    }
    upper
        .split(['_', '-', '.'])
        .any(|segment| SENSITIVE_ENV_NAME_SEGMENTS.contains(&segment))
}

fn has_token_pattern(value: &str) -> bool {
    SENSITIVE_VALUE_TOKENS.iter().any(|pattern| {
        value.match_indices(pattern.prefix).any(|(idx, prefix)| {
            at_token_boundary(value, idx, pattern.blocks_prefix)
                && value[idx + prefix.len()..]
                    .chars()
                    .take_while(|c| (pattern.body)(*c))
                    .count()
                    >= pattern.min_body
        })
    })
}

/// `-----BEGIN … PRIVATE KEY-----` (PKCS#8, RSA, EC, OpenSSH, encrypted, PGP key blocks).
/// Certificates and public keys are not secrets.
fn has_private_key_block(value: &str) -> bool {
    value.match_indices("-----BEGIN ").any(|(idx, marker)| {
        let rest = &value[idx + marker.len()..];
        rest.find("-----")
            .is_some_and(|end| rest[..end].contains("PRIVATE KEY"))
    })
}

fn has_bearer_token(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    lower.match_indices("bearer").any(|(idx, word)| {
        if !at_token_boundary(value, idx, is_word_char) {
            return false;
        }
        let after = &value[idx + word.len()..];
        let token = after.trim_start();
        token.len() < after.len()
            && token
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || "._~+/=-".contains(*c))
                .count()
                >= BEARER_MIN_BODY
    })
}

/// `scheme://user:password@host` — a URL carrying an inline password.
fn has_url_password(value: &str) -> bool {
    value.match_indices("://").any(|(idx, sep)| {
        let rest = &value[idx + sep.len()..];
        let authority_end = rest
            .find(|c: char| c == '/' || c == '?' || c == '#' || c.is_whitespace())
            .unwrap_or(rest.len());
        let authority = &rest[..authority_end];
        authority.rfind('@').is_some_and(|at| {
            authority[..at]
                .split_once(':')
                .is_some_and(|(_, password)| !password.is_empty())
        })
    })
}

/// Bare (optionally `0x`-prefixed) hex run of at least 64 chars bounded by non-alphanumerics.
fn has_raw_hex_key(value: &str) -> bool {
    value
        .split(|c: char| !c.is_ascii_alphanumeric())
        .any(|run| {
            let digits = run
                .strip_prefix("0x")
                .or_else(|| run.strip_prefix("0X"))
                .unwrap_or(run);
            digits.len() >= RAW_HEX_KEY_MIN_LEN && digits.chars().all(|c| c.is_ascii_hexdigit())
        })
}

/// Value classifier for provider tokens, private keys, bearer headers and URL passwords.
pub fn is_sensitive_env_value(value: &str) -> bool {
    has_token_pattern(value)
        || has_private_key_block(value)
        || has_bearer_token(value)
        || has_url_password(value)
        || has_raw_hex_key(value)
}

/// Shared conformance contract: `packages/local-sandbox/fixtures/sandbox-secret-env-vectors.json`.
/// Names are matched case-insensitively; values are matched on token boundaries only.
pub fn is_sensitive_env_entry(key: &str, value: &str) -> bool {
    if is_reserved_sandbox_env_key(key) {
        // Sandbox-owned entries: the scoped session token is itself a 64-hex string, so only
        // provider-credential shapes are checked here.
        return has_token_pattern(value)
            || has_private_key_block(value)
            || has_bearer_token(value)
            || has_url_password(value);
    }
    is_sensitive_env_name(key) || is_sensitive_env_value(value)
}

pub fn scrub_sandbox_env(
    raw_env: &[(String, String)],
    proxy_url: Option<&str>,
    session_token: Option<&str>,
) -> ScrubbedSandboxEnv {
    let mut env = Vec::new();
    let mut stripped_keys = Vec::new();

    for (key, value) in raw_env {
        if is_reserved_sandbox_env_key(key) {
            continue;
        }
        let is_allowed_base = ALLOWED_SANDBOX_BASE_ENV_KEYS
            .iter()
            .any(|allowed| allowed.eq_ignore_ascii_case(key));
        if !is_allowed_base || is_sensitive_env_entry(key, value) {
            stripped_keys.push(key.clone());
            continue;
        }
        env.push((key.clone(), value.clone()));
    }

    if let Some(url) = proxy_url.filter(|url| !url.is_empty()) {
        env.push((SANDBOX_PROXY_URL_ENV.to_string(), url.to_string()));
    }
    if let Some(token) = session_token.filter(|token| !token.is_empty()) {
        env.push((SANDBOX_SESSION_TOKEN_ENV.to_string(), token.to_string()));
    }

    let zero_secret_verified = verify_zero_credential_env(&env).is_ok();
    ScrubbedSandboxEnv {
        env,
        stripped_keys,
        zero_secret_verified,
    }
}

pub fn verify_zero_credential_env(env: &[(String, String)]) -> Result<(), String> {
    let leaked: Vec<String> = env
        .iter()
        .filter(|(k, v)| is_sensitive_env_entry(k, v))
        .map(|(k, _)| k.clone())
        .collect();
    if leaked.is_empty() {
        Ok(())
    } else {
        Err(format!(
            "{}: prohibited credential env entries detected: {}",
            SANDBOX_CREDENTIAL_LEAK_BLOCKED,
            leaked.join(", ")
        ))
    }
}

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

/// Directories never descended into while looking for repo secret files to mask.
const SECRET_MASK_SKIP_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    "vendor",
    ".venv",
    "venv",
    "__pycache__",
    ".next",
    ".turbo",
    ".cache",
];
const SECRET_MASK_MAX_DEPTH: usize = 3;
const SECRET_MASK_MAX_DIRS: usize = 4096;

/// A path inside the workspace that is hidden from the sandboxed child.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "path", rename_all = "camelCase")]
pub enum SecretMask {
    /// Covered by a read-only `/dev/null` bind. bwrap bind mounts are `nodev`, so any open
    /// inside the sandbox fails with `EACCES` and the host file cannot be written or removed.
    File(String),
    /// Replaced by an empty tmpfs.
    Dir(String),
}

impl SecretMask {
    pub fn path(&self) -> &str {
        match self {
            SecretMask::File(p) | SecretMask::Dir(p) => p,
        }
    }
}

/// Committed, secret-free dotenv templates stay readable (tooling copies them into `.env`).
const DOTENV_TEMPLATE_NAMES: &[&str] = &[".env.example", ".env.sample", ".env.template"];

fn is_dotenv_file_name(name: &str) -> bool {
    (name == ".env" || name.starts_with(".env.")) && !DOTENV_TEMPLATE_NAMES.contains(&name)
}

fn push_mask(
    masks: &mut Vec<SecretMask>,
    in_sandbox: &Path,
    host_path: &Path,
    canonical_root: &Path,
    workspace_root: &Path,
) {
    let Ok(meta) = std::fs::symlink_metadata(host_path) else {
        return;
    };
    let (target, is_dir) = if meta.file_type().is_symlink() {
        // Only a symlink resolving inside the workspace is readable in the sandbox; mask its
        // target. Targets outside the workspace are not mounted at all.
        let Ok(resolved) = std::fs::canonicalize(host_path) else {
            return;
        };
        let Ok(rel) = resolved.strip_prefix(canonical_root) else {
            return;
        };
        (workspace_root.join(rel), resolved.is_dir())
    } else {
        (in_sandbox.to_path_buf(), meta.is_dir())
    };
    let path = target.to_string_lossy().into_owned();
    let mask = if is_dir {
        SecretMask::Dir(path)
    } else {
        SecretMask::File(path)
    };
    if !masks.contains(&mask) {
        masks.push(mask);
    }
}

/// Finds repo secret files (`.env`, `.env.*`) and `DENIED_SENSITIVE_PATHS` entries inside the
/// workspace (up to 3 levels deep, skipping dependency/build dirs) so the sandbox can mask them.
/// Fails closed when the workspace cannot be read or the scan budget is exhausted.
pub fn collect_workspace_secret_masks(workspace_root: &str) -> Result<Vec<SecretMask>, String> {
    let root = PathBuf::from(workspace_root);
    let canonical_root = std::fs::canonicalize(&root)
        .map_err(|e| format!("sandbox workspace root {workspace_root} is not readable: {e}"))?;
    let mut masks = Vec::new();
    let mut queue: Vec<(PathBuf, usize)> = vec![(PathBuf::new(), 0)];
    let mut visited = 0usize;

    while let Some((rel_dir, depth)) = queue.pop() {
        visited += 1;
        if visited > SECRET_MASK_MAX_DIRS {
            return Err(format!(
                "sandbox secret-file scan exceeded {SECRET_MASK_MAX_DIRS} directories under {workspace_root}"
            ));
        }
        let host_dir = canonical_root.join(&rel_dir);
        let sandbox_dir = root.join(&rel_dir);

        for denied in DENIED_SENSITIVE_PATHS.iter().filter(|d| d.contains('/')) {
            push_mask(
                &mut masks,
                &sandbox_dir.join(denied),
                &host_dir.join(denied),
                &canonical_root,
                &root,
            );
        }

        let entries = match std::fs::read_dir(&host_dir) {
            Ok(entries) => entries,
            // The child runs as the same uid: a subdirectory the host cannot list is not
            // listable inside the sandbox either. Only the root itself must be readable.
            Err(_) if depth > 0 => continue,
            Err(e) => {
                return Err(format!(
                    "sandbox secret-file scan failed for {}: {e}",
                    host_dir.display()
                ))
            }
        };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            // A directory called `.env` is usually a Python virtualenv, not a dotenv file.
            let is_dotenv = is_dotenv_file_name(&name) && !file_type.is_dir();
            if is_dotenv || DENIED_SENSITIVE_PATHS.contains(&name.as_str()) {
                push_mask(
                    &mut masks,
                    &sandbox_dir.join(&name),
                    &host_dir.join(&name),
                    &canonical_root,
                    &root,
                );
                continue;
            }
            if file_type.is_dir()
                && depth < SECRET_MASK_MAX_DEPTH
                && !SECRET_MASK_SKIP_DIRS.contains(&name.as_str())
            {
                queue.push((rel_dir.join(&name), depth + 1));
            }
        }
    }

    masks.sort_by(|a, b| a.path().cmp(b.path()));
    Ok(masks)
}

pub const SANDBOX_GIT_PROTECTION_REFUSED: &str = "SANDBOX_GIT_PROTECTION_REFUSED";

/// Git config keys whose value is credential material. Mirrors TS `GIT_CONFIG_SECRET_KEYS`
/// (packages/protocol-core/src/sandbox-git-protection.ts).
const GIT_CONFIG_SECRET_KEYS: &[&str] = &[
    "extraheader",
    "helper",
    "smtppass",
    "password",
    "passwd",
    "token",
    "oauthtoken",
    "accesstoken",
    "privatetoken",
];

fn is_url_scheme_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-')
}

/// `scheme://userinfo@` anywhere in `line` (case-insensitive scheme). Mirrors the TS regex
/// `/([a-z][a-z0-9+.-]*:\/\/)[^\s/@"'\\\]]+@/i`.
fn has_url_userinfo(line: &str) -> bool {
    let chars: Vec<char> = line.chars().collect();
    let mut i = 0usize;
    while i + 3 <= chars.len() {
        if chars[i] == ':' && chars.get(i + 1) == Some(&'/') && chars.get(i + 2) == Some(&'/') {
            let mut j = i;
            let mut has_letter = false;
            while j > 0 && is_url_scheme_char(chars[j - 1]) {
                j -= 1;
                if chars[j].is_ascii_alphabetic() {
                    has_letter = true;
                }
            }
            if has_letter {
                let mut k = i + 3;
                let start = k;
                while k < chars.len()
                    && !chars[k].is_whitespace()
                    && !matches!(chars[k], '/' | '@' | '"' | '\'' | '\\' | ']')
                {
                    k += 1;
                }
                if k > start && chars.get(k) == Some(&'@') {
                    return true;
                }
            }
        }
        i += 1;
    }
    false
}

/// True when git config text carries credentials: URL userinfo (`https://user:token@host`) or a
/// secret key (`extraHeader`, `helper`, `smtpPass`, `password`, `token`, …). Shared vectors
/// `gitConfigCredentialVectors` pin parity with TS `redactGitConfigCredentials`.
pub fn git_config_has_credentials(text: &str) -> bool {
    for line in text.split('\n') {
        let t = line.trim_start();
        if !t.starts_with('[') {
            let key: String = t
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '-')
                .collect();
            if key.chars().next().is_some_and(|c| c.is_ascii_alphabetic()) {
                let rest = t[key.len()..].trim_start();
                if (rest.is_empty() || rest.starts_with('='))
                    && GIT_CONFIG_SECRET_KEYS.contains(&key.to_ascii_lowercase().as_str())
                {
                    return true;
                }
            }
        }
        if has_url_userinfo(line) {
            return true;
        }
    }
    false
}

struct GitConfigEntry {
    section: String,
    key: String,
    value: String,
}

fn parse_git_config_value(raw: &str) -> String {
    let mut out = String::new();
    let mut quoted = false;
    let mut it = raw.chars();
    while let Some(c) = it.next() {
        match c {
            '\\' => {
                if let Some(n) = it.next() {
                    out.push(match n {
                        'n' => '\n',
                        't' => '\t',
                        other => other,
                    });
                }
            }
            '"' => quoted = !quoted,
            '#' | ';' if !quoted => break,
            other => out.push(other),
        }
    }
    out.trim().to_string()
}

/// Minimal git-config parser (section name lowercased, subsection dropped). Mirrors TS `parseGitConfig`.
fn parse_git_config(text: &str) -> Vec<GitConfigEntry> {
    let mut out = Vec::new();
    let mut section = String::new();
    let lines: Vec<&str> = text.lines().collect();
    let mut i = 0usize;
    while i < lines.len() {
        let mut line = lines[i].to_string();
        while line.ends_with('\\') && i + 1 < lines.len() {
            line.pop();
            i += 1;
            line.push_str(lines[i]);
        }
        i += 1;
        let mut t = line.trim().to_string();
        if t.is_empty() || t.starts_with('#') || t.starts_with(';') {
            continue;
        }
        if t.starts_with('[') {
            let Some(end) = t.find(']') else { continue };
            let head = t[1..end].trim();
            let name: String = head
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '.' || *c == '-')
                .collect();
            section = name.split('.').next().unwrap_or("").to_ascii_lowercase();
            t = t[end + 1..].trim().to_string();
            if t.is_empty() {
                continue;
            }
        }
        let key: String = t
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || *c == '-')
            .collect();
        if key.is_empty() || section.is_empty() || !key.chars().next().is_some_and(|c| c.is_ascii_alphabetic()) {
            continue;
        }
        let rest = t[key.len()..].trim_start();
        let value = if let Some(v) = rest.strip_prefix('=') {
            parse_git_config_value(v)
        } else if rest.is_empty() {
            "true".to_string()
        } else {
            continue;
        };
        out.push(GitConfigEntry {
            section: section.clone(),
            key: key.to_ascii_lowercase(),
            value,
        });
    }
    out
}

/// Config keys git runs as a command (first token is a program path). Mirrors TS `isCommandKey`.
fn is_git_command_key(e: &GitConfigEntry) -> bool {
    match (e.section.as_str(), e.key.as_str()) {
        ("core", "fsmonitor" | "sshcommand" | "pager" | "editor" | "askpass") => true,
        ("sequence", "editor") | ("diff", "external" | "command" | "textconv") => true,
        ("gpg", "program") | ("uploadpack", "packobjectshook") | ("credential", "helper") => true,
        ("filter", "clean" | "smudge" | "process") | ("merge", "driver") => true,
        ("pager", _) => true,
        ("alias", _) => e.value.starts_with('!'),
        _ => false,
    }
}

fn first_command_token(value: &str) -> Option<String> {
    let v = value.trim();
    let v = v.strip_prefix('!').unwrap_or(v).trim();
    if v.is_empty() {
        return None;
    }
    if let Some(q) = v.chars().next().filter(|c| *c == '"' || *c == '\'') {
        let rest = &v[1..];
        return rest.find(q).filter(|&e| e > 0).map(|e| rest[..e].to_string());
    }
    v.split_whitespace().next().map(String::from)
}

/// Git metadata protection inside a writable agent-runtime workspace (mirrors TS
/// `planWorkspaceGitProtection` in `metadata` mode, as used by `@agent-os/adapters`
/// `resolveOsSandboxExecution`). Commits keep working — objects, refs, the index, `HEAD`, logs,
/// `packed-refs`, `COMMIT_EDITMSG`, `ORIG_HEAD` stay writable — while what the HOST executes or is
/// redirected by is read-only: `config`, `config.worktree`, `commondir`, `gitdir`, `hooks/`,
/// `info/` of every in-root git dir (top level, nested repos, `.git/modules/**`,
/// `.git/worktrees/*`), gitfiles, `.husky` / `.githooks`, `core.hooksPath`, in-root programs
/// config runs (`core.fsmonitor`, `filter.*.clean`, …) and in-root `include.path` configs. Each
/// git dir, and every dir between a `.git` and a submodule / worktree git dir inside it, is
/// `pinned` (bound onto itself) so it cannot be renamed and replaced. Submodule gitfiles are found
/// through the gitlinks of every protected index, at any depth. A git dir whose metadata is
/// symlinked is read-only as a whole. Credential-bearing configs inside the workspace are MASKED
/// here (the Rust planner has no redacted-copy file to bind). A `.git` symlink, or a hook/program
/// path that does not exist yet but would be created inside the workspace, refuses the plan. New
/// nested repositories (and a gitlink to them in the writable index) or a new `commondir` cannot be
/// refused by a mount namespace: [`audit_workspace_git_after_run`] quarantines them after the run.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitProtectionPlan {
    pub read_only: Vec<String>,
    pub masked_configs: Vec<String>,
    pub external_git_dirs: Vec<String>,
    /// Bound read-write onto themselves (before `read_only`, parents first).
    pub pinned_dirs: Vec<String>,
    /// Every `.git` entry protected (the post-run audit treats any other as new).
    pub git_entries: Vec<String>,
    /// In-root git dirs: (git dir, worktree top when known, read-only as a whole).
    pub repos: Vec<(String, Option<String>, bool)>,
}

const GIT_DIR_METADATA_FILES: &[&str] = &["config", "config.worktree", "commondir", "gitdir"];
const GIT_DIR_METADATA_DIRS: &[&str] = &["hooks", "info"];
const MAX_GITLINKS_PER_INDEX: usize = 1024;
/// Suffix given to quarantined git metadata (`.git.agent-os-quarantined-<ms>`).
pub const SANDBOX_GIT_QUARANTINE_SUFFIX: &str = ".agent-os-quarantined";

struct GitPlanner {
    canonical_root: PathBuf,
    root: PathBuf,
    home: Option<PathBuf>,
    read_only: Vec<PathBuf>,
    masked_configs: Vec<PathBuf>,
    external: Vec<PathBuf>,
    pinned: Vec<PathBuf>,
    repos: Vec<(PathBuf, Option<PathBuf>, bool)>,
    seen_configs: Vec<PathBuf>,
    seen_git_dirs: Vec<PathBuf>,
    refusal: Option<String>,
}

impl GitPlanner {
    fn in_root(&self, real: &Path) -> bool {
        real.starts_with(&self.canonical_root)
    }

    fn to_root_path(&self, real: &Path) -> PathBuf {
        match real.strip_prefix(&self.canonical_root) {
            Ok(rel) => self.root.join(rel),
            Err(_) => real.to_path_buf(),
        }
    }

    fn add_read_only(&mut self, p: &Path) -> bool {
        let Ok(real) = std::fs::canonicalize(p) else {
            return false;
        };
        if !self.in_root(&real) || real == self.canonical_root {
            return false;
        }
        let mapped = self.to_root_path(&real);
        if !self.read_only.contains(&mapped) {
            self.read_only.push(mapped);
        }
        true
    }

    fn pin(&mut self, real: &Path) {
        if !self.in_root(real) || real == self.canonical_root {
            return;
        }
        let mapped = self.to_root_path(real);
        if !self.pinned.contains(&mapped) {
            self.pinned.push(mapped);
        }
    }

    fn expand_home(&self, p: &str) -> PathBuf {
        match (p.strip_prefix("~/"), &self.home) {
            (Some(rest), Some(home)) => home.join(rest),
            _ => PathBuf::from(p),
        }
    }

    fn protect_executed_path(&mut self, p: &Path, what: &str) {
        if self.add_read_only(p) {
            return;
        }
        if let Ok(real) = std::fs::canonicalize(p) {
            if real == self.canonical_root && self.refusal.is_none() {
                self.refusal = Some(format!(
                    "{what} resolves to the workspace root itself; any sandboxed command could plant it"
                ));
            }
            return;
        }
        let mut cur = p.to_path_buf();
        while let Some(parent) = cur.parent().map(Path::to_path_buf) {
            if let Ok(real) = std::fs::canonicalize(&parent) {
                if self.in_root(&real) && self.refusal.is_none() {
                    self.refusal = Some(format!(
                        "{what} ({}) does not exist yet but would be created inside the workspace, where a sandboxed command could plant it",
                        p.display()
                    ));
                }
                return;
            }
            cur = parent;
        }
    }

    fn protect_config_targets(&mut self, entries: &[GitConfigEntry], worktree_top: &Path) {
        for e in entries {
            if e.section == "core" && e.key == "hookspath" {
                let p = self.expand_home(&e.value);
                let target = if p.is_absolute() { p } else { worktree_top.join(p) };
                self.protect_executed_path(&target, "core.hooksPath");
                continue;
            }
            if !is_git_command_key(e) {
                continue;
            }
            let Some(tok) = first_command_token(&e.value) else {
                continue;
            };
            let p = self.expand_home(&tok);
            if !p.is_absolute() && !tok.contains('/') && !tok.contains('\\') {
                continue; // bare names are looked up on PATH
            }
            let target = if p.is_absolute() { p } else { worktree_top.join(p) };
            let what = format!("git config {}.{}", e.section, e.key);
            self.protect_executed_path(&target, &what);
        }
    }

    fn visit_config(&mut self, config: &Path, worktree_top: &Path, depth: usize) {
        if depth > 5 {
            return;
        }
        let Ok(real) = std::fs::canonicalize(config) else {
            return;
        };
        if self.seen_configs.contains(&real) {
            return;
        }
        self.seen_configs.push(real.clone());
        let Ok(text) = std::fs::read_to_string(&real) else {
            return;
        };
        if self.in_root(&real) {
            self.add_read_only(&real);
            if git_config_has_credentials(&text) {
                let mapped = self.to_root_path(&real);
                if !self.masked_configs.contains(&mapped) {
                    self.masked_configs.push(mapped);
                }
            }
        }
        let entries = parse_git_config(&text);
        self.protect_config_targets(&entries, worktree_top);
        for e in &entries {
            if (e.section == "include" || e.section == "includeif") && e.key == "path" && !e.value.is_empty() {
                let p = self.expand_home(&e.value);
                let next = if p.is_absolute() {
                    p
                } else {
                    real.parent().unwrap_or(Path::new("/")).join(p)
                };
                self.visit_config(&next, worktree_top, depth + 1);
            }
        }
    }

    fn protect_link_targets(&mut self, dir: &Path, only: Option<&[&str]>) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten().take(256) {
            let name = entry.file_name().to_string_lossy().into_owned();
            if only.is_some_and(|o| !o.contains(&name.as_str())) {
                continue;
            }
            if entry.file_type().map(|t| t.is_symlink()).unwrap_or(false) {
                self.add_read_only(&entry.path());
            }
        }
    }

    /// One in-root git dir: pin it (and the dirs between its `.git` and itself), bind its
    /// metadata read-only, create missing `hooks/` / `info/` so they can be bound.
    fn protect_git_dir_metadata(&mut self, real: &Path, worktree: Option<PathBuf>) {
        let names: Vec<&str> = GIT_DIR_METADATA_FILES.iter().chain(GIT_DIR_METADATA_DIRS).copied().collect();
        let is_link = |n: &str| {
            std::fs::symlink_metadata(real.join(n))
                .map(|m| m.file_type().is_symlink())
                .unwrap_or(false)
        };
        let mapped = self.to_root_path(real);
        if names.iter().any(|n| is_link(n)) {
            // A link inside a writable dir can be replaced: read-only as a whole.
            self.add_read_only(real);
            self.repos.push((mapped, worktree, true));
            self.protect_link_targets(real, Some(&names));
            return;
        }
        if let Ok(rel) = real.strip_prefix(&self.canonical_root) {
            let segs: Vec<_> = rel.components().map(|c| c.as_os_str().to_os_string()).collect();
            if let Some(first) = segs.iter().position(|s| s == ".git") {
                let mut cur = self.canonical_root.clone();
                for (j, s) in segs.iter().enumerate() {
                    cur.push(s);
                    if j >= first && j + 1 < segs.len() {
                        self.pin(&cur.clone());
                    }
                }
            }
        }
        self.pin(real);
        for d in GIT_DIR_METADATA_DIRS {
            let p = real.join(d);
            if std::fs::symlink_metadata(&p).is_err() {
                let _ = std::fs::create_dir(&p); // else left to the post-run audit
            }
            self.add_read_only(&p);
        }
        for f in GIT_DIR_METADATA_FILES {
            self.add_read_only(&real.join(f));
        }
        self.repos.push((mapped, worktree, false));
    }

    fn worktree_top_of(git_dir: &Path) -> Option<PathBuf> {
        let cfg = std::fs::read_to_string(git_dir.join("config")).unwrap_or_default();
        if let Some(wt) = parse_git_config(&cfg)
            .into_iter()
            .find(|e| e.section == "core" && e.key == "worktree" && !e.value.is_empty())
        {
            return std::fs::canonicalize(git_dir.join(wt.value)).ok();
        }
        let back = std::fs::read_to_string(git_dir.join("gitdir")).ok()?;
        let back = back.trim();
        if back.is_empty() {
            return None;
        }
        std::fs::canonicalize(git_dir.join(back)).ok()?.parent().map(Path::to_path_buf)
    }

    fn walk_modules(&mut self, dir: &Path, worktree_top: &Path, d: usize) {
        if d > 4 {
            return;
        }
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        let names: Vec<String> = entries
            .flatten()
            .take(256)
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        if d > 0 && names.iter().any(|n| n == "HEAD") && names.iter().any(|n| n == "config") {
            let own = Self::worktree_top_of(dir);
            self.visit_git_dir(dir, worktree_top, 1, own);
            self.walk_modules(&dir.join("modules"), worktree_top, d + 1);
            return;
        }
        for n in names {
            let p = dir.join(&n);
            if n == "config" || n == "config.worktree" {
                self.visit_config(&p, worktree_top, 0);
            } else if p.is_dir() && !["objects", "refs", "logs", "lfs", "hooks", "info"].contains(&n.as_str()) {
                self.walk_modules(&p, worktree_top, d + 1);
            }
        }
    }

    fn visit_git_dir(&mut self, git_dir: &Path, worktree_top: &Path, depth: usize, own: Option<PathBuf>) {
        let Ok(real) = std::fs::canonicalize(git_dir) else {
            return;
        };
        if self.seen_git_dirs.contains(&real) {
            return;
        }
        self.seen_git_dirs.push(real.clone());
        if self.in_root(&real) {
            let own = own.map(|o| std::fs::canonicalize(&o).unwrap_or(o)).map(|o| self.to_root_path(&o));
            self.protect_git_dir_metadata(&real, own);
        } else if !self.external.contains(&real) {
            self.external.push(real.clone());
        }
        for name in ["config", "config.worktree"] {
            self.visit_config(&real.join(name), worktree_top, 0);
        }
        self.protect_link_targets(&real.join("hooks"), None);
        if depth == 0 {
            if let Ok(common) = std::fs::read_to_string(real.join("commondir")) {
                let common = common.trim();
                if !common.is_empty() {
                    let p = Path::new(common);
                    let next = if p.is_absolute() { p.to_path_buf() } else { real.join(p) };
                    self.visit_git_dir(&next, worktree_top, 1, None);
                }
            }
            if self.in_root(&real) {
                self.walk_modules(&real.join("modules"), worktree_top, 0);
                self.walk_modules(&real.join("worktrees"), worktree_top, 0);
            }
        }
    }
}

/// Object hash width of a repository (`extensions.objectFormat = sha256` → 32 bytes).
fn git_hash_bytes(git_dir: &Path) -> usize {
    let mut cfgs = vec![git_dir.join("config")];
    if let Ok(common) = std::fs::read_to_string(git_dir.join("commondir")) {
        cfgs.push(git_dir.join(common.trim()).join("config"));
    }
    for c in cfgs {
        let text = std::fs::read_to_string(c).unwrap_or_default();
        if let Some(e) = parse_git_config(&text)
            .into_iter()
            .find(|e| e.section == "extensions" && e.key == "objectformat")
        {
            return if e.value.eq_ignore_ascii_case("sha256") { 32 } else { 20 };
        }
    }
    20
}

fn parse_git_index_gitlinks(buf: &[u8], hb: usize) -> Option<(Vec<String>, Option<String>)> {
    if buf.len() < 12 + hb || &buf[0..4] != b"DIRC" {
        return None;
    }
    let be32 = |o: usize| -> Option<u32> { buf.get(o..o + 4).map(|b| u32::from_be_bytes([b[0], b[1], b[2], b[3]])) };
    let version = be32(4)?;
    if !(2..=4).contains(&version) {
        return None;
    }
    let count = be32(8)? as usize;
    let end = buf.len() - hb;
    let mut links = Vec::new();
    let mut off = 12usize;
    let mut prev: Vec<u8> = Vec::new();
    for _ in 0..count {
        let fixed = 40 + hb + 2;
        if off + fixed > end {
            return None;
        }
        let mode = be32(off + 24)?;
        let flags = u16::from_be_bytes([buf[off + 40 + hb], buf[off + 41 + hb]]);
        let extended = version >= 3 && flags & 0x4000 != 0;
        let head = fixed + if extended { 2 } else { 0 };
        let mut name_start = off + head;
        let name: Vec<u8>;
        if version == 4 {
            let mut c = *buf.get(name_start)?;
            name_start += 1;
            let mut strip = (c & 127) as usize;
            while c & 128 != 0 {
                c = *buf.get(name_start)?;
                name_start += 1;
                strip = ((strip + 1) << 7) + (c & 127) as usize;
            }
            let nul = name_start + buf.get(name_start..end)?.iter().position(|b| *b == 0)?;
            if strip > prev.len() {
                return None;
            }
            let mut n = prev[..prev.len() - strip].to_vec();
            n.extend_from_slice(&buf[name_start..nul]);
            name = n;
            off = nul + 1;
        } else {
            let nul = name_start + buf.get(name_start..end)?.iter().position(|b| *b == 0)?;
            name = buf[name_start..nul].to_vec();
            off += (head + name.len() + 8) & !7;
        }
        if mode & 0o170000 == 0o160000 {
            links.push(String::from_utf8_lossy(&name).into_owned());
        }
        prev = name;
    }
    let mut shared = None;
    while off + 8 <= end {
        let size = be32(off + 4)? as usize;
        if &buf[off..off + 4] == b"link" && size >= hb {
            let h = buf.get(off + 8..off + 8 + hb)?;
            if h.iter().any(|b| *b != 0) {
                shared = Some(h.iter().map(|b| format!("{b:02x}")).collect::<String>());
            }
        }
        off += 8 + size;
    }
    Some((links, shared))
}

/// Paths of the gitlink (submodule, mode 160000) entries of a git index (versions 2-4, split
/// index included). `None` when the file is missing or cannot be parsed.
pub fn read_git_index_gitlinks(index: &Path, hash_bytes: usize) -> Option<Vec<String>> {
    let meta = std::fs::metadata(index).ok()?;
    if !meta.is_file() || meta.len() > 256 * 1024 * 1024 {
        return None;
    }
    let buf = std::fs::read(index).ok()?;
    let (mut links, shared) = parse_git_index_gitlinks(&buf, hash_bytes)?;
    if let Some(h) = shared {
        let base = read_git_index_gitlinks(&index.with_file_name(format!("sharedindex.{h}")), hash_bytes)?;
        for l in base {
            if !links.contains(&l) {
                links.push(l);
            }
        }
    }
    Some(links)
}

/// `.git` entries (top level and nested, up to the secret-scan depth, skipping dependency dirs).
/// Host path of the `.git` entry of a gitlink named `link` in an index whose worktree is
/// `worktree`. Index paths always use `/`; each component is joined separately so the result uses
/// the platform separator and compares equal to scanned paths. The index is writable inside the
/// sandbox, so a name that could leave the worktree (`..`, `.`, empty, a `\`, a drive `:` or NUL)
/// is refused rather than joined.
fn gitlink_git_entry(worktree: &Path, link: &str) -> Option<PathBuf> {
    let mut out = worktree.to_path_buf();
    for part in link.split('/') {
        if part.is_empty() || part == "." || part == ".." || part.contains(['\\', ':', '\0']) {
            return None;
        }
        out.push(part);
    }
    Some(out.join(".git"))
}

fn scan_git_entries(canonical_root: &Path, workspace_root: &str) -> Result<Vec<PathBuf>, String> {
    let mut git_entries: Vec<PathBuf> = Vec::new();
    let mut queue: Vec<(PathBuf, usize)> = vec![(PathBuf::new(), 0)];
    let mut visited = 0usize;
    while let Some((rel_dir, depth)) = queue.pop() {
        visited += 1;
        if visited > SECRET_MASK_MAX_DIRS {
            return Err(format!(
                "{SANDBOX_GIT_PROTECTION_REFUSED}: git metadata scan exceeded {SECRET_MASK_MAX_DIRS} directories under {workspace_root}"
            ));
        }
        let Ok(entries) = std::fs::read_dir(canonical_root.join(&rel_dir)) else {
            continue;
        };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            if name == ".git" {
                git_entries.push(rel_dir.join(&name));
                continue;
            }
            if file_type.is_dir()
                && depth < SECRET_MASK_MAX_DEPTH
                && !SECRET_MASK_SKIP_DIRS.contains(&name.as_str())
            {
                queue.push((rel_dir.join(&name), depth + 1));
            }
        }
    }
    Ok(git_entries)
}

/// Plans the protection described on [`GitProtectionPlan`]. Fails closed with
/// `SANDBOX_GIT_PROTECTION_REFUSED`.
pub fn collect_workspace_git_protection(workspace_root: &str) -> Result<GitProtectionPlan, String> {
    let root = PathBuf::from(workspace_root);
    let canonical_root = std::fs::canonicalize(&root)
        .map_err(|e| format!("sandbox workspace root {workspace_root} is not readable: {e}"))?;
    if canonical_root.components().any(|c| c.as_os_str() == ".git") {
        return Err(format!(
            "{SANDBOX_GIT_PROTECTION_REFUSED}: the workspace root lies inside a .git directory"
        ));
    }
    let git_entries = scan_git_entries(&canonical_root, workspace_root)?;

    let home = std::env::var_os("HOME").map(PathBuf::from);
    let mut planner = GitPlanner {
        canonical_root: canonical_root.clone(),
        root: root.clone(),
        home: home.clone(),
        read_only: Vec::new(),
        masked_configs: Vec::new(),
        external: Vec::new(),
        pinned: Vec::new(),
        repos: Vec::new(),
        seen_configs: Vec::new(),
        seen_git_dirs: Vec::new(),
        refusal: None,
    };
    let mut global_entries = Vec::new();
    if let Some(home) = &home {
        let xdg = std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".config"));
        for g in [home.join(".gitconfig"), xdg.join("git").join("config"), PathBuf::from("/etc/gitconfig")] {
            if let Ok(text) = std::fs::read_to_string(g) {
                global_entries.extend(parse_git_config(&text));
            }
        }
    }

    // Host paths (under the canonical root) of the `.git` entries to protect; gitlinks of every
    // protected index are appended as they are found.
    let mut queue: Vec<PathBuf> = Vec::new();
    for rel in std::iter::once(PathBuf::from(".git")).chain(git_entries) {
        let host = canonical_root.join(rel);
        if !queue.contains(&host) {
            queue.push(host);
        }
    }
    let mut protected_entries: Vec<PathBuf> = Vec::new();
    let mut i = 0usize;
    loop {
        if i == queue.len() {
            let mut added = false;
            for (git_dir, worktree, _) in planner.repos.clone() {
                let Some(worktree) = worktree else { continue };
                let host_git = canonical_root.join(git_dir.strip_prefix(&root).unwrap_or(&git_dir));
                let host_wt = canonical_root.join(worktree.strip_prefix(&root).unwrap_or(&worktree));
                let links = read_git_index_gitlinks(&host_git.join("index"), git_hash_bytes(&host_git)).unwrap_or_default();
                for l in links.into_iter().take(MAX_GITLINKS_PER_INDEX) {
                    let Some(entry) = gitlink_git_entry(&host_wt, &l) else { continue };
                    if entry.starts_with(&canonical_root) && !queue.contains(&entry) {
                        queue.push(entry);
                        added = true;
                    }
                }
            }
            if !added {
                break;
            }
        }
        let host = queue[i].clone();
        i += 1;
        let worktree_top = host.parent().unwrap_or(&canonical_root).to_path_buf();
        let Ok(meta) = std::fs::symlink_metadata(&host) else {
            continue;
        };
        let shown = root.join(host.strip_prefix(&canonical_root).unwrap_or(&host));
        if meta.file_type().is_symlink() {
            return Err(format!(
                "{SANDBOX_GIT_PROTECTION_REFUSED}: '{}' is a symlink that could be swapped for a planted repository",
                shown.display()
            ));
        }
        if meta.is_dir() {
            protected_entries.push(shown);
            planner.visit_git_dir(&host, &worktree_top, 0, Some(worktree_top.clone()));
        } else if meta.is_file() {
            protected_entries.push(shown);
            planner.add_read_only(&host);
            let text = std::fs::read_to_string(&host).unwrap_or_default();
            if let Some(line) = text.lines().find_map(|l| l.trim().strip_prefix("gitdir:")) {
                let p = Path::new(line.trim());
                let target = if p.is_absolute() { p.to_path_buf() } else { worktree_top.join(p) };
                planner.visit_git_dir(&target, &worktree_top, 0, Some(worktree_top.clone()));
            }
        }
        for d in [".husky", ".githooks"] {
            planner.add_read_only(&worktree_top.join(d));
        }
        planner.protect_config_targets(&global_entries, &worktree_top);
    }
    if let Some(why) = planner.refusal {
        return Err(format!("{SANDBOX_GIT_PROTECTION_REFUSED}: {why}"));
    }
    if planner.read_only.len() + planner.pinned.len() > 512 {
        return Err(format!(
            "{SANDBOX_GIT_PROTECTION_REFUSED}: more than 512 git paths need protection; refusing rather than protecting only some"
        ));
    }
    let mut read_only = planner.read_only.clone();
    read_only.sort_by_key(|p| p.as_os_str().len());
    let dirs: Vec<PathBuf> = read_only.iter().filter(|p| p.is_dir()).cloned().collect();
    read_only.retain(|p| !dirs.iter().any(|d| d != p && p.starts_with(d)));
    let mut pinned = planner.pinned.clone();
    pinned.sort_by_key(|p| p.as_os_str().len());
    pinned.retain(|p| !dirs.iter().any(|d| p.starts_with(d)));
    let s = |v: &[PathBuf]| v.iter().map(|p| p.to_string_lossy().into_owned()).collect::<Vec<_>>();
    Ok(GitProtectionPlan {
        read_only: s(&read_only),
        masked_configs: s(&planner.masked_configs),
        external_git_dirs: s(&planner.external),
        pinned_dirs: s(&pinned),
        git_entries: s(&protected_entries),
        repos: planner
            .repos
            .iter()
            .map(|(g, w, whole)| (g.to_string_lossy().into_owned(), w.as_ref().map(|w| w.to_string_lossy().into_owned()), *whole))
            .collect(),
    })
}

/// Post-run audit of a [`GitProtectionPlan`] (mirrors TS `auditWorkspaceGitAfterRun`): renames,
/// out of git's reach, every `.git` the plan did not protect (bounded scan + gitlinks of every
/// protected index) and any new `commondir` / `config.worktree` / `gitdir` / `hooks` / `info` in a
/// protected git dir. Returns the quarantined paths; errors name what could not be moved.
pub fn audit_workspace_git_after_run(
    workspace_root: &str,
    plan: &GitProtectionPlan,
) -> Result<Vec<String>, String> {
    let root = PathBuf::from(workspace_root);
    let canonical_root = std::fs::canonicalize(&root).map_err(|e| e.to_string())?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let mut quarantined = Vec::new();
    let mut problems = Vec::new();
    let mut quarantine = |p: &Path| {
        let mut moved = p.as_os_str().to_os_string();
        moved.push(format!("{SANDBOX_GIT_QUARANTINE_SUFFIX}-{stamp}"));
        match std::fs::rename(p, &moved) {
            Ok(()) => quarantined.push(p.to_string_lossy().into_owned()),
            Err(e) => problems.push(format!("could not quarantine {}: {e}", p.display())),
        }
    };
    let exists = |p: &Path| std::fs::symlink_metadata(p).is_ok();
    let mut candidates: Vec<PathBuf> = scan_git_entries(&canonical_root, workspace_root)?
        .into_iter()
        .map(|rel| root.join(rel))
        .collect();
    for (git_dir, worktree, _) in &plan.repos {
        let Some(worktree) = worktree else { continue };
        let gd = Path::new(git_dir);
        if let Some(links) = read_git_index_gitlinks(&gd.join("index"), git_hash_bytes(gd)) {
            for l in links.into_iter().take(MAX_GITLINKS_PER_INDEX) {
                if let Some(entry) = gitlink_git_entry(Path::new(worktree), &l) {
                    candidates.push(entry);
                }
            }
        }
    }
    for c in candidates {
        // Compare as paths, not strings: Windows accepts either separator.
        if !plan.git_entries.iter().any(|e| Path::new(e) == c) && exists(&c) {
            quarantine(&c);
        }
    }
    let protected = |p: &Path| {
        plan.read_only
            .iter()
            .any(|r| p == Path::new(r) || (Path::new(r).is_dir() && p.starts_with(r)))
    };
    for (git_dir, _, whole) in &plan.repos {
        if *whole {
            continue;
        }
        for n in GIT_DIR_METADATA_FILES.iter().chain(GIT_DIR_METADATA_DIRS) {
            let p = Path::new(git_dir).join(n);
            if !protected(&p) && exists(&p) {
                quarantine(&p);
            }
        }
    }
    if problems.is_empty() {
        Ok(quarantined)
    } else {
        Err(problems.join("; "))
    }
}

/// Seatbelt `(deny file-write* (regex #"…"))` patterns (same strings as TS
/// `seatbeltGitMetadataDenyWriteRegexes`): no new / renamed `.git` anywhere, no writes to any git
/// dir's config, commondir, gitdir, hooks/ or info/, nor under `.husky` / `.githooks`.
pub fn seatbelt_git_metadata_deny_write_regexes(workspace_root: &str) -> Vec<String> {
    let r = escape_seatbelt_regex_literal(workspace_root.replace('\\', "/").trim_end_matches('/'));
    let git_dir = format!("^{r}(/.*)?/\\.git(/(modules|worktrees)/.+)?");
    vec![
        format!("^{r}(/.*)?/\\.git$"),
        format!("{git_dir}/(config|config\\.worktree|commondir|gitdir)$"),
        format!("{git_dir}/(hooks|info)(/.*)?$"),
        format!("^{r}(/.*)?/\\.(husky|githooks)(/.*)?$"),
    ]
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SandboxNetworkMode {
    /// `--unshare-net`, no proxy socket: no network at all (the loopback credential proxy is
    /// unreachable too).
    Isolated,
    /// `--unshare-net` plus the host credential-proxy unix socket bound in: the proxy is the only
    /// way out.
    ProxySocketOnly,
    /// Host network namespace: unrestricted egress that does not have to go through the proxy.
    Unrestricted,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinuxBwrapPlan {
    pub args: Vec<String>,
    pub network_mode: SandboxNetworkMode,
    /// The sandboxed child can actually reach the credential proxy.
    pub proxy_reachable: bool,
    /// The child can reach the network without going through the proxy.
    pub unrestricted_egress: bool,
    pub masked_paths: Vec<String>,
    /// Git metadata re-bound read-only over the writable workspace.
    pub read_only_paths: Vec<String>,
    /// Git dirs re-bound read-write onto themselves (cannot be renamed / replaced).
    pub pinned_dirs: Vec<String>,
    /// The git plan, for [`audit_workspace_git_after_run`] once the child has exited.
    pub git_plan: GitProtectionPlan,
}

#[derive(Debug, Clone)]
pub struct LinuxBwrapRequest<'a> {
    pub workspace_root: &'a str,
    pub command: &'a str,
    pub args: &'a [&'a str],
    pub allow_network: bool,
    /// Host path of the credential proxy's unix socket. Bound to `SANDBOX_PROXY_SOCKET_MOUNT`
    /// and exported as `AGENT_OS_PROXY_SOCKET`; pathname sockets stay reachable under
    /// `--unshare-net`.
    pub proxy_socket_path: Option<&'a str>,
    pub scrubbed_env: &'a ScrubbedSandboxEnv,
}

fn validate_sandbox_abs_path(label: &str, path: &str) -> Result<(), String> {
    let p = Path::new(path);
    if path.contains('\0') || !p.is_absolute() {
        return Err(format!("sandbox {label} must be an absolute path"));
    }
    if p.components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err(format!("sandbox {label} must not contain '..'"));
    }
    Ok(())
}

pub const SANDBOX_WINDOWS_SECRET_PATH_BLOCKED: &str = "SANDBOX_WINDOWS_SECRET_PATH_BLOCKED";

/// Names the Windows argv/cwd guard treats as secrets. Identical to the TS
/// `SANDBOX_DENIED_SENSITIVE_NAMES` (packages/protocol-core/src/sandbox-secret-files.ts).
pub const WINDOWS_GUARD_DENIED_NAMES: &[&str] = &[
    ".ssh",
    ".aws",
    ".gnupg",
    ".kube",
    ".docker",
    ".ccd-wallet",
    "local-wallet.vault.json",
    ".vault-device-key",
    ".npmrc",
    ".netrc",
    ".git-credentials",
    ".pypirc",
];

/// Argument piece delimiters (`--env-file=.env`, `if=.env`, `@.env`, `HEAD:.env`, `/f:.env`,
/// `C:.env`, `.env::$DATA`, `a,.env`, `a;.env`). Mirrors TS `WINDOWS_SECRET_ARG_DELIMITERS`.
pub const WINDOWS_SECRET_ARG_DELIMITERS: &[char] = &['=', '@', ':', ',', ';'];

const WINDOWS_WILDCARD_CHARS: &[char] = &['*', '?', '<', '>', '"'];
const WINDOWS_ENV_PROBE_NAMES: &[&str] = &[
    ".env",
    ".env.local",
    ".env.production",
    ".env.development",
    ".env.test",
    ".env.x",
];

fn windows_wildcard_probe_names() -> Vec<String> {
    WINDOWS_GUARD_DENIED_NAMES
        .iter()
        .map(|n| n.to_lowercase())
        .chain(WINDOWS_ENV_PROBE_NAMES.iter().map(|n| n.to_string()))
        .collect()
}

/// 8.3 short-name bases of a secret name (mirrors TS `shortNameBaseVariants`): leading dots
/// dropped, the base before the LAST dot with inner dots/whitespace removed, plus the
/// all-dots-removed form; and the first 3 extension characters.
fn short_name_base_variants(name: &str) -> (Vec<String>, String) {
    let n = name.trim_start_matches('.');
    let last_dot = n.rfind('.').filter(|&i| i > 0);
    let strip = |s: &str| -> String { s.chars().filter(|c| *c != '.' && !c.is_whitespace()).collect() };
    let base = strip(match last_dot {
        Some(i) => &n[..i],
        None => n,
    });
    let flat = strip(n);
    let mut bases: Vec<String> = Vec::new();
    for b in [base, flat] {
        if !b.is_empty() && !bases.contains(&b) {
            bases.push(b);
        }
    }
    let ext = match last_dot {
        Some(i) => n[i + 1..].chars().take(3).collect(),
        None => String::new(),
    };
    (bases, ext)
}

fn short_name_secret_bases() -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for probe in windows_wildcard_probe_names() {
        for b in short_name_base_variants(&probe).0 {
            if !out.contains(&b) {
                out.push(b);
            }
        }
    }
    out
}

/// Concrete short names (`env~1` … `env~9`, `env~1.loc`) a wildcard segment is matched against.
fn short_name_wildcard_candidates() -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for probe in windows_wildcard_probe_names() {
        let (bases, ext) = short_name_base_variants(&probe);
        for b in bases {
            let b6: String = b.chars().take(6).collect();
            for i in 1..=9 {
                out.push(format!("{b6}~{i}"));
                if !ext.is_empty() {
                    out.push(format!("{b6}~{i}.{ext}"));
                }
            }
        }
    }
    out
}

/// Exact (wildcard-free) 8.3 short name of a secret: a NON-EMPTY stem equal to the first
/// `min(7 - digits, len)` base characters, or the 2-char + 4-hex hash form. Mirrors TS
/// `isSecretShortName` (`@~1`, `HEAD~1`, `local~1`, `e~2` are not secrets).
fn is_secret_short_name(seg: &str) -> bool {
    let Some(t) = seg.find('~') else {
        return false;
    };
    let stem_raw = &seg[..t];
    if stem_raw.is_empty() {
        return false;
    }
    let rest = &seg[t + 1..];
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() || digits.len() > 6 {
        return false;
    }
    let after = &rest[digits.len()..];
    if !(after.is_empty() || (after.starts_with('.') && !after[1..].contains('.'))) {
        return false;
    }
    let stem: String = stem_raw
        .trim_start_matches('.')
        .chars()
        .filter(|c| *c != '.' && !c.is_whitespace())
        .collect();
    if stem.is_empty() {
        return false;
    }
    let max_base = 7usize.saturating_sub(digits.len()).max(1);
    for b in short_name_secret_bases() {
        let len = b.chars().count();
        let prefix: String = b.chars().take(max_base.min(len)).collect();
        if stem == prefix {
            return true;
        }
        let head: String = b.chars().take(2).collect();
        let head_len = head.chars().count();
        if stem.chars().count() == head_len + 4
            && stem.starts_with(&head)
            && stem
                .chars()
                .skip(head_len)
                .all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c))
        {
            return true;
        }
    }
    false
}

/// Wildcard match: `*`, `<`, `"` match any run; `?`, `>` match one char. Mirrors TS
/// `windowsWildcardMatches`.
pub fn windows_wildcard_matches(pattern: &str, name: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let n: Vec<char> = name.chars().collect();
    let is_star = |c: char| c == '*' || c == '<' || c == '"';
    let (mut pi, mut ni) = (0usize, 0usize);
    let mut star_p: Option<usize> = None;
    let mut star_n = 0usize;
    while ni < n.len() {
        if pi < p.len()
            && (p[pi] == '?' || p[pi] == '>' || (!WINDOWS_WILDCARD_CHARS.contains(&p[pi]) && p[pi] == n[ni]))
        {
            pi += 1;
            ni += 1;
        } else if pi < p.len() && is_star(p[pi]) {
            star_p = Some(pi);
            pi += 1;
            star_n = ni;
        } else if let Some(sp) = star_p {
            pi = sp + 1;
            star_n += 1;
            ni = star_n;
        } else {
            return false;
        }
    }
    while pi < p.len() && is_star(p[pi]) {
        pi += 1;
    }
    pi == p.len()
}

fn normalize_windows_segment(seg: &str) -> String {
    let mut s = seg.trim();
    if s.len() >= 2
        && ((s.starts_with('"') && s.ends_with('"')) || (s.starts_with('\'') && s.ends_with('\'')))
    {
        s = &s[1..s.len() - 1];
    }
    s.trim_end_matches(['.', ' ']).trim().to_lowercase()
}

fn is_windows_secret_segment(seg: &str) -> bool {
    if WINDOWS_GUARD_DENIED_NAMES.iter().any(|n| n.to_lowercase() == seg) {
        return true;
    }
    if is_dotenv_file_name(seg) {
        return true;
    }
    if is_secret_short_name(seg) {
        return true;
    }
    let probes = windows_wildcard_probe_names();
    if seg.chars().any(|c| WINDOWS_WILDCARD_CHARS.contains(&c)) {
        if probes.iter().any(|name| windows_wildcard_matches(seg, name)) {
            return true;
        }
        if short_name_wildcard_candidates()
            .iter()
            .any(|name| windows_wildcard_matches(seg, name))
        {
            return true;
        }
        if seg.starts_with(".env.") {
            return true;
        }
    }
    false
}

/// Windows secret-path argv/cwd guard, mirroring TS `findWindowsSecretPathSegment`. Returns the
/// first lowercase segment that names (or can resolve to) a secret file. Defence in depth only:
/// the real boundary is masking (bwrap / Seatbelt) and the Job Object + restricted token.
pub fn find_windows_secret_path_segment(candidate: &str) -> Option<String> {
    let mut s = candidate.trim();
    if s.is_empty() {
        return None;
    }
    let lower_prefix: String = s.chars().take(8).collect::<String>().to_lowercase();
    if lower_prefix.starts_with("\\\\?\\unc\\") || lower_prefix.starts_with("\\\\.\\unc\\") {
        s = &s[8..];
    } else if s.starts_with("\\\\?\\") || s.starts_with("\\\\.\\") {
        s = &s[4..];
    }
    for piece in s.split(|c: char| WINDOWS_SECRET_ARG_DELIMITERS.contains(&c)) {
        for seg in piece.split(['\\', '/']) {
            let n = normalize_windows_segment(seg);
            if n.is_empty() || n == "." || n == ".." {
                continue;
            }
            if is_windows_secret_segment(&n) {
                return Some(n);
            }
        }
    }
    None
}

/// Refuses an argv/cwd that references a protected secret path (Windows defence in depth).
pub fn assert_no_windows_secret_file_access(argv: &[&str], cwd: Option<&str>) -> Result<(), String> {
    if let Some(dir) = cwd {
        if let Some(hit) = find_windows_secret_path_segment(dir) {
            return Err(format!(
                "{SANDBOX_WINDOWS_SECRET_PATH_BLOCKED}: working directory references protected secret path '{hit}'."
            ));
        }
    }
    for arg in argv {
        if let Some(hit) = find_windows_secret_path_segment(arg) {
            return Err(format!(
                "{SANDBOX_WINDOWS_SECRET_PATH_BLOCKED}: command argument references protected secret path '{hit}'."
            ));
        }
    }
    Ok(())
}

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

fn escape_seatbelt_regex_literal(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for c in raw.chars() {
        if ".^$|()[]{}*+?\\".contains(c) {
            out.push('\\');
        }
        if c == '"' {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

/// macOS Seatbelt profile. Seatbelt applies the last matching rule, so every deny comes after
/// the workspace/temp allow: vault paths and repo `.env` / `.env.*` files stay unreadable even
/// inside the workspace. With `allow_network == false` all network is denied except, when
/// `proxy_loopback_port` is set, outbound connections to that loopback port (the credential
/// proxy).
pub fn build_macos_seatbelt_profile(
    workspace_root: &str,
    temp_dir: &str,
    allow_network: bool,
    proxy_loopback_port: Option<u16>,
) -> String {
    let mut lines = vec![
        "(version 1)".to_string(),
        "(deny default)".to_string(),
        "(import \"system.sb\")".to_string(),
        "(allow process-exec)".to_string(),
        "(allow process-fork)".to_string(),
        "(allow file-read* (subpath \"/usr\") (subpath \"/System\") (subpath \"/Library\") (subpath \"/bin\") (subpath \"/sbin\"))".to_string(),
        format!(
            "(allow file-read* file-write* (subpath \"{}\") (subpath \"{}\"))",
            workspace_root.replace('\\', "\\\\").replace('"', "\\\""),
            temp_dir.replace('\\', "\\\\").replace('"', "\\\"")
        ),
    ];

    if allow_network {
        lines.push("(allow network*)".to_string());
    } else {
        lines.push("(deny network*)".to_string());
        if let Some(port) = proxy_loopback_port {
            lines.push(format!(
                "(allow network-outbound (remote ip \"localhost:{port}\"))"
            ));
        }
    }

    // Git metadata the HOST executes: no new `.git` anywhere and no writes to any git dir's
    // config / commondir / hooks / info or to `.husky` / `.githooks` (Seatbelt refuses new paths
    // too); objects, refs, the index, HEAD and logs stay writable so commits work. Pinned git
    // dirs cannot be renamed, hooksPath / config-run programs are unwritable, and credential
    // configs are unreadable (Seatbelt cannot substitute a redacted copy). When the git plan
    // refuses, the whole workspace becomes unwritable (fail closed).
    let q = |p: &str| p.replace('\\', "\\\\").replace('"', "\\\"");
    for r in seatbelt_git_metadata_deny_write_regexes(workspace_root) {
        lines.push(format!("(deny file-write* (regex #\"{r}\"))"));
    }
    match collect_workspace_git_protection(workspace_root) {
        Ok(git) => {
            for d in &git.pinned_dirs {
                lines.push(format!("(deny file-write* (literal \"{}\"))", q(d)));
            }
            for p in &git.read_only {
                let kind = if Path::new(p).is_dir() { "subpath" } else { "literal" };
                lines.push(format!("(deny file-write* ({kind} \"{}\"))", q(p)));
            }
            for c in &git.masked_configs {
                lines.push(format!("(deny file-read* file-write* (literal \"{}\"))", q(c)));
            }
        }
        Err(why) if why.starts_with(SANDBOX_GIT_PROTECTION_REFUSED) => {
            lines.push(format!("; {}", why.replace('\n', " ")));
            lines.push(format!(
                "(deny file-write* (subpath \"{}\"))",
                q(workspace_root)
            ));
        }
        // An unreadable / missing root holds no repository to protect.
        Err(_) => {}
    }

    for sensitive in DENIED_SENSITIVE_PATHS {
        lines.push(format!(
            "(deny file-read* file-write* (regex #\"/{}(/|$)\"))",
            escape_seatbelt_regex_literal(sensitive)
        ));
    }
    lines.push("(deny file-read* file-write* (regex #\"/\\.env(\\.[^/]*)?$\"))".to_string());

    lines.join("\n")
}

/// The only Linux `bwrap` builder: always zero-credential. `--clearenv` drops the inherited
/// env, then exactly the verified scrubbed env is re-added with `--setenv`. Repo secret files
/// (`.env`, `.env.*`) and `DENIED_SENSITIVE_PATHS` inside the workspace are masked. Fails
/// closed when the env carries a credential or the workspace cannot be scanned.
pub fn build_linux_bwrap_args(request: &LinuxBwrapRequest<'_>) -> Result<LinuxBwrapPlan, String> {
    verify_zero_credential_env(&request.scrubbed_env.env)?;
    validate_sandbox_abs_path("workspace root", request.workspace_root)?;
    if Path::new(request.workspace_root).parent().is_none() {
        return Err("sandbox workspace root must not be the filesystem root".to_string());
    }
    if let Some(socket) = request.proxy_socket_path {
        validate_sandbox_abs_path("proxy socket path", socket)?;
    }
    let masks = collect_workspace_secret_masks(request.workspace_root)?;
    let git = collect_workspace_git_protection(request.workspace_root)?;
    let workspace = request.workspace_root;

    let mut out: Vec<String> = [
        "--clearenv",
        "--unshare-pid",
        "--die-with-parent",
        "--new-session",
        "--ro-bind",
        "/usr",
        "/usr",
        "--ro-bind",
        "/lib",
        "/lib",
        "--ro-bind-try",
        "/lib64",
        "/lib64",
        "--ro-bind",
        "/bin",
        "/bin",
        "--ro-bind",
        "/sbin",
        "/sbin",
        "--proc",
        "/proc",
        "--dev",
        "/dev",
        "--tmpfs",
        "/tmp",
        "--bind",
        workspace,
        workspace,
    ]
    .into_iter()
    .map(String::from)
    .collect();

    // Git metadata is executed by the HOST (hooks, core.fsmonitor, ...): git dirs pinned (rw,
    // so commits work but they cannot be renamed), their metadata read-only over the writable
    // workspace, credential-bearing configs masked. Secret masks still come last.
    for path in &git.pinned_dirs {
        out.extend(["--bind".to_string(), path.clone(), path.clone()]);
    }
    for path in &git.read_only {
        if git.masked_configs.contains(path) {
            continue;
        }
        out.extend(["--ro-bind".to_string(), path.clone(), path.clone()]);
    }
    for path in &git.masked_configs {
        out.extend(["--ro-bind".to_string(), "/dev/null".to_string(), path.clone()]);
    }
    for mask in &masks {
        match mask {
            SecretMask::File(path) => {
                out.extend([
                    "--ro-bind".to_string(),
                    "/dev/null".to_string(),
                    path.clone(),
                ]);
            }
            SecretMask::Dir(path) => {
                out.extend(["--tmpfs".to_string(), path.clone()]);
            }
        }
    }
    out.extend(["--chdir".to_string(), workspace.to_string()]);

    for (key, value) in &request.scrubbed_env.env {
        if key.eq_ignore_ascii_case(SANDBOX_PROXY_SOCKET_ENV) {
            continue;
        }
        out.extend(["--setenv".to_string(), key.clone(), value.clone()]);
    }

    if let Some(socket) = request.proxy_socket_path {
        out.extend([
            "--bind".to_string(),
            socket.to_string(),
            SANDBOX_PROXY_SOCKET_MOUNT.to_string(),
            "--setenv".to_string(),
            SANDBOX_PROXY_SOCKET_ENV.to_string(),
            SANDBOX_PROXY_SOCKET_MOUNT.to_string(),
        ]);
    }

    let has_proxy_url = request
        .scrubbed_env
        .env
        .iter()
        .any(|(k, v)| k.eq_ignore_ascii_case(SANDBOX_PROXY_URL_ENV) && !v.is_empty());
    let network_mode = if request.allow_network {
        out.extend([
            "--ro-bind-try".to_string(),
            "/etc/resolv.conf".to_string(),
            "/etc/resolv.conf".to_string(),
        ]);
        SandboxNetworkMode::Unrestricted
    } else {
        out.push("--unshare-net".to_string());
        if request.proxy_socket_path.is_some() {
            SandboxNetworkMode::ProxySocketOnly
        } else {
            SandboxNetworkMode::Isolated
        }
    };
    let proxy_reachable = request.proxy_socket_path.is_some()
        || (network_mode == SandboxNetworkMode::Unrestricted && has_proxy_url);

    out.push("--".to_string());
    out.push(request.command.to_string());
    out.extend(request.args.iter().map(|arg| (*arg).to_string()));

    Ok(LinuxBwrapPlan {
        args: out,
        network_mode,
        proxy_reachable,
        unrestricted_egress: network_mode == SandboxNetworkMode::Unrestricted,
        masked_paths: masks
            .iter()
            .map(|m| m.path().to_string())
            .chain(git.masked_configs.iter().cloned())
            .collect(),
        read_only_paths: git.read_only.clone(),
        pinned_dirs: git.pinned_dirs.clone(),
        git_plan: git,
    })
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
            vec!["Verify /usr/bin/sandbox-exec is present (bundled with macOS).".to_string()],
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
        _ => {
            std::path::Path::new("/usr/bin/bwrap").exists()
                || std::path::Path::new("/bin/bwrap").exists()
        }
    };

    resolve_sandbox_status(platform, configured_tier, native_available)
}

/// Real Win32 Job Object kernel confinement (`CreateJobObjectW` + `SetInformationJobObject`
/// with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, `JOB_OBJECT_LIMIT_ACTIVE_PROCESS`, and
/// `JOB_OBJECT_LIMIT_JOB_MEMORY`), zero external crate dependencies.
#[cfg(windows)]
pub mod win32_job {
    use super::WindowsJobLimits;
    use std::ffi::c_void;

    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: u32 = 9;
    const JOB_OBJECT_LIMIT_ACTIVE_PROCESS: u32 = 0x0000_0008;
    const JOB_OBJECT_LIMIT_JOB_MEMORY: u32 = 0x0000_0200;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;

    #[repr(C)]
    #[derive(Default)]
    struct JobObjectBasicLimitInformation {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: u32,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct IoCounters {
        read_operation_count: u64,
        write_operation_count: u64,
        other_operation_count: u64,
        read_transfer_count: u64,
        write_transfer_count: u64,
        other_transfer_count: u64,
    }

    #[repr(C)]
    #[derive(Default)]
    struct JobObjectExtendedLimitInformation {
        basic_limit_information: JobObjectBasicLimitInformation,
        io_info: IoCounters,
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory_used: usize,
        peak_job_memory_used: usize,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateJobObjectW(lp_job_attributes: *mut c_void, lp_name: *const u16) -> *mut c_void;
        fn SetInformationJobObject(
            h_job: *mut c_void,
            job_object_info_class: u32,
            lp_job_object_info: *const c_void,
            cb_job_object_info_length: u32,
        ) -> i32;
        fn CloseHandle(h_object: *mut c_void) -> i32;
    }

    pub struct LiveWindowsJob {
        handle: *mut c_void,
    }

    impl LiveWindowsJob {
        pub fn create(limits: &WindowsJobLimits) -> Result<Self, String> {
            unsafe {
                let handle = CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
                if handle.is_null() {
                    return Err("CreateJobObjectW returned NULL handle".to_string());
                }
                let mut info = JobObjectExtendedLimitInformation::default();
                let mut flags = JOB_OBJECT_LIMIT_ACTIVE_PROCESS | JOB_OBJECT_LIMIT_JOB_MEMORY;
                if limits.kill_on_job_close {
                    flags |= JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                }
                info.basic_limit_information.limit_flags = flags;
                info.basic_limit_information.active_process_limit = limits.active_process_limit;
                info.job_memory_limit = limits.memory_limit_bytes as usize;

                let ok = SetInformationJobObject(
                    handle,
                    JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                    (&info as *const JobObjectExtendedLimitInformation).cast::<c_void>(),
                    std::mem::size_of::<JobObjectExtendedLimitInformation>() as u32,
                );
                if ok == 0 {
                    let _ = CloseHandle(handle);
                    return Err("SetInformationJobObject failed".to_string());
                }
                Ok(Self { handle })
            }
        }
    }

    impl Drop for LiveWindowsJob {
        fn drop(&mut self) {
            if !self.handle.is_null() {
                unsafe {
                    let _ = CloseHandle(self.handle);
                }
                self.handle = std::ptr::null_mut();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SHARED_SECRET_ENV_VECTORS: &str =
        include_str!("../../../../packages/local-sandbox/fixtures/sandbox-secret-env-vectors.json");

    #[derive(Deserialize)]
    struct SecretEnvVectorFile {
        schema: String,
        vectors: Vec<SecretEnvVector>,
    }

    #[derive(Deserialize)]
    struct SecretEnvVector {
        name: String,
        value: String,
        sensitive: bool,
    }

    fn pair(key: &str, value: &str) -> (String, String) {
        (key.to_string(), value.to_string())
    }

    fn clean_env() -> ScrubbedSandboxEnv {
        scrub_sandbox_env(
            &[pair("PATH", "/usr/bin")],
            Some("http://127.0.0.1:8090"),
            Some("4f3edf983ac636a65a842ce7c78d9aa706d3b113bce9c46f30d7d21715b23b1d"),
        )
    }

    struct TempWorkspace(PathBuf);

    impl TempWorkspace {
        fn new(label: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "agent-os-sbx-{}-{}-{}",
                label,
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0)
            ));
            std::fs::create_dir_all(&dir).expect("create temp workspace");
            Self(dir)
        }

        fn path(&self) -> &str {
            self.0.to_str().expect("utf-8 temp path")
        }

        fn join(&self, rel: &str) -> PathBuf {
            rel.split('/')
                .fold(self.0.clone(), |acc, part| acc.join(part))
        }

        fn write(&self, rel: &str) -> String {
            let path = self.join(rel);
            std::fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
            std::fs::write(&path, "ANTHROPIC_API_KEY=sk-ant-api03-abcdefghijklmnop\n")
                .expect("write");
            path.to_string_lossy().into_owned()
        }

        fn mkdir(&self, rel: &str) -> String {
            let path = self.join(rel);
            std::fs::create_dir_all(&path).expect("mkdir");
            path.to_string_lossy().into_owned()
        }
    }

    impl Drop for TempWorkspace {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn request<'a>(
        workspace_root: &'a str,
        allow_network: bool,
        proxy_socket_path: Option<&'a str>,
        scrubbed_env: &'a ScrubbedSandboxEnv,
    ) -> LinuxBwrapRequest<'a> {
        LinuxBwrapRequest {
            workspace_root,
            command: "node",
            args: &["run.mjs"],
            allow_network,
            proxy_socket_path,
            scrubbed_env,
        }
    }

    fn flag_triples(args: &[String], flag: &str) -> Vec<(String, String)> {
        args.windows(3)
            .filter(|w| w[0] == flag)
            .map(|w| (w[1].clone(), w[2].clone()))
            .collect()
    }

    #[derive(Deserialize)]
    struct WindowsPathVectorFile {
        #[serde(rename = "windowsSecretPathVectors")]
        windows_secret_path_vectors: Vec<WindowsPathVector>,
    }

    #[derive(Deserialize)]
    struct WindowsPathVector {
        input: String,
        blocked: bool,
    }

    #[test]
    fn shared_windows_secret_path_vectors_match_ts_guard() {
        let file: WindowsPathVectorFile =
            serde_json::from_str(SHARED_SECRET_ENV_VECTORS).expect("vector file must parse");
        assert!(file.windows_secret_path_vectors.len() >= 60);
        let mut mismatches = Vec::new();
        for v in &file.windows_secret_path_vectors {
            let hit = find_windows_secret_path_segment(&v.input);
            if hit.is_some() != v.blocked {
                mismatches.push(format!("{:?} (expected blocked={}, got {:?})", v.input, v.blocked, hit));
            }
            let guard = assert_no_windows_secret_file_access(&["node", v.input.as_str()], None);
            assert_eq!(guard.is_err(), v.blocked, "guard: {:?}", v.input);
            if let Err(e) = guard {
                assert!(e.contains(SANDBOX_WINDOWS_SECRET_PATH_BLOCKED));
            }
        }
        assert!(mismatches.is_empty(), "windows guard mismatches: {mismatches:?}");
        assert!(assert_no_windows_secret_file_access(&["node"], Some("C:\\repo\\.ssh")).is_err());
        assert!(windows_wildcard_matches(".e*", ".env"));
        assert!(!windows_wildcard_matches("*.ts", ".env"));
    }

    #[test]
    fn shared_secret_env_vectors_classify_exactly() {
        let file: SecretEnvVectorFile =
            serde_json::from_str(SHARED_SECRET_ENV_VECTORS).expect("vector file must parse");
        assert_eq!(file.schema, "agent-os-sandbox-secret-env-vectors/1");
        assert!(file.vectors.len() >= 30);

        let mut mismatches = Vec::new();
        for v in &file.vectors {
            if is_sensitive_env_entry(&v.name, &v.value) != v.sensitive {
                mismatches.push(format!("{} (expected sensitive={})", v.name, v.sensitive));
            }
            let single = vec![pair(&v.name, &v.value)];
            let verdict = verify_zero_credential_env(&single);
            assert_eq!(verdict.is_err(), v.sensitive, "verify: {}", v.name);
            if let Err(err) = verdict {
                assert!(err.contains(SANDBOX_CREDENTIAL_LEAK_BLOCKED));
                assert!(err.contains(&v.name));
                if v.value.len() >= 8 {
                    assert!(!err.contains(&v.value), "error must not echo {}", v.name);
                }
            }

            let scrubbed = scrub_sandbox_env(&single, None, None);
            assert!(scrubbed.zero_secret_verified, "scrub verified: {}", v.name);
            let kept = scrubbed.env.iter().any(|(k, _)| k == &v.name);
            let allowlisted = ALLOWED_SANDBOX_BASE_ENV_KEYS
                .iter()
                .any(|allowed| allowed.eq_ignore_ascii_case(&v.name));
            if v.sensitive {
                assert!(!kept, "scrub must strip {}", v.name);
                assert!(scrubbed.stripped_keys.contains(&v.name));
            } else if allowlisted {
                assert_eq!(scrubbed.env, single, "scrub must keep {}", v.name);
            }
        }
        assert!(
            mismatches.is_empty(),
            "misclassified vectors: {mismatches:?}"
        );

        let all: Vec<(String, String)> = file
            .vectors
            .iter()
            .map(|v| pair(&v.name, &v.value))
            .collect();
        let scrubbed = scrub_sandbox_env(&all, None, None);
        assert!(scrubbed.zero_secret_verified);
        for v in file.vectors.iter().filter(|v| v.sensitive) {
            assert!(!scrubbed.env.iter().any(|(k, _)| k == &v.name));
        }
        for kept in ["PATH", "Path", "HOME", "LANG", "TERM", "TZ"] {
            assert!(scrubbed.env.iter().any(|(k, _)| k == kept), "{kept} kept");
        }
    }

    #[test]
    fn secret_env_names_match_case_insensitively() {
        for name in [
            "openai_key",
            "Github_Pat",
            "agent_os_wallet_pass",
            "agent_os_treasury_keystore",
            "mnemonic",
            "Seed",
            "secret_key",
            "my-app.password",
        ] {
            assert!(is_sensitive_env_entry(name, "x"), "{name}");
        }
        for name in [
            "path",
            "Path",
            "COMPASS_DIR",
            "PATHEXT",
            "BYPASS_CACHE_DIR",
            "PWD",
            "TASK_LABEL",
        ] {
            assert!(!is_sensitive_env_entry(name, "x"), "{name}");
        }
    }

    #[test]
    fn secret_env_values_are_token_anchored() {
        for value in [
            "/home/u/task-runner/bin:/usr/bin",
            "/home/desk-user",
            "risk-assessment disk-cleanup-abcdefghijklmnop",
            "mask-abcdefghijklmnopqrstuvwxyz",
            "4f3edf983ac636a65a842ce7c78d9aa706d3b113",
            "postgres://db.internal:5432/app",
            "https://user@example.com/repo.git",
            "-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----",
            "-----BEGIN PUBLIC KEY-----\nabc\n-----END PUBLIC KEY-----",
            "bearer short",
            "/xai-compatible-gateway-v1",
            "maxai-abcdefghijklmnopqrstuvwxyz",
            "xai-abcdefghijklmnopqrs",
        ] {
            assert!(!is_sensitive_env_value(value), "{value}");
        }
        for value in [
            "sk-abcdefghijklmnop",
            "key=sk-abcdefghijklmnop",
            "prefix sk-ant-api03-abcdefghijklmnop",
            "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
            "https://x:ghp_abcdefghijklmnopqrstuvwxyz@github.com/o/r.git",
            "glpat-abcdefghijklmnopqrst",
            "hf_abcdefghijklmnopqrstuvwxyz0123",
            "xoxb-123456789012-abcdefghijkl",
            "npm_abcdefghijklmnopqrstuvwxyz0123456789",
            "xai-abcdefghijklmnopqrstuvwxyz",
            "xai-abcdefghijklmnopqrst",
            "FOO_xai-abcdefghijklmnopqrstuvwxyz",
            "aosop_0123456789abcdef0123456789abcdef0123456789abcdef",
            "AKIAABCDEFGHIJKLMNOP",
            "authorization: Bearer abcdefghijklmnopqrstuvwxyz0123",
            "mysql://root:hunter2@127.0.0.1/db",
            "4f3edf983ac636a65a842ce7c78d9aa706d3b113bce9c46f30d7d21715b23b1d",
            "0x4f3edf983ac636a65a842ce7c78d9aa706d3b113bce9c46f30d7d21715b23b1d",
            "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----",
            "-----BEGIN RSA PRIVATE KEY-----\nabc",
            "-----BEGIN ENCRYPTED PRIVATE KEY-----\nabc",
            "-----BEGIN PGP PRIVATE KEY BLOCK-----\nabc",
        ] {
            assert!(is_sensitive_env_value(value), "{value}");
        }
    }

    #[test]
    fn scrub_sandbox_env_strips_secrets_and_allows_scoped_proxy_token() {
        let raw = vec![
            pair("PATH", "/home/u/task-runner/bin:/usr/bin"),
            pair("HOME", "/home/desk-user"),
            pair("OPENAI_API_KEY", "sk-test1234567890"),
            pair("GITHUB_TOKEN", "ghp_1234567890abcdef"),
            pair("AWS_SECRET_ACCESS_KEY", "awssecret"),
            pair("CONCORDIUM_WALLET_SEED", "word1 word2"),
            pair("CUSTOM_NOTE", "sk-ant-hiddenkey12345"),
            pair("SAFE_DISGUISED", "AKIAIOSFODNN7EXAMPLE"),
            pair("agent_os_session_token", "attacker-planted"),
            pair("LANG", "en_US.UTF-8"),
        ];

        let token = "4f3edf983ac636a65a842ce7c78d9aa706d3b113bce9c46f30d7d21715b23b1d";
        let scrubbed = scrub_sandbox_env(&raw, Some("http://127.0.0.1:8090"), Some(token));
        assert!(scrubbed.zero_secret_verified);
        for stripped in [
            "OPENAI_API_KEY",
            "GITHUB_TOKEN",
            "AWS_SECRET_ACCESS_KEY",
            "CONCORDIUM_WALLET_SEED",
            "CUSTOM_NOTE",
            "SAFE_DISGUISED",
        ] {
            assert!(
                scrubbed.stripped_keys.contains(&stripped.to_string()),
                "{stripped}"
            );
        }
        assert!(scrubbed
            .env
            .contains(&pair("PATH", "/home/u/task-runner/bin:/usr/bin")));
        assert!(scrubbed.env.contains(&pair("HOME", "/home/desk-user")));
        assert!(scrubbed
            .env
            .contains(&pair("AGENT_OS_PROXY_URL", "http://127.0.0.1:8090")));
        assert!(scrubbed
            .env
            .contains(&pair("AGENT_OS_SESSION_TOKEN", token)));
        assert!(!scrubbed.env.iter().any(|(_, v)| v == "attacker-planted"));
        assert!(verify_zero_credential_env(&scrubbed.env).is_ok());

        // A provider credential smuggled into a sandbox-owned name is still a leak.
        let smuggled = vec![pair(
            "AGENT_OS_SESSION_TOKEN",
            "sk-ant-api03-abcdefghijklmnop",
        )];
        assert!(verify_zero_credential_env(&smuggled).is_err());
    }

    #[test]
    fn verify_zero_credential_env_blocks_leaked_key_and_value() {
        let dirty = vec![
            pair("PATH", "/usr/bin"),
            pair("CUSTOM_VAR", "ghp_secretvalue123456"),
        ];
        let err = verify_zero_credential_env(&dirty).expect_err("must reject leaked value");
        assert!(err.contains(SANDBOX_CREDENTIAL_LEAK_BLOCKED));
        assert!(err.contains("CUSTOM_VAR"));
        assert!(!err.contains("ghp_secretvalue123456"));
    }

    #[test]
    fn macos_seatbelt_denies_vaults_and_dotenv_after_workspace_allow() {
        let offline = build_macos_seatbelt_profile("/tmp/ws", "/tmp/scratch", false, None);
        assert!(offline.contains("(deny default)"));
        assert!(offline.contains("/\\.ssh(/|$)"));
        assert!(offline.contains("/\\.aws(/|$)"));
        assert!(offline.contains("/Library/Keychains(/|$)"));
        assert!(offline.contains("/local-wallet\\.vault\\.json(/|$)"));
        assert!(offline.contains("/\\.env(\\.[^/]*)?$"));
        assert!(offline.contains("(subpath \"/tmp/ws\")"));
        assert!(offline.contains("(deny network*)"));
        assert!(!offline.contains("network-outbound"));

        // Seatbelt applies the last matching rule: every deny must follow the workspace allow.
        let allow_idx = offline
            .find("(subpath \"/tmp/ws\")")
            .expect("workspace allow");
        let lines: Vec<&str> = offline.lines().collect();
        for line in lines.iter().filter(|l| l.starts_with("(deny file-read*")) {
            assert!(offline.find(line).expect("line") > allow_idx, "{line}");
        }

        let proxied = build_macos_seatbelt_profile("/tmp/ws", "/tmp/scratch", false, Some(8090));
        assert!(proxied.contains("(deny network*)"));
        let deny_idx = proxied.find("(deny network*)").expect("deny");
        let allow_idx = proxied
            .find("(allow network-outbound (remote ip \"localhost:8090\"))")
            .expect("loopback proxy allow");
        assert!(allow_idx > deny_idx);

        let online = build_macos_seatbelt_profile("/tmp/ws", "/tmp/scratch", true, None);
        assert!(online.contains("(allow network*)"));
        assert!(!online.contains("(deny network*)"));
    }

    #[test]
    fn linux_bwrap_is_zero_credential_and_masks_repo_secrets() {
        let ws = TempWorkspace::new("mask");
        let dotenv = ws.write(".env");
        let dotenv_local = ws.write(".env.local");
        let nested = ws.write("packages/app/.env.production");
        let npmrc = ws.write(".npmrc");
        let ssh = ws.mkdir(".ssh");
        let venv = ws.mkdir(".env-not-a-file/.env");
        ws.write("node_modules/pkg/.env");
        ws.write("README.md");
        let template = ws.write(".env.example");

        let env = clean_env();
        let plan = build_linux_bwrap_args(&request(ws.path(), false, None, &env))
            .expect("clean env must build args");
        let args = &plan.args;
        assert_eq!(args[0], "--clearenv");
        assert!(args.contains(&"--unshare-pid".to_string()));
        assert!(args.contains(&"--die-with-parent".to_string()));

        let binds = flag_triples(args, "--bind");
        assert_eq!(binds[0], (ws.path().to_string(), ws.path().to_string()));
        let null_binds: Vec<String> = flag_triples(args, "--ro-bind")
            .into_iter()
            .filter(|(src, _)| src == "/dev/null")
            .map(|(_, dest)| dest)
            .collect();
        for masked in [&dotenv, &dotenv_local, &nested, &npmrc] {
            assert!(null_binds.contains(masked), "{masked} must be masked");
            assert!(plan.masked_paths.contains(masked));
        }
        assert!(args.windows(2).any(|w| w[0] == "--tmpfs" && w[1] == ssh));
        assert!(
            !plan.masked_paths.contains(&venv),
            "a .env directory is not a dotenv file"
        );
        assert!(!plan.masked_paths.iter().any(|p| p.contains("node_modules")));
        assert!(!plan.masked_paths.iter().any(|p| p.ends_with("README.md")));
        assert!(
            !plan.masked_paths.contains(&template),
            "committed templates stay readable"
        );
        // Masks are applied after the workspace bind they cover.
        let ws_bind = args.iter().position(|a| a == "--bind").expect("bind");
        let first_mask = args.iter().position(|a| a == "/dev/null").expect("mask");
        assert!(first_mask > ws_bind);

        let setenv = flag_triples(args, "--setenv");
        assert!(setenv.contains(&("PATH".to_string(), "/usr/bin".to_string())));
        assert!(setenv.iter().any(|(k, _)| k == "AGENT_OS_SESSION_TOKEN"));
        assert!(!setenv.iter().any(|(k, _)| k == "AGENT_OS_PROXY_SOCKET"));

        assert!(args.contains(&"--unshare-net".to_string()));
        assert_eq!(plan.network_mode, SandboxNetworkMode::Isolated);
        assert!(
            !plan.proxy_reachable,
            "loopback proxy is unreachable under --unshare-net"
        );
        assert!(!plan.unrestricted_egress);
        assert_eq!(&args[args.len() - 3..], ["--", "node", "run.mjs"]);
    }

    #[derive(Deserialize)]
    struct GitConfigVectorFile {
        #[serde(rename = "gitConfigCredentialVectors")]
        git_config_credential_vectors: Vec<GitConfigVector>,
    }

    #[derive(Deserialize)]
    struct GitConfigVector {
        input: String,
        #[serde(rename = "hasCredentials")]
        has_credentials: bool,
    }

    #[test]
    fn shared_git_config_credential_vectors_match_ts_redactor() {
        let file: GitConfigVectorFile =
            serde_json::from_str(SHARED_SECRET_ENV_VECTORS).expect("vector file must parse");
        assert!(file.git_config_credential_vectors.len() >= 10);
        for v in &file.git_config_credential_vectors {
            assert_eq!(
                git_config_has_credentials(&v.input),
                v.has_credentials,
                "{:?}",
                v.input
            );
        }
    }

    /// A minimal git index (v2 or v4) with the given (mode, path) entries.
    fn write_git_index(path: &Path, version: u32, entries: &[(u32, &str)]) {
        let mut buf = b"DIRC".to_vec();
        buf.extend(version.to_be_bytes());
        buf.extend((entries.len() as u32).to_be_bytes());
        let mut prev = String::new();
        for (mode, name) in entries {
            let start = buf.len();
            buf.extend([0u8; 24]);
            buf.extend(mode.to_be_bytes());
            buf.extend([0u8; 12]);
            buf.extend([0x11u8; 20]);
            buf.extend((name.len().min(0xfff) as u16).to_be_bytes());
            if version == 4 {
                let common = prev.bytes().zip(name.bytes()).take_while(|(a, b)| a == b).count();
                let strip = prev.len() - common;
                assert!(strip < 128, "test helper: single-byte varint");
                buf.push(strip as u8);
                buf.extend(&name.as_bytes()[common..]);
                buf.push(0);
            } else {
                buf.extend(name.as_bytes());
                let len = buf.len() - start;
                let padded = (len + 8) & !7;
                buf.resize(start + padded, 0);
            }
            prev = (*name).to_string();
        }
        buf.extend([0u8; 20]);
        std::fs::write(path, buf).expect("index");
    }

    #[test]
    fn git_index_gitlinks_parse_v2_and_v4() {
        let ws = TempWorkspace::new("gitindex");
        let entries = [(0o100644, "a/file"), (0o160000, "a/lib"), (0o160000, "deep/x/y/sub"), (0o100755, "z")];
        for version in [2, 3, 4] {
            let index = ws.join(&format!("index{version}"));
            write_git_index(&index, version, &entries);
            assert_eq!(
                read_git_index_gitlinks(&index, 20),
                Some(vec!["a/lib".to_string(), "deep/x/y/sub".to_string()]),
                "version {version}"
            );
        }
        std::fs::write(ws.join("bad"), b"DIRC\0\0\0\x09").expect("bad");
        assert_eq!(read_git_index_gitlinks(&ws.join("bad"), 20), None);
        assert_eq!(read_git_index_gitlinks(&ws.join("missing"), 20), None);
    }

    /// A workspace with credentials in `.git/config`, `core.hooksPath=.husky`, a config-run
    /// program, a submodule gitfile and a deep submodule only reachable through the index gitlink.
    fn agent_git_workspace(label: &str) -> TempWorkspace {
        let ws = TempWorkspace::new(label);
        for d in [".git/hooks", ".git/objects", ".git/refs/heads", ".git/modules/sub/refs", ".git/modules/lib/refs", ".husky", "tools", "sub", "deep/a/b/c/d/lib"] {
            ws.mkdir(d);
        }
        std::fs::write(ws.join(".git/HEAD"), "ref: refs/heads/main\n").expect("HEAD");
        std::fs::write(
            ws.join(".git/config"),
            "[core]\n\thooksPath = .husky\n\tfsmonitor = tools/fsmon.sh\n[remote \"origin\"]\n\turl = https://u:ghp_abcdefghijklmnop0123@github.com/a/b.git\n",
        )
        .expect("config");
        std::fs::write(ws.join("tools/fsmon.sh"), "#!/bin/sh\n").expect("fsmon");
        for m in ["sub", "lib"] {
            std::fs::write(ws.join(&format!(".git/modules/{m}/HEAD")), "ref: refs/heads/main\n").expect("HEAD");
            std::fs::write(ws.join(&format!(".git/modules/{m}/config")), "[core]\n\tbare = false\n").expect("cfg");
        }
        std::fs::write(ws.join("sub/.git"), "gitdir: ../.git/modules/sub\n").expect("gitfile");
        std::fs::write(ws.join("deep/a/b/c/d/lib/.git"), "gitdir: ../../../../../.git/modules/lib\n").expect("gitfile");
        write_git_index(&ws.join(".git/index"), 2, &[(0o160000, "deep/a/b/c/d/lib"), (0o100644, "README.md")]);
        ws
    }

    #[test]
    fn linux_bwrap_pins_git_dirs_keeps_commits_writable_and_metadata_read_only() {
        let ws = agent_git_workspace("git");
        let env = clean_env();
        let plan = build_linux_bwrap_args(&request(ws.path(), false, None, &env)).expect("plan");
        let canonical = std::fs::canonicalize(ws.path()).expect("canonical");
        let at = |rel: &str| {
            let real = rel.split('/').fold(canonical.clone(), |acc, p| acc.join(p));
            Path::new(ws.path())
                .join(real.strip_prefix(&canonical).expect("inside"))
                .to_string_lossy()
                .into_owned()
        };
        let ro = flag_triples(&plan.args, "--ro-bind");
        let rw = flag_triples(&plan.args, "--bind");
        for rel in [".git/hooks", ".git/info", ".husky", "tools/fsmon.sh", "sub/.git", "deep/a/b/c/d/lib/.git", ".git/modules/sub/config", ".git/modules/lib/hooks", ".git/modules/lib/config"] {
            let p = at(rel);
            assert!(ro.contains(&(p.clone(), p.clone())), "{rel} must be re-bound read-only: {:?}", plan.args);
            assert!(plan.read_only_paths.contains(&p));
        }
        assert!(Path::new(&at(".git/info")).is_dir(), "a missing info/ is created so it can be bound");
        for rel in [".git", ".git/modules", ".git/modules/sub", ".git/modules/lib"] {
            let p = at(rel);
            assert!(rw.contains(&(p.clone(), p.clone())), "{rel} pinned: {:?}", plan.args);
        }
        for rel in [".git", ".git/objects", ".git/refs", ".git/index", ".git/HEAD"] {
            assert!(!plan.read_only_paths.contains(&at(rel)), "{rel} stays writable (commits)");
        }
        let config = at(".git/config");
        assert!(ro.contains(&("/dev/null".to_string(), config.clone())), "credential config masked");
        assert!(!ro.contains(&(config.clone(), config.clone())), "masked, not re-bound");
        let ws_bind = plan.args.iter().position(|a| a == "--bind").expect("bind");
        let pin = plan.args.iter().position(|a| *a == at(".git")).expect("pin");
        let hooks = plan.args.iter().position(|a| *a == at(".git/hooks")).expect("hooks");
        assert!(ws_bind < pin && pin < hooks, "workspace, then pinned git dirs, then read-only metadata");

        // Post-run audit: a planted nested repo (gitlinked in the writable index) and a new
        // commondir are renamed out of git's reach; protected entries are left alone.
        ws.mkdir("planted/.git");
        std::fs::write(ws.join(".git/commondir"), "../evil\n").expect("commondir");
        write_git_index(&ws.join(".git/index"), 2, &[(0o160000, "deep/a/b/c/d/lib"), (0o160000, "planted")]);
        let mut moved = audit_workspace_git_after_run(ws.path(), &plan.git_plan).expect("audit");
        moved.sort();
        let mut want = vec![at(".git/commondir"), at("planted/.git")];
        want.sort();
        assert_eq!(moved, want);
        assert!(!ws.join("planted/.git").exists() && !ws.join(".git/commondir").exists());
        assert!(ws.join("deep/a/b/c/d/lib/.git").exists() && ws.join("sub/.git").exists());
        assert_eq!(audit_workspace_git_after_run(ws.path(), &plan.git_plan).expect("audit"), Vec::<String>::new());

        // The index is writable in the sandbox: a planted gitlink that climbs out of the worktree
        // is ignored, so the audit never renames a sibling repository's `.git`.
        let outside = TempWorkspace::new("git-outside");
        outside.mkdir(".git");
        let outside_name = outside.0.file_name().expect("name").to_string_lossy().into_owned();
        let climb = format!("../{outside_name}");
        write_git_index(&ws.join(".git/index"), 2, &[(0o160000, "deep/a/b/c/d/lib"), (0o160000, climb.as_str())]);
        assert_eq!(audit_workspace_git_after_run(ws.path(), &plan.git_plan).expect("audit"), Vec::<String>::new());
        assert!(outside.join(".git").exists(), "a sibling repository's .git is never touched");
        let base = Path::new("wt");
        assert_eq!(gitlink_git_entry(base, "a/b"), Some(base.join("a").join("b").join(".git")));
        for bad in ["../x", "a/../b", "./a", "a//b", "", "a\\b", "C:/x", "a/b/"] {
            assert_eq!(gitlink_git_entry(base, bad), None, "{bad:?} is refused");
        }

        // A .git symlink could be swapped: refused. Symlinked metadata: that git dir read-only whole.
        #[cfg(unix)]
        {
            let linked = TempWorkspace::new("gitlink");
            let target = linked.mkdir("real-git");
            std::os::unix::fs::symlink(&target, linked.join(".git")).expect("symlink");
            let err = build_linux_bwrap_args(&request(linked.path(), false, None, &env))
                .expect_err(".git symlink must refuse");
            assert!(err.contains(SANDBOX_GIT_PROTECTION_REFUSED), "{err}");

            let symhooks = TempWorkspace::new("gitsymhooks");
            symhooks.mkdir(".git");
            symhooks.mkdir(".githooks");
            std::os::unix::fs::symlink("../.githooks", symhooks.join(".git/hooks")).expect("symlink");
            let p = build_linux_bwrap_args(&request(symhooks.path(), false, None, &env)).expect("plan");
            let git = std::fs::canonicalize(symhooks.join(".git")).expect("canon");
            let shown = Path::new(symhooks.path())
                .join(git.strip_prefix(std::fs::canonicalize(symhooks.path()).expect("c")).expect("in"))
                .to_string_lossy()
                .into_owned();
            assert!(p.read_only_paths.contains(&shown), "symlinked metadata: .git read-only whole");
            assert!(!p.pinned_dirs.contains(&shown));
        }

        // A workspace root inside a .git directory is refused.
        let inside = ws.join(".git/hooks");
        let err = build_linux_bwrap_args(&request(inside.to_str().expect("utf-8"), false, None, &env))
            .expect_err("root inside .git must refuse");
        assert!(err.contains(SANDBOX_GIT_PROTECTION_REFUSED), "{err}");

        // A hooksPath that does not exist yet inside the workspace could be planted: refused.
        let missing = TempWorkspace::new("gitmissing");
        missing.mkdir(".git");
        std::fs::write(missing.join(".git/config"), "[core]\n\thooksPath = .githooks-not-there\n").expect("cfg");
        let err = build_linux_bwrap_args(&request(missing.path(), false, None, &env))
            .expect_err("missing in-root hooksPath must refuse");
        assert!(err.contains(SANDBOX_GIT_PROTECTION_REFUSED), "{err}");
    }

    #[test]
    fn macos_seatbelt_denies_git_metadata_writes_but_not_commits() {
        let ws = agent_git_workspace("sbgit");
        let profile = build_macos_seatbelt_profile(ws.path(), "/tmp/scratch", false, None);
        for r in seatbelt_git_metadata_deny_write_regexes(ws.path()) {
            assert!(profile.contains(&format!("(deny file-write* (regex #\"{r}\"))")), "{r}\n{profile}");
        }
        let q = |p: PathBuf| p.to_string_lossy().replace('\\', "\\\\").replace('"', "\\\"");
        assert!(profile.contains(&format!("(deny file-write* (literal \"{}\"))", q(ws.join(".git/modules")))), "{profile}");
        assert!(profile.contains(&format!("(deny file-write* (subpath \"{}\"))", q(ws.join(".git/hooks")))));
        assert!(profile.contains(&format!("(deny file-read* file-write* (literal \"{}\"))", q(ws.join(".git/config")))));
        assert!(!profile.contains(&format!("(subpath \"{}\"))", q(ws.join(".git")))), "the .git dir itself stays writable");
        let allow_idx = profile.find("(allow file-read* file-write*").expect("allow");
        let deny_idx = profile.find("(deny file-write* (regex").expect("deny");
        assert!(deny_idx > allow_idx, "git write deny follows the workspace allow");
        assert_eq!(
            seatbelt_git_metadata_deny_write_regexes("/w"),
            vec![
                "^/w(/.*)?/\\.git$".to_string(),
                "^/w(/.*)?/\\.git(/(modules|worktrees)/.+)?/(config|config\\.worktree|commondir|gitdir)$".to_string(),
                "^/w(/.*)?/\\.git(/(modules|worktrees)/.+)?/(hooks|info)(/.*)?$".to_string(),
                "^/w(/.*)?/\\.(husky|githooks)(/.*)?$".to_string(),
            ],
            "same strings as TS seatbeltGitMetadataDenyWriteRegexes"
        );
        // A refused git plan makes the whole workspace unwritable (fail closed).
        #[cfg(unix)]
        {
            let linked = TempWorkspace::new("sbgitlink");
            let target = linked.mkdir("real-git");
            std::os::unix::fs::symlink(&target, linked.join(".git")).expect("symlink");
            let p = build_macos_seatbelt_profile(linked.path(), "/tmp/scratch", false, None);
            assert!(p.contains(&format!("(deny file-write* (subpath \"{}\"))", linked.path())), "{p}");
        }
    }

    #[test]
    fn linux_bwrap_proxy_socket_and_network_modes_are_reported_honestly() {
        let ws = TempWorkspace::new("net");
        let env = clean_env();

        let socket_path = ws.0.join("proxy.sock");
        let socket = socket_path.to_str().expect("utf-8");
        let plan = build_linux_bwrap_args(&request(ws.path(), false, Some(socket), &env))
            .expect("socket plan");
        assert!(plan.args.contains(&"--unshare-net".to_string()));
        assert!(flag_triples(&plan.args, "--bind")
            .contains(&(socket.to_string(), SANDBOX_PROXY_SOCKET_MOUNT.to_string())));
        assert!(flag_triples(&plan.args, "--setenv").contains(&(
            SANDBOX_PROXY_SOCKET_ENV.to_string(),
            SANDBOX_PROXY_SOCKET_MOUNT.to_string()
        )));
        assert_eq!(plan.network_mode, SandboxNetworkMode::ProxySocketOnly);
        assert!(plan.proxy_reachable);
        assert!(!plan.unrestricted_egress);

        let online =
            build_linux_bwrap_args(&request(ws.path(), true, None, &env)).expect("online plan");
        assert!(!online.args.contains(&"--unshare-net".to_string()));
        assert_eq!(online.network_mode, SandboxNetworkMode::Unrestricted);
        assert!(online.proxy_reachable);
        assert!(online.unrestricted_egress);
        assert_eq!(online.args[0], "--clearenv");

        assert!(
            build_linux_bwrap_args(&request(ws.path(), false, Some("proxy.sock"), &env)).is_err()
        );
    }

    #[test]
    fn linux_bwrap_fails_closed() {
        let ws = TempWorkspace::new("closed");
        let dirty = ScrubbedSandboxEnv {
            env: vec![pair("OPENAI_API_KEY", "sk-123456")],
            stripped_keys: vec![],
            zero_secret_verified: false,
        };
        let err = build_linux_bwrap_args(&request(ws.path(), false, None, &dirty))
            .expect_err("dirty env must fail closed");
        assert!(err.contains(SANDBOX_CREDENTIAL_LEAK_BLOCKED));

        let env = clean_env();
        assert!(build_linux_bwrap_args(&request("relative/ws", false, None, &env)).is_err());
        assert!(build_linux_bwrap_args(&request("/", false, None, &env)).is_err());
        let missing = ws.0.join("does-not-exist");
        let missing = missing.to_str().expect("utf-8");
        assert!(build_linux_bwrap_args(&request(missing, false, None, &env)).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn windows_kernel_job_object_creates_and_sets_limits() {
        let limits = build_windows_job_limits(256, 4, false);
        let job = win32_job::LiveWindowsJob::create(&limits)
            .expect("Win32 CreateJobObjectW + SetInformationJobObject must succeed");
        drop(job);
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
        assert!(status
            .error
            .as_deref()
            .unwrap_or("")
            .contains("Fail-closed"));
        assert!(!status.install_guidance.is_empty());

        let fallback = resolve_sandbox_status("linux", OsSandboxTier::OsNative, false);
        assert!(fallback.ok);
        assert_eq!(fallback.active_tier, OsSandboxTier::Snapshot);
    }
}
