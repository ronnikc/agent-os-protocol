// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

//! Optional Concordium on-chain account verifier for `agent-os-protocol-bridge`
//! built on Concordium's official Rust SDK (`concordium-rust-sdk`).
//!
//! Keeps the core `agent-os-protocol-bridge` crate minimal while enabling strict
//! fail-closed verification with Concordium as the cryptographic root of trust in one line.

use agent_os_protocol_bridge::{
    canonical_receipt_bytes, verify_pq_cosignature_envelope, verify_workload_identity,
};
use concordium_rust_sdk::id::types::{AccountAddress, VerifyKey};
use concordium_rust_sdk::types::transactions::AccountAccessStructure;
use concordium_rust_sdk::types::AccountInfo;
use concordium_rust_sdk::v2::{self, Upward};
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::str::FromStr;

pub mod buyer_proof;
#[cfg(test)]
mod delivery_recovery_v6;
#[cfg(test)]
mod delivery_recovery_vectors;

pub const MAINNET_GRPC_ENDPOINT: &str = "https://grpc.mainnet.concordium.software:20000";
pub const TESTNET_GRPC_ENDPOINT: &str = "https://grpc.testnet.concordium.com:20000";

/// Normalized public keys & threshold for a single Concordium account credential.
#[derive(Debug, Clone)]
pub struct CredentialKeysSnapshot {
    pub threshold: u8,
    pub keys: BTreeMap<u8, [u8; 32]>,
}

/// Normalized snapshot of a Concordium account's on-chain signing structure.
#[derive(Debug, Clone)]
pub struct AccountCredentialsSnapshot {
    pub account_address: Option<String>,
    pub account_threshold: u8,
    pub credentials: BTreeMap<u8, CredentialKeysSnapshot>,
}

impl AccountCredentialsSnapshot {
    /// Converts a Concordium SDK `AccountAccessStructure` (with optional Base58 address)
    /// into a normalized verification snapshot.
    pub fn from_access_structure(
        access: &AccountAccessStructure,
        account_address: Option<String>,
    ) -> Self {
        let mut credentials = BTreeMap::new();
        for (cred_idx, cred_keys) in &access.keys {
            let mut keys = BTreeMap::new();
            for (key_idx, verify_key) in &cred_keys.keys {
                let VerifyKey::Ed25519VerifyKey(vk) = verify_key;
                keys.insert(key_idx.0, *vk.as_bytes());
            }
            credentials.insert(
                cred_idx.index,
                CredentialKeysSnapshot {
                    threshold: u8::from(cred_keys.threshold),
                    keys,
                },
            );
        }
        Self {
            account_address,
            account_threshold: u8::from(access.threshold),
            credentials,
        }
    }

    /// Extracts an `AccountCredentialsSnapshot` from a live on-chain `concordium_rust_sdk::types::AccountInfo`.
    pub fn try_from_account_info(info: &AccountInfo) -> Result<Self, String> {
        let Upward::Known(access) = Upward::<AccountAccessStructure>::from(info) else {
            return Err("UNSUPPORTED_CONCORDIUM_CREDENTIAL_VERSION".to_string());
        };
        Ok(Self::from_access_structure(
            &access,
            Some(info.account_address.to_string()),
        ))
    }
}

/// Live Concordium gRPC v2 on-chain verifier for `signer.scheme == "concordium-account"` DecisionReceipts.
#[derive(Debug, Clone)]
pub struct ConcordiumOnChainVerifier {
    endpoint: String,
}

impl ConcordiumOnChainVerifier {
    /// Targets Concordium's public Mainnet gRPC v2 node over TLS.
    pub fn mainnet() -> Self {
        Self::new(MAINNET_GRPC_ENDPOINT)
    }

    /// Targets Concordium's public Testnet gRPC v2 node over TLS.
    pub fn testnet() -> Self {
        Self::new(TESTNET_GRPC_ENDPOINT)
    }

