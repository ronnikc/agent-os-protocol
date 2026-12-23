// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

//! Phase 38 Sprint 38.0.9 — Private Single-Operation Approval Window Controller,
//! Review-Only Deep-Link Validation, `NOTIFICATION_CANNOT_SIGN` Guard, and
//! Disposable-Copy Web ↔ Desktop Vault Migration Verification.

use crate::device_auth::{DeviceAuthState, RelockTrigger};
use crate::wallet_mode::{WalletHistoryEntry, WalletModeState};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

pub const NOTIFICATION_CANNOT_SIGN_CODE: &str = "NOTIFICATION_CANNOT_SIGN";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalReviewRequest {
    pub operation_id: String,
    pub origin: String,
    pub agent_id: String,
    pub recipient_address: String,
    pub payer_address: String,
    pub service_price_micro: u64,
    pub max_fee_micro: u64,
    pub max_total_micro: u64,
    pub network: String,
    pub spend_limit_micro: u64,
    pub expires_at_ms: u64,
    pub source: String,
    pub summary: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ValidatedApprovalReview {
    pub operation_id: String,
    pub origin: String,
    pub agent_id: String,
    pub recipient_address: String,
    pub payer_address: String,
    pub service_price_micro: u64,
    pub max_fee_micro: u64,
    pub max_total_micro: u64,
    pub caip2_network: String,
    pub expires_at_ms: u64,
    pub review_only: bool,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalDecisionOutcome {
    pub operation_id: String,
    pub approved: bool,
    pub wallet_locked_after: bool,
    pub caip2_network: String,
    pub status: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeepLinkReviewIntent {
    pub request_id: String,
    pub review_only: bool,
    pub auto_sign: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DisposableVaultImportResult {
    pub verified: bool,
    pub disposable_copy_only: bool,
    pub address: String,
    pub caip2_network: String,
    pub single_signer_owner: String,
    pub message: String,
}

/// Maps legacy/internal Concordium or EVM network labels onto canonical CAIP-2 identifiers.
pub fn to_spec_caip2_network(input: &str) -> Result<String, String> {
    let clean = input.trim().to_ascii_lowercase();
    match clean.as_str() {
        "mainnet" | "concordium:mainnet" | "ccd:mainnet" => Ok("ccd:mainnet".to_string()),
        "testnet" | "concordium:testnet" | "ccd:testnet" => Ok("ccd:testnet".to_string()),
        "base" | "eip155:8453" => Ok("eip155:8453".to_string()),
        "ethereum" | "eip155:1" => Ok("eip155:1".to_string()),
        "bnb" | "eip155:56" => Ok("eip155:56".to_string()),
        other if other.starts_with("ccd:") || other.starts_with("eip155:") || other.starts_with("solana:") => {
            if other.len() > 6 && other.len() <= 64 {
                Ok(other.to_string())
            } else {
                Err(format!("INVALID_CAIP2_NETWORK: {input}"))
            }
        }
        _ => Err(format!("UNSUPPORTED_NETWORK: {input}")),
    }
}

/// Parses an `agent-os://open-approval?request_id=<id>` deep link strictly in review-only mode.
/// Deep links NEVER auto-sign.
pub fn parse_review_only_deep_link(url: &str) -> Option<DeepLinkReviewIntent> {
    let trimmed = url.trim();
    if !trimmed.starts_with("agent-os://open-approval?") {
        return None;
    }
    let query = trimmed.split_once('?')?.1;
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            let val = v.trim();
            if k == "request_id"
                && !val.is_empty()
                && val.len() <= 128
                && val.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
            {
                return Some(DeepLinkReviewIntent {
                    request_id: val.to_string(),
                    review_only: true,
                    auto_sign: false,
                });
            }
        }
    }
    None
}

pub fn validate_approval_request(
    req: &ApprovalReviewRequest,
    now_ms: u64,
) -> Result<ValidatedApprovalReview, String> {
    if req.source.trim().eq_ignore_ascii_case("notification") {
        return Err(format!(
            "{NOTIFICATION_CANNOT_SIGN_CODE}: OS notifications are informational only and can never open signing authority."
        ));
    }
    let op_id = req.operation_id.trim();
    if op_id.is_empty() || op_id.len() > 128 {
        return Err("MISSING_OPERATION_ID: Approval requires a valid operationId.".to_string());
    }
    let origin = req.origin.trim();
    if !origin.starts_with("https://") && !origin.starts_with("http://127.0.0.1:") && !origin.starts_with("http://localhost:") {
        return Err("INVALID_ORIGIN: Approval origin must be HTTPS or loopback.".to_string());
    }
    if req.agent_id.trim().is_empty() {
        return Err("MISSING_AGENT_ID: Requesting agent must be identified.".to_string());
    }
    if req.recipient_address.trim().len() < 16 {
        return Err("INVALID_RECIPIENT: Recipient address is missing or malformed.".to_string());
    }
    if req.payer_address.trim().len() < 16 {
        return Err("INVALID_PAYER: Payer address is missing or malformed.".to_string());
    }
    if req.expires_at_ms <= now_ms {
        return Err("APPROVAL_EXPIRED: Request has expired and cannot be approved.".to_string());
    }
    let min_total = req.service_price_micro.checked_add(req.max_fee_micro)
        .ok_or_else(|| "TOTAL_MISMATCH: Amount out of range.".to_string())?;
    if req.max_total_micro > 9_007_199_254_740_991 || req.expires_at_ms > 8_640_000_000_000_000 {
        return Err("DISPLAY_RANGE: Cannot show exact terms.".to_string());
    }
    if req.max_total_micro < min_total {
        return Err("TOTAL_MISMATCH: maxTotal must be >= servicePrice + maxFee.".to_string());
    }
    if req.spend_limit_micro > 0 && req.max_total_micro > req.spend_limit_micro {
        return Err("SPEND_LIMIT_EXCEEDED: maxTotal exceeds configured Spend Control cap.".to_string());
    }
    let caip2_network = to_spec_caip2_network(&req.network)?;
    let summary = req
        .summary
        .clone()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("Approve one payment from {} to {}", req.agent_id.trim(), req.recipient_address.trim()));

    Ok(ValidatedApprovalReview {
        operation_id: op_id.to_string(),
        origin: origin.to_string(),
        agent_id: req.agent_id.trim().to_string(),
        recipient_address: req.recipient_address.trim().to_string(),
        payer_address: req.payer_address.trim().to_string(),
        service_price_micro: req.service_price_micro,
        max_fee_micro: req.max_fee_micro,
        max_total_micro: req.max_total_micro,
        caip2_network,
        expires_at_ms: req.expires_at_ms,
        review_only: true,
        summary,
    })
}

#[derive(Default)]
struct ApprovalStoreInner {
    pending: HashMap<String, ValidatedApprovalReview>,
    settled_ids: HashSet<String>,
    pending_signer_owners: HashMap<String, String>,
}

#[derive(Clone, Default)]
pub struct ApprovalWindowState {
    inner: Arc<Mutex<ApprovalStoreInner>>,
}

impl ApprovalWindowState {
    pub fn stage_review(
        &self,
        req: &ApprovalReviewRequest,
        now_ms: u64,
        wallet_mode: &WalletModeState,
    ) -> Result<ValidatedApprovalReview, String> {
        if wallet_mode.snapshot().requests_paused {
            return Err("WALLET_REQUESTS_PAUSED: All approval requests are currently paused.".to_string());
        }
        let validated = validate_approval_request(req, now_ms)?;
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "APPROVAL_STORE_LOCK_POISONED".to_string())?;
        if guard.settled_ids.contains(&validated.operation_id) {
            return Err("APPROVAL_REPLAY_BLOCKED: Operation has already been decided.".to_string());
        }
        if let Some(existing) = guard.pending.get(&validated.operation_id) {
            if existing != &validated {
                return Err("APPROVAL_TERMS_CHANGED: Use a new operation ID for revised terms.".into());
            }
            return Ok(existing.clone());
        }
        guard.pending.insert(validated.operation_id.clone(), validated.clone());
        guard
            .pending_signer_owners
            .insert(validated.operation_id.clone(), "desktop".to_string());
        let count = guard.pending.len();
        wallet_mode.set_pending_approvals(count);
        Ok(validated)
    }

    pub fn pending_review(&self, id: Option<&str>) -> Result<ValidatedApprovalReview, String> {
        let guard = self.inner.lock().map_err(|_| "APPROVAL_STORE_LOCK_POISONED".to_string())?;
        let selected = match id {
            Some(op) => guard.pending.get(op),
            None => guard.pending.values().min_by_key(|r| r.expires_at_ms),
        };
        selected.cloned().ok_or_else(|| "No matching pending approval on this device.".to_string())
    }

    pub fn submit_decision(
        &self,
        operation_id: &str,
        approve: bool,
        source: &str,
        now_ms: u64,
        device_auth: &DeviceAuthState,
        wallet_mode: &WalletModeState,
    ) -> Result<ApprovalDecisionOutcome, String> {
        if source.trim().eq_ignore_ascii_case("notification") {
            return Err(format!(
                "{NOTIFICATION_CANNOT_SIGN_CODE}: OS notifications can never approve or sign a transfer."
            ));
        }
        let op = operation_id.trim();
        if op.is_empty() {
            return Err("MISSING_OPERATION_ID".to_string());
        }

        // Check and settle under one lock. A paused or failed approval remains declineable.
        let mut guard = self.inner.lock().map_err(|_| "APPROVAL_STORE_LOCK_POISONED".to_string())?;
        if guard.settled_ids.contains(op) {
            return Err("APPROVAL_REPLAY_BLOCKED: Operation already decided.".into());
        }
        let review = guard.pending.get(op).cloned().ok_or_else(|| "UNKNOWN_OPERATION_ID".to_string())?;
        if approve {
            if review.expires_at_ms <= now_ms {
                device_auth.trigger_relock(RelockTrigger::ManualLock);
                wallet_mode.set_locked(true);
                return Err("APPROVAL_EXPIRED: Request expired before decision.".into());
            }
            device_auth.unlock_for_single_operation(op, now_ms, wallet_mode.snapshot().requests_paused)?;
            let post_lock = device_auth.consume_single_operation_unlock(op, now_ms)?;
            wallet_mode.set_locked(post_lock.locked);
        }
        guard.settled_ids.insert(op.to_string());
        guard.pending.remove(op);
        guard.pending_signer_owners.remove(op);
        wallet_mode.set_pending_approvals(guard.pending.len());
        drop(guard);

        if !approve {
            device_auth.trigger_relock(RelockTrigger::ManualLock);
            wallet_mode.set_locked(true);
            wallet_mode.record_history_entry(WalletHistoryEntry {
                operation_id: op.to_string(),
                summary: review.summary.clone(),
                recipient: review.recipient_address.clone(),
                network: review.caip2_network.clone(),
                amount_label: format!("{} micro-units", review.max_total_micro),
                payment_status: "declined".to_string(),
                delivery_status: "not_requested".to_string(),
                recovery_status: "not_needed".to_string(),
                recorded_at_ms: now_ms,
            });
            return Ok(ApprovalDecisionOutcome {
                operation_id: op.to_string(),
                approved: false,
                wallet_locked_after: true,
                caip2_network: review.caip2_network,
                status: "declined".to_string(),
                message: "Request declined. Wallet remains locked.".to_string(),
            });
        }

        wallet_mode.record_history_entry(WalletHistoryEntry {
            operation_id: op.to_string(),
            summary: review.summary,
            recipient: review.recipient_address,
            network: review.caip2_network.clone(),
            amount_label: format!("{} micro-units", review.max_total_micro),
            payment_status: "approved_once".to_string(),
            delivery_status: "pending".to_string(),
            recovery_status: "not_needed".to_string(),
            recorded_at_ms: now_ms,
        });

        Ok(ApprovalDecisionOutcome {
            operation_id: op.to_string(),
            approved: true,
            wallet_locked_after: device_auth.snapshot().locked,
            caip2_network: review.caip2_network,
            status: "approved_once_and_relocked".to_string(),
            message: "Approved once and immediately re-locked.".to_string(),
        })
    }

    /// Validates a disposable-copy `.aos-vault.json` export for Web ↔ Desktop migration without
    /// assuming identical internal storage formats, and enforces single-signer exclusivity.
    pub fn verify_disposable_vault_import(
        &self,
        vault_json: &str,
        expected_address: Option<&str>,
        expected_network: Option<&str>,
        pending_operation_id: Option<&str>,
        existing_signer_owner: Option<&str>,
    ) -> Result<DisposableVaultImportResult, String> {
        if let (Some(op_id), Some(owner)) = (pending_operation_id, existing_signer_owner) {
            if !op_id.trim().is_empty() && !owner.trim().eq_ignore_ascii_case("desktop") {
                return Err(format!(
                    "CONCURRENT_SIGNER_CONFLICT: Pending operation {op_id} is already controlled by signer '{owner}'. Only one signer may control a pending operation."
                ));
            }
        }
        if let Some(op_id) = pending_operation_id {
            if let Ok(guard) = self.inner.lock() {
                if let Some(owner) = guard.pending_signer_owners.get(op_id.trim()) {
                    if owner != "desktop" {
                        return Err(format!(
                            "CONCURRENT_SIGNER_CONFLICT: Pending operation {op_id} is owned by '{owner}'."
                        ));
                    }
                }
            }
        }

        let parsed: serde_json::Value = serde_json::from_str(vault_json)
            .map_err(|_| "INVALID_VAULT_JSON: Backup file is not valid JSON.".to_string())?;

        // Reject plaintext private keys / seeds in imported JSON.
        if parsed.get("privateKey").is_some()
            || parsed.get("seedPhrase").is_some()
            || parsed.get("mnemonic").is_some()
        {
            return Err("UNENCRYPTED_SECRET_REJECTED: Raw private keys or seeds are never accepted.".to_string());
        }

        let address = parsed
            .get("address")
            .and_then(|v| v.as_str())
            .or_else(|| parsed.pointer("/publicMetadata/dedicatedAccountAddress").and_then(|v| v.as_str()))
            .or_else(|| parsed.pointer("/__authenticatedMeta/address").and_then(|v| v.as_str()))
            .or_else(|| parsed.pointer("/__authenticatedMeta/dedicatedAccountAddress").and_then(|v| v.as_str()))
            .ok_or_else(|| "MISSING_VAULT_ADDRESS: Vault backup lacks account address.".to_string())?
            .trim()
            .to_string();

        let network_raw = parsed
            .get("network")
            .and_then(|v| v.as_str())
            .or_else(|| parsed.pointer("/publicMetadata/network").and_then(|v| v.as_str()))
            .or_else(|| parsed.pointer("/__authenticatedMeta/network").and_then(|v| v.as_str()))
            .ok_or_else(|| "MISSING_VAULT_NETWORK: Vault backup lacks network metadata.".to_string())?;
        let caip2_network = to_spec_caip2_network(network_raw)?;

        // If __authenticatedMeta is present, top-level/publicMetadata address & network must match it exactly.
        if let Some(meta) = parsed.get("__authenticatedMeta") {
            if let Some(meta_addr) = meta
                .get("address")
                .or_else(|| meta.get("dedicatedAccountAddress"))
                .and_then(|v| v.as_str())
            {
                if meta_addr.trim() != address {
                    return Err("TAMPERED_VAULT_METADATA: Address does not match __authenticatedMeta.".to_string());
                }
            }
            if let Some(meta_net) = meta.get("network").and_then(|v| v.as_str()) {
                if to_spec_caip2_network(meta_net)? != caip2_network {
                    return Err("TAMPERED_VAULT_METADATA: Network does not match __authenticatedMeta.".to_string());
                }
            }
        }

        if let Some(exp_addr) = expected_address {
            if exp_addr.trim() != address {
                return Err("VAULT_ADDRESS_MISMATCH: Disposable copy address mismatch.".to_string());
            }
        }
        if let Some(exp_net) = expected_network {
            if to_spec_caip2_network(exp_net)? != caip2_network {
                return Err("VAULT_NETWORK_MISMATCH: Disposable copy network mismatch.".to_string());
            }
        }

        // Require encrypted ciphertext envelope (supports Web Wallet `cipher.ciphertextHex` and legacy keys).
        let has_ciphertext = parsed.pointer("/cipher/ciphertextHex").and_then(|v| v.as_str()).is_some()
            || parsed.get("ciphertext").is_some()
            || parsed.get("encrypted").is_some();
        if !has_ciphertext {
            return Err("MISSING_CIPHERTEXT: Vault backup must contain encrypted payload.".to_string());
        }

        Ok(DisposableVaultImportResult {
            verified: true,
            disposable_copy_only: true,
            address,
            caip2_network,
            single_signer_owner: "desktop".to_string(),
            message: "Disposable vault copy verified cleanly with single-signer exclusivity.".to_string(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_req() -> ApprovalReviewRequest {
        ApprovalReviewRequest {
            operation_id: "op_order_9001".into(),
            origin: "https://agent-os-protocol.com".into(),
            agent_id: "security-reviewer".into(),
            recipient_address: "4UC8o4m8AgTxt5VBFbcWOtmhJQhZoJpSyuNXvwSNZkLMJjQnZo".into(),
            payer_address: "3kBx2h5Y2veb4hZgAJWPrr8GvQjmarututunoJVXQhl7755427".into(),
            service_price_micro: 250_000,
            max_fee_micro: 15_000,
            max_total_micro: 265_000,
            network: "concordium:mainnet".into(),
            spend_limit_micro: 1_000_000,
            expires_at_ms: 200_000,
            source: "deep_link".into(),
            summary: Some("Run paid security audit".into()),
        }
    }

    #[test]
    fn deep_link_opens_review_only_never_auto_signs() {
        let intent = parse_review_only_deep_link("agent-os://open-approval?request_id=req_42").unwrap();
        assert_eq!(intent.request_id, "req_42");
        assert!(intent.review_only);
        assert!(!intent.auto_sign);
        assert!(parse_review_only_deep_link("agent-os://open-approval?request_id=../bad").is_none());
    }

    #[test]
    fn blocks_notification_signing_expired_and_replay() {
        let wallet_mode = WalletModeState::default();
        let auth = DeviceAuthState::default();
        let ctrl = ApprovalWindowState::default();

        // Notification cannot stage or approve
        let mut notif_req = sample_req();
        notif_req.source = "notification".into();
        let err = ctrl.stage_review(&notif_req, 100_000, &wallet_mode).unwrap_err();
        assert!(err.contains(NOTIFICATION_CANNOT_SIGN_CODE));

        // Expired request rejected
        let err = ctrl.stage_review(&sample_req(), 250_000, &wallet_mode).unwrap_err();
        assert!(err.contains("APPROVAL_EXPIRED"));

        // Valid stage -> approve once -> immediately re-locked
        let staged = ctrl.stage_review(&sample_req(), 100_000, &wallet_mode).unwrap();
        assert_eq!(staged.caip2_network, "ccd:mainnet");
        assert!(staged.review_only);

        // Notification source on decision is rejected
        let notif_dec = ctrl
            .submit_decision("op_order_9001", true, "notification", 101_000, &auth, &wallet_mode)
            .unwrap_err();
        assert!(notif_dec.contains(NOTIFICATION_CANNOT_SIGN_CODE));

        // Window decision approves once and re-locks immediately
        let outcome = ctrl
            .submit_decision("op_order_9001", true, "window", 101_000, &auth, &wallet_mode)
            .unwrap();
        assert!(outcome.approved);
        assert!(outcome.wallet_locked_after);
        assert!(auth.snapshot().locked);
        assert!(wallet_mode.snapshot().locked);

        // Replay is blocked
        let replay = ctrl
            .submit_decision("op_order_9001", true, "window", 102_000, &auth, &wallet_mode)
            .unwrap_err();
        assert!(replay.contains("APPROVAL_REPLAY_BLOCKED"));
    }

    #[test]
    fn disposable_vault_import_rejects_tampered_meta_and_concurrent_signers() {
        let ctrl = ApprovalWindowState::default();
        let valid_json = r#"{
            "address": "4UC8o4m8AgTxt5VBFbcWOtmhJQhZoJpSyuNXvwSNZkLMJjQnZo",
            "network": "concordium:testnet",
            "ciphertext": "deadbeef",
            "__authenticatedMeta": {
                "address": "4UC8o4m8AgTxt5VBFbcWOtmhJQhZoJpSyuNXvwSNZkLMJjQnZo",
                "network": "testnet"
            }
        }"#;

        let ok = ctrl
            .verify_disposable_vault_import(valid_json, None, Some("ccd:testnet"), None, None)
            .unwrap();
        assert!(ok.verified);
        assert_eq!(ok.caip2_network, "ccd:testnet");

        // Concurrent web signer on pending op rejected
        let conflict = ctrl
            .verify_disposable_vault_import(valid_json, None, None, Some("op_pending_1"), Some("web"))
            .unwrap_err();
        assert!(conflict.contains("CONCURRENT_SIGNER_CONFLICT"));

        // Tampered metadata rejected
        let tampered = r#"{
            "address": "4UC8o4m8AgTxt5VBFbcWOtmhJQhZoJpSyuNXvwSNZkLMJjQnZo",
            "network": "mainnet",
            "ciphertext": "deadbeef",
            "__authenticatedMeta": {
                "address": "4UC8o4m8AgTxt5VBFbcWOtmhJQhZoJpSyuNXvwSNZkLMJjQnZo",
                "network": "testnet"
            }
        }"#;
        let err = ctrl
            .verify_disposable_vault_import(tampered, None, None, None, None)
            .unwrap_err();
        assert!(err.contains("TAMPERED_VAULT_METADATA"));
    }

    #[test]
    fn private_review_pins_terms_and_keeps_paused_item_declineable() {
        let state = ApprovalWindowState::default();
        let mode = WalletModeState::default();
        let auth = DeviceAuthState::default();
        let mut req = sample_req();
        let review = state.stage_review(&req, 1, &mode).unwrap();
        req.agent_id.push_str("-new");
        assert!(state.stage_review(&req, 2, &mode).is_err());
        assert!(state.pending_review(Some("missing")).is_err());
        assert_eq!(state.pending_review(None).unwrap(), review);
        mode.set_requests_paused(true).unwrap();
        let op = &req.operation_id;
        assert!(state.submit_decision(op, true, "window", 3, &auth, &mode).is_err());
        assert_eq!(mode.snapshot().pending_approvals, 1);
        assert!(!state.submit_decision(op, false, "window", 4, &auth, &mode).unwrap().approved);
        assert_eq!(mode.snapshot().pending_approvals, 0);
        assert!(auth.snapshot().locked);
    }
}
