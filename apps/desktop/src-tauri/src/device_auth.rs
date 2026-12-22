// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

//! Phase 38 Sprint 38.0.9 — OS Device Authentication Enrollment & Automatic Re-Lock State Machine.
//!
//! Security invariants:
//! - Optional OS device auth (Windows Hello / Touch ID / OS Keychain) is strictly a local unlock
//!   convenience and is NEVER sufficient alone to approve a transfer.
//! - Vault passphrase fallback is always available when device auth is unavailable or cancelled.
//! - Signing unlock is strictly single-operation (`operation_id`-bound) and re-locks immediately
//!   after 1 signature, as well as on OS device lock, sleep/resume, idle timeout, pause-all,
//!   window close, and restart.

use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::sync::{Arc, Mutex};

pub const DEFAULT_IDLE_TIMEOUT_SECS: u64 = 180;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DeviceAuthProvider {
    WindowsHello,
    TouchId,
    OsKeychain,
    PassphraseOnly,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RelockTrigger {
    SingleOperationComplete,
    OsDeviceLock,
    SystemSleepResume,
    IdleTimeout,
    WindowClose,
    PauseAll,
    AppRestart,
    ManualLock,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeviceAuthStatus {
    pub enrolled: bool,
    pub provider: DeviceAuthProvider,
    pub unlock_convenience_only: bool,
    pub can_approve_transfer_alone: bool,
    pub passphrase_fallback_available: bool,
    pub locked: bool,
    pub active_operation_id: Option<String>,
    pub last_relock_reason: Option<RelockTrigger>,
    pub idle_timeout_secs: u64,
    pub hardware_verification_status: String,
}

impl Default for DeviceAuthStatus {
    fn default() -> Self {
        Self {
            enrolled: false,
            provider: default_platform_provider(),
            unlock_convenience_only: true,
            can_approve_transfer_alone: false,
            passphrase_fallback_available: true,
            locked: true,
            active_operation_id: None,
            last_relock_reason: Some(RelockTrigger::AppRestart),
            idle_timeout_secs: DEFAULT_IDLE_TIMEOUT_SECS,
            hardware_verification_status: "pending_owner_physical_device".to_string(),
        }
    }
}

pub fn default_platform_provider() -> DeviceAuthProvider {
    #[cfg(target_os = "windows")]
    {
        DeviceAuthProvider::WindowsHello
    }
    #[cfg(target_os = "macos")]
    {
        DeviceAuthProvider::TouchId
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        DeviceAuthProvider::OsKeychain
    }
}

struct InnerDeviceAuth {
    status: DeviceAuthStatus,
    unlocked_at_ms: Option<u64>,
    consumed_operations: HashSet<String>,
}

#[derive(Clone)]
pub struct DeviceAuthState {
    inner: Arc<Mutex<InnerDeviceAuth>>,
}

impl Default for DeviceAuthState {
    fn default() -> Self {
        Self {
            inner: Arc::new(Mutex::new(InnerDeviceAuth {
                status: DeviceAuthStatus::default(),
                unlocked_at_ms: None,
                consumed_operations: HashSet::new(),
            })),
        }
    }
}

impl DeviceAuthState {
    pub fn snapshot(&self) -> DeviceAuthStatus {
        self.inner
            .lock()
            .map(|g| g.status.clone())
            .unwrap_or_default()
    }

    pub fn enroll(&self, provider: DeviceAuthProvider) -> Result<DeviceAuthStatus, String> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "DEVICE_AUTH_LOCK_POISONED".to_string())?;
        guard.status.provider = provider;
        guard.status.enrolled = guard.status.provider != DeviceAuthProvider::PassphraseOnly;
        guard.status.unlock_convenience_only = true;
        guard.status.can_approve_transfer_alone = false;
        guard.status.passphrase_fallback_available = true;
        Ok(guard.status.clone())
    }

    /// Grants single-operation signing authority bound strictly to one `operation_id`.
    /// Never grants blanket session signing authority.
    pub fn unlock_for_single_operation(
        &self,
        operation_id: &str,
        now_ms: u64,
        requests_paused: bool,
    ) -> Result<DeviceAuthStatus, String> {
        if requests_paused {
            return Err("WALLET_REQUESTS_PAUSED: Resume wallet requests before unlocking.".to_string());
        }
        let op = operation_id.trim();
        if op.is_empty() || op.len() > 128 {
            return Err("INVALID_OPERATION_ID: A valid operationId is required.".to_string());
        }
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "DEVICE_AUTH_LOCK_POISONED".to_string())?;
        if guard.consumed_operations.contains(op) {
            return Err("OPERATION_ALREADY_CONSUMED: Single-use approval cannot be replayed.".to_string());
        }
        guard.status.locked = false;
        guard.status.active_operation_id = Some(op.to_string());
        guard.unlocked_at_ms = Some(now_ms);
        Ok(guard.status.clone())
    }

    /// Consumes the single-operation unlock for `operation_id` and IMMEDIATELY re-locks.
    pub fn consume_single_operation_unlock(
        &self,
        operation_id: &str,
        now_ms: u64,
    ) -> Result<DeviceAuthStatus, String> {
        let op = operation_id.trim();
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "DEVICE_AUTH_LOCK_POISONED".to_string())?;

        // Fail closed if idle timeout elapsed before consumption.
        if let Some(unlocked_at) = guard.unlocked_at_ms {
            let max_ms = guard.status.idle_timeout_secs.saturating_mul(1000);
            if now_ms.saturating_sub(unlocked_at) >= max_ms {
                guard.status.locked = true;
                guard.status.active_operation_id = None;
                guard.status.last_relock_reason = Some(RelockTrigger::IdleTimeout);
                guard.unlocked_at_ms = None;
                return Err("WALLET_RELOCKED_IDLE: Unlock expired before signature.".to_string());
            }
        }

        if guard.consumed_operations.contains(op) {
            guard.status.locked = true;
            guard.status.active_operation_id = None;
            return Err("OPERATION_ALREADY_CONSUMED: Replay rejected.".to_string());
        }

        if guard.status.locked || guard.status.active_operation_id.as_deref() != Some(op) {
            return Err("SINGLE_OP_UNLOCK_REQUIRED: Wallet is not unlocked for this exact operation.".to_string());
        }

        guard.consumed_operations.insert(op.to_string());
        guard.status.locked = true;
        guard.status.active_operation_id = None;
        guard.status.last_relock_reason = Some(RelockTrigger::SingleOperationComplete);
        guard.unlocked_at_ms = None;
        Ok(guard.status.clone())
    }

    pub fn trigger_relock(&self, reason: RelockTrigger) -> DeviceAuthStatus {
        if let Ok(mut guard) = self.inner.lock() {
            guard.status.locked = true;
            guard.status.active_operation_id = None;
            guard.status.last_relock_reason = Some(reason);
            guard.unlocked_at_ms = None;
            return guard.status.clone();
        }
        DeviceAuthStatus::default()
    }

    pub fn check_idle_timeout(&self, now_ms: u64) -> DeviceAuthStatus {
        if let Ok(mut guard) = self.inner.lock() {
            if !guard.status.locked {
                if let Some(unlocked_at) = guard.unlocked_at_ms {
                    let max_ms = guard.status.idle_timeout_secs.saturating_mul(1000);
                    if now_ms.saturating_sub(unlocked_at) >= max_ms {
                        guard.status.locked = true;
                        guard.status.active_operation_id = None;
                        guard.status.last_relock_reason = Some(RelockTrigger::IdleTimeout);
                        guard.unlocked_at_ms = None;
                    }
                }
            }
            return guard.status.clone();
        }
        DeviceAuthStatus::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn device_auth_starts_locked_and_never_approves_transfers_alone() {
        let auth = DeviceAuthState::default();
        let snap = auth.snapshot();
        assert!(snap.locked);
        assert!(snap.unlock_convenience_only);
        assert!(!snap.can_approve_transfer_alone);
        assert!(snap.passphrase_fallback_available);

        let enrolled = auth.enroll(DeviceAuthProvider::TouchId).unwrap();
        assert!(enrolled.enrolled);
        assert!(!enrolled.can_approve_transfer_alone);
        assert!(enrolled.passphrase_fallback_available);
    }

    #[test]
    fn single_operation_unlock_consumes_once_and_relocks_immediately() {
        let auth = DeviceAuthState::default();
        let unlocked = auth.unlock_for_single_operation("op_001", 10_000, false).unwrap();
        assert!(!unlocked.locked);
        assert_eq!(unlocked.active_operation_id.as_deref(), Some("op_001"));

        // Mismatched operation fails closed
        assert!(auth.consume_single_operation_unlock("op_002", 10_500).is_err());

        // Exact operation consumes and re-locks immediately
        let relocked = auth.consume_single_operation_unlock("op_001", 11_000).unwrap();
        assert!(relocked.locked);
        assert_eq!(relocked.active_operation_id, None);
        assert_eq!(relocked.last_relock_reason, Some(RelockTrigger::SingleOperationComplete));

        // Replay of the same operationId is permanently blocked
        assert!(auth.unlock_for_single_operation("op_001", 12_000, false).is_err());
    }

    #[test]
    fn relock_triggers_cover_os_lock_sleep_idle_window_close_pause_and_restart() {
        let auth = DeviceAuthState::default();
        for (idx, reason) in [
            RelockTrigger::OsDeviceLock,
            RelockTrigger::SystemSleepResume,
            RelockTrigger::WindowClose,
            RelockTrigger::PauseAll,
            RelockTrigger::AppRestart,
        ]
        .into_iter()
        .enumerate()
        {
            let op = format!("op_trigger_{idx}");
            auth.unlock_for_single_operation(&op, 1_000, false).unwrap();
            let after = auth.trigger_relock(reason.clone());
            assert!(after.locked);
            assert_eq!(after.last_relock_reason, Some(reason));
        }

        // Idle timeout auto-relocks
        auth.unlock_for_single_operation("op_idle", 1_000, false).unwrap();
        let after_idle = auth.check_idle_timeout(1_000 + DEFAULT_IDLE_TIMEOUT_SECS * 1000);
        assert!(after_idle.locked);
        assert_eq!(after_idle.last_relock_reason, Some(RelockTrigger::IdleTimeout));
    }
}