    /// Targets a custom Concordium gRPC v2 node URL (`https://...` for TLS or `http://...` for local dev).
    pub fn new(endpoint: impl Into<String>) -> Self {
        Self {
            endpoint: endpoint.into().trim().to_string(),
        }
    }

    /// Returns the configured gRPC v2 node endpoint URL.
    pub fn endpoint(&self) -> &str {
        &self.endpoint
    }

    /// Fetches fresh on-chain `AccountInfo` at `LastFinal` for the given Concordium Base58 address.
    pub async fn fetch_account_snapshot(
        &self,
        account_base58: &str,
    ) -> Result<AccountCredentialsSnapshot, String> {
        let addr = AccountAddress::from_str(account_base58.trim())
            .map_err(|_| "INVALID_CONCORDIUM_ACCOUNT_ADDRESS".to_string())?;
        let mut ep = v2::Endpoint::from_str(&self.endpoint)
            .map_err(|e| format!("INVALID_CONCORDIUM_ENDPOINT: {}", e))?;
        if self.endpoint.starts_with("https://") {
            ep = ep
                .tls_config(tonic::transport::ClientTlsConfig::new().with_native_roots())
                .map_err(|e| format!("CONCORDIUM_TLS_ERROR: {}", e))?;
        }
        let mut client = v2::Client::new(ep)
            .await
            .map_err(|e| format!("CONCORDIUM_GRPC_CONNECT_ERROR: {}", e))?;
        let resp = client
            .get_account_info(
                &v2::AccountIdentifier::Address(addr),
                v2::BlockIdentifier::LastFinal,
            )
            .await
            .map_err(|e| format!("CONCORDIUM_ACCOUNT_LOOKUP_FAILED: {}", e))?;
        AccountCredentialsSnapshot::try_from_account_info(&resp.response)
    }

    /// Async verification of a `concordium-account` DecisionReceipt against the approver's
    /// live on-chain Concordium account credentials and thresholds.
    pub async fn verify_decision_receipt(
        &self,
        receipt: &Value,
        expected_terms_digest: Option<&str>,
    ) -> Result<(), String> {
        let signer = receipt
            .get("signer")
            .ok_or_else(|| "INVALID_RECEIPT_SIGNATURE".to_string())?;
        let scheme = signer.get("scheme").and_then(|v| v.as_str()).unwrap_or("");
        if scheme != "concordium-account" {
            return Err("NOT_CONCORDIUM_ACCOUNT_RECEIPT".to_string());
        }
        let signer_id = signer
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        if signer_id.is_empty() {
            return Err("INVALID_CONCORDIUM_ACCOUNT_ADDRESS".to_string());
        }
        let snapshot = self.fetch_account_snapshot(signer_id).await?;
        verify_decision_receipt_with_snapshot(receipt, &snapshot, expected_terms_digest)
    }

    /// Blocking wrapper suitable for direct use with `LocalGovernanceBridge::guard_mutating_tool_with_concordium_verifier`.
    /// Note: call from outside a Tokio runtime or inside `tokio::task::spawn_blocking`.
    pub fn verify_decision_receipt_blocking(
        &self,
        receipt: &Value,
        expected_terms_digest: Option<&str>,
    ) -> Result<(), String> {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|e| format!("CONCORDIUM_RUNTIME_ERROR: {}", e))?;
        rt.block_on(self.verify_decision_receipt(receipt, expected_terms_digest))
    }

    /// Returns a closure compatible with `LocalGovernanceBridge::guard_mutating_tool_with_concordium_verifier`.
    pub fn into_sync_verifier(self) -> impl Fn(&Value, &str) -> Result<(), String> {
        move |receipt: &Value, terms_digest: &str| {
            self.verify_decision_receipt_blocking(receipt, Some(terms_digest))
        }
    }
}

