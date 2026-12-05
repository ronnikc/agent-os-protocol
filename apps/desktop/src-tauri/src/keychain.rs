// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

//! Native OS Keychain adapter (Windows Credential Manager, macOS Keychain, Linux Secret Service).
//! Returns only masked hints (`••••abcd`) to the WebView UI — raw secrets are never exposed over IPC.

use keyring::Entry;
use serde::Serialize;

const SERVICE_NAME: &str = "com.agentosprotocol.desktop";

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct KeychainStatus {
    pub provider: String,
    pub configured: bool,
    pub hint: Option<String>,
    pub backend: &'static str,
}

pub fn validate_provider_id(provider: &str) -> Result<String, String> {
    let clean = provider.trim().to_ascii_lowercase();
    if clean.len() < 2
        || clean.len() > 48
        || !clean
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
    {
        return Err(format!("Invalid provider identifier: {provider}"));
    }
    Ok(clean)
}

pub fn mask_hint(secret: &str) -> String {
    let trimmed = secret.trim();
    if trimmed.len() <= 4 {
        return "••••".to_string();
    }
    let tail = &trimmed[trimmed.len() - 4..];
    format!("••••{tail}")
}

pub fn set_os_secret(provider: &str, secret: &str) -> Result<KeychainStatus, String> {
    let clean = validate_provider_id(provider)?;
    let trimmed = secret.trim();
    if trimmed.is_empty() {
        return Err("Secret cannot be empty.".to_string());
    }
    let entry = Entry::new(SERVICE_NAME, &clean).map_err(|e| format!("Keychain error: {e}"))?;
    entry
        .set_password(trimmed)
        .map_err(|e| format!("Failed to store secret in OS Keychain: {e}"))?;
    Ok(KeychainStatus {
        provider: clean,
        configured: true,
        hint: Some(mask_hint(trimmed)),
        backend: "os-keychain",
    })
}

pub fn get_os_secret_status(provider: &str) -> Result<KeychainStatus, String> {
    let clean = validate_provider_id(provider)?;
    let entry = Entry::new(SERVICE_NAME, &clean).map_err(|e| format!("Keychain error: {e}"))?;
    match entry.get_password() {
        Ok(val) => Ok(KeychainStatus {
            provider: clean,
            configured: true,
            hint: Some(mask_hint(&val)),
            backend: "os-keychain",
        }),
        Err(_) => Ok(KeychainStatus {
            provider: clean,
            configured: false,
            hint: None,
            backend: "os-keychain",
        }),
    }
}

pub fn delete_os_secret(provider: &str) -> Result<bool, String> {
    let clean = validate_provider_id(provider)?;
    let entry = Entry::new(SERVICE_NAME, &clean).map_err(|e| format!("Keychain error: {e}"))?;
    match entry.delete_credential() {
        Ok(()) => Ok(true),
        Err(_) => Ok(false),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_provider_slugs() {
        assert_eq!(validate_provider_id("Anthropic").unwrap(), "anthropic");
        assert_eq!(validate_provider_id("openai-byok_1").unwrap(), "openai-byok_1");
        assert!(validate_provider_id("../bad").is_err());
        assert!(validate_provider_id("a").is_err());
    }

    #[test]
    fn masks_secret_hints_without_leaking_prefix() {
        assert_eq!(mask_hint("sk-ant-1234567890abcd"), "••••abcd");
        assert_eq!(mask_hint("1234"), "••••");
    }
}