fn parse_signature_map(receipt: &Value) -> Result<BTreeMap<u8, BTreeMap<u8, String>>, String> {
    let raw_obj = if let Some(meta_map) = receipt
        .get("metadata")
        .and_then(|m| m.get("account_signature"))
        .and_then(|v| v.as_object())
    {
        meta_map.clone()
    } else {
        let sig_str = receipt
            .get("signature")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        let parsed: Value = serde_json::from_str(sig_str)
            .map_err(|_| "INVALID_CONCORDIUM_SIGNATURE_MAP".to_string())?;
        parsed
            .as_object()
            .cloned()
            .ok_or_else(|| "INVALID_CONCORDIUM_SIGNATURE_MAP".to_string())?
    };

    if raw_obj.is_empty() {
        return Err("INVALID_CONCORDIUM_SIGNATURE_MAP".to_string());
    }

    let mut out = BTreeMap::new();
    for (cred_key, cred_val) in raw_obj {
        let cred_idx: u8 = cred_key
            .parse()
            .map_err(|_| "INVALID_CONCORDIUM_SIGNATURE_MAP".to_string())?;
        let key_map_obj = cred_val
            .as_object()
            .ok_or_else(|| "INVALID_CONCORDIUM_SIGNATURE_MAP".to_string())?;
        if key_map_obj.is_empty() {
            return Err("INVALID_CONCORDIUM_SIGNATURE_MAP".to_string());
        }
        let mut inner = BTreeMap::new();
        for (k_str, sig_val) in key_map_obj {
            let key_idx: u8 = k_str
                .parse()
                .map_err(|_| "INVALID_CONCORDIUM_SIGNATURE_MAP".to_string())?;
            let sig_hex = sig_val
                .as_str()
                .ok_or_else(|| "INVALID_CONCORDIUM_SIGNATURE_MAP".to_string())?
                .trim()
                .to_string();
            inner.insert(key_idx, sig_hex);
        }
        out.insert(cred_idx, inner);
    }
    Ok(out)
}

/// Cryptographically verifies a `concordium-account` DecisionReceipt v1 against an
/// `AccountCredentialsSnapshot` (enforcing account threshold, per-credential key threshold,
/// canonical payload digest, and Ed25519 signature verification over `canonical_receipt_bytes`).
pub fn verify_decision_receipt_with_snapshot(
    receipt: &Value,
    snapshot: &AccountCredentialsSnapshot,
    expected_terms_digest: Option<&str>,
) -> Result<(), String> {
    let payload = receipt
        .get("payload")
        .ok_or_else(|| "INVALID_DECISION_RECEIPT".to_string())?;
    if payload.get("version").and_then(|v| v.as_i64()) != Some(1) {
        return Err("UNSUPPORTED_RECEIPT_VERSION".to_string());
    }

    let signer = receipt
        .get("signer")
        .ok_or_else(|| "INVALID_RECEIPT_SIGNATURE".to_string())?;
    let scheme = signer.get("scheme").and_then(|v| v.as_str()).unwrap_or("");
    if scheme != "concordium-account" {
        return Err("NOT_CONCORDIUM_ACCOUNT_RECEIPT".to_string());
    }
    let signer_id = signer
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let signer_addr = AccountAddress::from_str(signer_id)
        .map_err(|_| "INVALID_CONCORDIUM_ACCOUNT_ADDRESS".to_string())?;

    if let Some(ref snap_addr_str) = snapshot.account_address {
        let snap_addr = AccountAddress::from_str(snap_addr_str.trim())
            .map_err(|_| "ACCOUNT_INFO_ADDRESS_MISMATCH".to_string())?;
        if snap_addr != signer_addr {
            return Err("ACCOUNT_INFO_ADDRESS_MISMATCH".to_string());
        }
    }

    if let Some(expected_td) = expected_terms_digest {
        let rec_td = payload
            .get("terms_digest")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if rec_td.to_lowercase() != expected_td.to_lowercase() {
            return Err("TERMS_DIGEST_MISMATCH".to_string());
        }
    }

    let bytes_to_sign = canonical_receipt_bytes(payload);
    let mut hasher = Sha256::new();
    hasher.update(&bytes_to_sign);
    let expected_pd = hex::encode(hasher.finalize());
    let actual_pd = receipt
        .get("payload_digest")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if actual_pd.to_lowercase() != expected_pd {
        return Err("PAYLOAD_DIGEST_MISMATCH".to_string());
    }

    let sig_map = parse_signature_map(receipt)?;
    if snapshot.account_threshold < 1 || sig_map.len() < usize::from(snapshot.account_threshold) {
        return Err("INVALID_CONCORDIUM_SIGNATURE".to_string());
    }

    for (cred_idx, cred_sigs) in &sig_map {
        let cred_keys = snapshot
            .credentials
            .get(cred_idx)
            .ok_or_else(|| "INVALID_CONCORDIUM_SIGNATURE".to_string())?;
        if cred_keys.threshold < 1 || cred_sigs.len() < usize::from(cred_keys.threshold) {
            return Err("INVALID_CONCORDIUM_SIGNATURE".to_string());
        }
        for (key_idx, sig_hex) in cred_sigs {
            let pub_bytes = cred_keys
                .keys
                .get(key_idx)
                .ok_or_else(|| "INVALID_CONCORDIUM_SIGNATURE".to_string())?;
            let vk = VerifyingKey::from_bytes(pub_bytes)
                .map_err(|_| "INVALID_CONCORDIUM_SIGNATURE".to_string())?;
            let sig_vec = hex::decode(sig_hex)
                .map_err(|_| "INVALID_CONCORDIUM_SIGNATURE".to_string())?;
            let sig_arr: [u8; 64] = sig_vec
                .try_into()
                .map_err(|_| "INVALID_CONCORDIUM_SIGNATURE".to_string())?;
            let sig = Signature::from_bytes(&sig_arr);
            vk.verify(&bytes_to_sign, &sig)
                .map_err(|_| "INVALID_CONCORDIUM_SIGNATURE".to_string())?;
        }
    }

    if let Some(wag) = receipt.get("workload_identity").filter(|v| !v.is_null()) {
        verify_workload_identity(wag)?;
    }
    if let Some(pq) = receipt.get("pq_cosignature").filter(|v| !v.is_null()) {
        verify_pq_cosignature_envelope(&expected_pd, pq, true)?;
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use agent_os_protocol_bridge::{
        compute_receipt_payload_digest, compute_terms_digest, LocalGovernanceBridge,
    };
    use ed25519_dalek::{Signer, SigningKey};

    fn test_account_address(seed: u8) -> String {
        AccountAddress([seed; 32]).to_string()
    }

    #[test]
    fn verifies_multi_key_concordium_receipt_and_enforces_thresholds() {
        let account_addr = test_account_address(7);
        let sk0 = SigningKey::from_bytes(&[11u8; 32]);
        let sk1 = SigningKey::from_bytes(&[22u8; 32]);
        let attacker_sk = SigningKey::from_bytes(&[99u8; 32]);

        let mut cred0_keys = BTreeMap::new();
        cred0_keys.insert(0u8, sk0.verifying_key().to_bytes());
        cred0_keys.insert(1u8, sk1.verifying_key().to_bytes());

        let mut credentials = BTreeMap::new();
        credentials.insert(
            0u8,
            CredentialKeysSnapshot {
                threshold: 2,
                keys: cred0_keys,
            },
        );

        let snapshot = AccountCredentialsSnapshot {
            account_address: Some(account_addr.clone()),
            account_threshold: 1,
            credentials,
        };

        let request = serde_json::json!({
            "title": "Settle invoice",
            "category": "payment",
            "terms": { "asset": "EURR", "amount": "42.00" }
        });
        let terms_digest = compute_terms_digest(&request);
        let payload = serde_json::json!({
            "version": 1,
            "request_id": "req-ccd-rs-1",
            "lobby_id": "lobby-ccd-rs",
            "decision": "approved",
            "agent_id": "rust-agent-ccd",
            "terms_digest": terms_digest,
            "decided_by": account_addr,
            "decided_at": "2026-12-11T10:00:00Z"
        });
        let payload_digest = compute_receipt_payload_digest(&payload);
        let bytes = canonical_receipt_bytes(&payload);

        let sig0 = hex::encode(sk0.sign(&bytes).to_bytes());
        let sig1 = hex::encode(sk1.sign(&bytes).to_bytes());
        let bad_sig = hex::encode(attacker_sk.sign(&bytes).to_bytes());

        let valid_sig_json = serde_json::json!({ "0": { "0": sig0, "1": sig1 } }).to_string();
        let valid_receipt = serde_json::json!({
            "payload": payload,
            "payload_digest": payload_digest,
            "signer": { "scheme": "concordium-account", "id": account_addr },
            "signature": valid_sig_json
        });

        // 1. Valid 2-of-2 credential signature passes through LocalGovernanceBridge
        let mut bridge = LocalGovernanceBridge::new("lobby-ccd-rs", "rust-agent-ccd", Some(100.0))
            .with_trusted_concordium_accounts(vec![account_addr.clone()]);
        let snap_ref = snapshot.clone();
        assert!(bridge
            .guard_mutating_tool_with_concordium_verifier(
                "settle",
                "x402://vendor",
                &request,
                Some(&valid_receipt),
                Some(move |rec: &Value, td: &str| {
                    verify_decision_receipt_with_snapshot(rec, &snap_ref, Some(td))
                }),
            )
            .is_ok());

        // 2. Under-threshold (1 of 2 signatures) MUST fail closed
        let under_receipt = serde_json::json!({
            "payload": payload,
            "payload_digest": payload_digest,
            "signer": { "scheme": "concordium-account", "id": account_addr },
            "signature": serde_json::json!({ "0": { "0": sig0 } }).to_string()
        });
        assert_eq!(
            verify_decision_receipt_with_snapshot(&under_receipt, &snapshot, Some(&terms_digest))
                .unwrap_err(),
            "INVALID_CONCORDIUM_SIGNATURE"
        );

        // 3. Forged signature MUST fail closed
        let forged_receipt = serde_json::json!({
            "payload": payload,
            "payload_digest": payload_digest,
            "signer": { "scheme": "concordium-account", "id": account_addr },
            "signature": serde_json::json!({ "0": { "0": sig0, "1": bad_sig } }).to_string()
        });
        assert_eq!(
            verify_decision_receipt_with_snapshot(&forged_receipt, &snapshot, Some(&terms_digest))
                .unwrap_err(),
            "INVALID_CONCORDIUM_SIGNATURE"
        );

        // 4. Mismatched account address MUST fail closed
        let other_addr = test_account_address(9);
        let wrong_addr_receipt = serde_json::json!({
            "payload": payload,
            "payload_digest": payload_digest,
            "signer": { "scheme": "concordium-account", "id": other_addr },
            "signature": valid_sig_json
        });
        assert_eq!(
            verify_decision_receipt_with_snapshot(
                &wrong_addr_receipt,
                &snapshot,
                Some(&terms_digest)
            )
            .unwrap_err(),
            "ACCOUNT_INFO_ADDRESS_MISMATCH"
        );

        // 5. Endpoint constructors match public Concordium gRPC v2 nodes
        assert_eq!(ConcordiumOnChainVerifier::mainnet().endpoint(), MAINNET_GRPC_ENDPOINT);
        assert_eq!(ConcordiumOnChainVerifier::testnet().endpoint(), TESTNET_GRPC_ENDPOINT);
    }
}
