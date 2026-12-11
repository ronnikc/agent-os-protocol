// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

//! Minimal Rust Governance Bridge implementing Agent OS Open Protocol v1.0.

use base64::{engine::general_purpose, Engine as _};
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};

pub const DECISION_TERMS_DOMAIN_PREFIX: &str = "agent-os-decision-terms-v1:";
pub const DECISION_RECEIPT_DOMAIN_PREFIX: &str = "agent-os-decision-receipt-v1:";
pub const PQ_COSIG_DOMAIN_PREFIX: &str = "agent-os-pq-cosig-v1:";

/// Deterministic RFC 8259 canonical JSON serialization matching `spec/v1/canonical-json-and-digests.md`.
pub fn canonical_json(value: &Value) -> String {
    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => {
            serde_json::to_string(value).expect("JSON primitive serialization cannot fail")
        }
        Value::Array(items) => {
            let parts: Vec<String> = items.iter().map(canonical_json).collect();
            format!("[{}]", parts.join(","))
        }
        Value::Object(map) => {
            let sorted: BTreeMap<&String, &Value> = map.iter().collect();
            let parts: Vec<String> = sorted
                .into_iter()
                .map(|(k, v)| {
                    format!(
                        "{}:{}",
                        serde_json::to_string(k).expect("JSON key serialization cannot fail"),
                        canonical_json(v)
                    )
                })
                .collect();
            format!("{{{}}}", parts.join(","))
        }
    }
}

pub fn sha256_hex(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    hex::encode(hasher.finalize())
}

/// Computes the Open Protocol v1.0 canonical `terms_digest` (SHA-256 lowercase hex).
pub fn compute_terms_digest(request: &Value) -> String {
    let obj = request.as_object();
    let title = obj
        .and_then(|o| o.get("title"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let category = obj
        .and_then(|o| o.get("category"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("general")
        .to_string();

    let mut mandate_ref = obj
        .and_then(|o| o.get("mandate_ref"))
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let context_obj = obj.and_then(|o| o.get("context")).and_then(|v| v.as_object());
    if mandate_ref.is_none() {
        mandate_ref = context_obj
            .and_then(|c| c.get("mandate_ref"))
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
    }

    let terms = obj
        .and_then(|o| o.get("terms"))
        .filter(|v| v.is_object())
        .or_else(|| context_obj.and_then(|c| c.get("terms")).filter(|v| v.is_object()));

    let mut envelope = Map::new();
    if let Some(terms_val) = terms {
        envelope.insert("mode".to_string(), Value::String("structured-terms".to_string()));
        envelope.insert("title".to_string(), Value::String(title));
        envelope.insert("category".to_string(), Value::String(category));
        if let Some(mref) = mandate_ref {
            envelope.insert("mandate_ref".to_string(), Value::String(mref));
        }
        envelope.insert("terms".to_string(), terms_val.clone());
    } else {
        let description = obj
            .and_then(|o| o.get("description"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        envelope.insert("mode".to_string(), Value::String("request-summary".to_string()));
        envelope.insert("title".to_string(), Value::String(title));
        envelope.insert("category".to_string(), Value::String(category));
        envelope.insert("description".to_string(), Value::String(description));
        if let Some(mref) = mandate_ref {
            envelope.insert("mandate_ref".to_string(), Value::String(mref));
        }
        if let Some(ctx) = context_obj {
            let mut filtered = Map::new();
            for (k, v) in ctx {
                if k != "lobby_id" && !v.is_null() {
                    filtered.insert(k.clone(), v.clone());
                }
            }
            if !filtered.is_empty() {
                envelope.insert("context".to_string(), Value::Object(filtered));
            }
        }
    }

    let prefixed = format!(
        "{}{}",
        DECISION_TERMS_DOMAIN_PREFIX,
        canonical_json(&Value::Object(envelope))
    );
    sha256_hex(&prefixed)
}

/// Returns the exact domain-separated UTF-8 bytes signed by the operator for `DecisionReceipt` v1.
pub fn canonical_receipt_bytes(payload: &Value) -> Vec<u8> {
    let mut normalized = Map::new();
    if let Some(obj) = payload.as_object() {
        normalized.insert("version".to_string(), Value::from(1));
        for key in ["request_id", "lobby_id", "decision", "agent_id", "decided_by", "decided_at"] {
            if let Some(val) = obj.get(key) {
                normalized.insert(key.to_string(), val.clone());
            }
        }
        if let Some(td) = obj.get("terms_digest").and_then(|v| v.as_str()) {
            normalized.insert("terms_digest".to_string(), Value::String(td.to_lowercase()));
        }
        if let Some(mref) = obj
            .get("mandate_ref")
            .and_then(|v| v.as_str())
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
        {
            normalized.insert("mandate_ref".to_string(), Value::String(mref.to_string()));
        }
    }
    format!(
        "{}{}",
        DECISION_RECEIPT_DOMAIN_PREFIX,
        canonical_json(&Value::Object(normalized))
    )
    .into_bytes()
}

/// Computes the Open Protocol v1.0 canonical `DecisionReceipt.payload_digest`.
pub fn compute_receipt_payload_digest(payload: &Value) -> String {
    let mut hasher = Sha256::new();
    hasher.update(canonical_receipt_bytes(payload));
    hex::encode(hasher.finalize())
}

const ED25519_SPKI_PREFIX: [u8; 12] = [0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00];

fn decode_ed25519_public_key(raw: &str) -> Result<VerifyingKey, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("MISSING_SIGNER_PUBLIC_KEY".to_string());
    }
    let key_bytes: Vec<u8> = if trimmed.contains("BEGIN PUBLIC KEY") {
        let body: String = trimmed
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty() && !l.starts_with("-----"))
            .collect();
        let der = general_purpose::STANDARD
            .decode(body.as_bytes())
            .map_err(|_| "INVALID_ED25519_SPKI_PEM".to_string())?;
        if der.len() == 44 && der.starts_with(&ED25519_SPKI_PREFIX) {
            der[12..].to_vec()
        } else {
            return Err("INVALID_ED25519_SPKI_PEM".to_string());
        }
    } else if trimmed.len() == 64 {
        hex::decode(trimmed).map_err(|_| "INVALID_ED25519_PUBLIC_KEY_FORMAT".to_string())?
    } else {
        let decoded = general_purpose::URL_SAFE_NO_PAD
            .decode(trimmed.as_bytes())
            .or_else(|_| general_purpose::URL_SAFE.decode(trimmed.as_bytes()))
            .or_else(|_| general_purpose::STANDARD.decode(trimmed.as_bytes()))
            .map_err(|_| "INVALID_ED25519_PUBLIC_KEY_FORMAT".to_string())?;
        if decoded.len() == 32 {
            decoded
        } else if decoded.len() == 44 && decoded.starts_with(&ED25519_SPKI_PREFIX) {
            decoded[12..].to_vec()
        } else {
            return Err("INVALID_ED25519_PUBLIC_KEY_FORMAT".to_string());
        }
    };
    let arr: [u8; 32] = key_bytes
        .try_into()
        .map_err(|_| "INVALID_ED25519_PUBLIC_KEY_FORMAT".to_string())?;
    VerifyingKey::from_bytes(&arr).map_err(|_| "INVALID_ED25519_PUBLIC_KEY_FORMAT".to_string())
}

fn decode_ed25519_signature(raw: &str) -> Result<Signature, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("INVALID_RECEIPT_SIGNATURE".to_string());
    }
    let sig_bytes: Vec<u8> = if trimmed.len() == 128 {
        hex::decode(trimmed).map_err(|_| "INVALID_RECEIPT_SIGNATURE".to_string())?
    } else {
        general_purpose::URL_SAFE_NO_PAD
            .decode(trimmed.as_bytes())
            .or_else(|_| general_purpose::URL_SAFE.decode(trimmed.as_bytes()))
            .or_else(|_| general_purpose::STANDARD.decode(trimmed.as_bytes()))
            .map_err(|_| "INVALID_RECEIPT_SIGNATURE".to_string())?
    };
    let arr: [u8; 64] = sig_bytes
        .try_into()
        .map_err(|_| "INVALID_RECEIPT_SIGNATURE".to_string())?;
    Ok(Signature::from_bytes(&arr))
}

/// Verifies cryptographic integrity of an Open Protocol v1.0 Ed25519 `DecisionReceipt` offline
/// against its embedded public key (intended for Open Protocol conformance vector verification).
///
/// Deprecated: Unpinned signature check only — do not use as an authorization gate.
/// Use `verify_decision_receipt_ed25519_with_trusted_keys` or `LocalGovernanceBridge::guard_mutating_tool` instead.
#[deprecated(note = "Unpinned signature check only — do not use as an authorization gate. Use verify_decision_receipt_ed25519_with_trusted_keys or LocalGovernanceBridge::guard_mutating_tool instead.")]
pub fn verify_decision_receipt_ed25519(receipt: &Value, expected_terms_digest: Option<&str>) -> Result<(), String> {
    verify_decision_receipt_ed25519_internal(receipt, expected_terms_digest, None, false)
}

/// Cryptographically verifies an Open Protocol v1.0/v1.1 Ed25519 `DecisionReceipt` offline and
/// fails closed with `NO_TRUSTED_SIGNERS_CONFIGURED` when `trusted_public_keys` is empty.
pub fn verify_decision_receipt_ed25519_with_trusted_keys(
    receipt: &Value,
    expected_terms_digest: Option<&str>,
    trusted_public_keys: &[&str],
) -> Result<(), String> {
    verify_decision_receipt_ed25519_internal(receipt, expected_terms_digest, Some(trusted_public_keys), true)
}

fn verify_decision_receipt_ed25519_internal(
    receipt: &Value,
    expected_terms_digest: Option<&str>,
    trusted_public_keys: Option<&[&str]>,
    require_trusted: bool,
) -> Result<(), String> {
    let payload = receipt.get("payload").ok_or_else(|| "INVALID_DECISION_RECEIPT".to_string())?;
    if payload.get("version").and_then(|v| v.as_i64()) != Some(1) {
        return Err("UNSUPPORTED_RECEIPT_VERSION".to_string());
    }
    if let Some(expected_td) = expected_terms_digest {
        let rec_td = payload.get("terms_digest").and_then(|v| v.as_str()).unwrap_or("");
        if rec_td.to_lowercase() != expected_td.to_lowercase() {
            return Err("TERMS_DIGEST_MISMATCH".to_string());
        }
    }
    let bytes_to_sign = canonical_receipt_bytes(payload);
    let mut hasher = Sha256::new();
    hasher.update(&bytes_to_sign);
    let expected_pd = hex::encode(hasher.finalize());
    let actual_pd = receipt.get("payload_digest").and_then(|v| v.as_str()).unwrap_or("");
    if actual_pd.to_lowercase() != expected_pd {
        return Err("PAYLOAD_DIGEST_MISMATCH".to_string());
    }
    let signer = receipt.get("signer").ok_or_else(|| "INVALID_RECEIPT_SIGNATURE".to_string())?;
    let scheme = signer.get("scheme").and_then(|v| v.as_str()).unwrap_or("");
    if scheme != "ed25519" {
        return Err("NOT_ED25519_RECEIPT".to_string());
    }
    if require_trusted && trusted_public_keys.map(|l| l.is_empty()).unwrap_or(true) {
        return Err("NO_TRUSTED_SIGNERS_CONFIGURED".to_string());
    }
    let pub_key_str = signer.get("public_key").and_then(|v| v.as_str()).unwrap_or("");
    let sig_str = receipt.get("signature").and_then(|v| v.as_str()).unwrap_or("");
    let verifying_key = decode_ed25519_public_key(pub_key_str)?;
    if let Some(trusted_list) = trusted_public_keys {
        let matched = trusted_list
            .iter()
            .filter_map(|raw| decode_ed25519_public_key(raw).ok())
            .any(|cand| cand.as_bytes() == verifying_key.as_bytes());
        if !matched {
            return Err("UNTRUSTED_RECEIPT_SIGNER".to_string());
        }
    }
    let signature = decode_ed25519_signature(sig_str)?;
    verifying_key
        .verify(&bytes_to_sign, &signature)
        .map_err(|_| "INVALID_RECEIPT_SIGNATURE".to_string())?;

    if let Some(wag) = receipt.get("workload_identity").filter(|v| !v.is_null()) {
        verify_workload_identity(wag)?;
    }
    if let Some(pq) = receipt.get("pq_cosignature").filter(|v| !v.is_null()) {
        verify_pq_cosignature_envelope(&expected_pd, pq, true)?;
    }
    Ok(())
}

/// Validates an Open Protocol v1.1 `oauth-wag+jwt` WorkloadIdentityContext block.
pub fn verify_workload_identity(artifact: &Value) -> Result<(), String> {
    let obj = artifact.as_object().ok_or_else(|| "INVALID_WAG_CLAIMS".to_string())?;
    let scheme = obj.get("scheme").and_then(|v| v.as_str()).unwrap_or("");
    if scheme != "oauth-wag+jwt" {
        return Err("INVALID_WAG_SCHEME".to_string());
    }
    for req in ["issuer", "subject", "assertionJti", "verifiedAt"] {
        let val = obj.get(req).and_then(|v| v.as_str()).unwrap_or("").trim();
        if val.is_empty() {
            return Err("INVALID_WAG_CLAIMS".to_string());
        }
    }
    Ok(())
}

/// Validates structural digest binding on an optional Open Protocol v1.1 Hybrid PQ co-signature.
/// Fails closed with `PQ_VERIFIER_UNAVAILABLE` when cryptographic verification is required without a PQ provider.
pub fn verify_pq_cosignature_envelope(
    payload_digest: &str,
    artifact: &Value,
    require_crypto_verifier: bool,
) -> Result<(), String> {
    let obj = artifact.as_object().ok_or_else(|| "INVALID_PQ_SIGNATURE".to_string())?;
    let alg = obj.get("algorithm").and_then(|v| v.as_str()).unwrap_or("");
    if alg != "ML-DSA-65" && alg != "SLH-DSA-SHA2-128s" {
        return Err("UNSUPPORTED_PQ_ALGORITHM".to_string());
    }
    let prefix = obj.get("domain_prefix").and_then(|v| v.as_str()).unwrap_or("");
    if prefix != PQ_COSIG_DOMAIN_PREFIX {
        return Err("INVALID_PQ_DOMAIN_PREFIX".to_string());
    }
    let bound = obj
        .get("bound_payload_digest")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_lowercase();
    if bound != payload_digest.trim().to_lowercase() {
        return Err("PQ_DIGEST_BINDING_MISMATCH".to_string());
    }
    let pk = obj.get("public_key_b64").and_then(|v| v.as_str()).unwrap_or("").trim();
    let sig = obj.get("signature_b64").and_then(|v| v.as_str()).unwrap_or("").trim();
    if pk.is_empty() || sig.is_empty() {
        return Err("INVALID_PQ_SIGNATURE".to_string());
    }
    if require_crypto_verifier {
        return Err("PQ_VERIFIER_UNAVAILABLE".to_string());
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DelegationGrant {
    #[serde(rename = "grantId")]
    pub grant_id: String,
    #[serde(rename = "parentGrantId", default)]
    pub parent_grant_id: Option<String>,
    #[serde(rename = "issuerDid")]
    pub issuer_did: String,
    #[serde(rename = "delegateDid")]
    pub delegate_did: String,
    #[serde(rename = "rootHumanDid")]
    pub root_human_did: String,
    pub depth: usize,
    #[serde(rename = "maxDelegationDepth")]
    pub max_delegation_depth: usize,
    pub actions: Vec<String>,
    pub origins: Vec<String>,
    #[serde(rename = "maxSpendUsd")]
    pub max_spend_usd: f64,
    #[serde(rename = "expiresAt")]
    pub expires_at: String,
}

fn parse_ascii_digits(bytes: &[u8]) -> Option<u32> {
    let mut acc = 0u32;
    for &b in bytes {
        if !b.is_ascii_digit() {
            return None;
        }
        acc = acc * 10 + (b - b'0') as u32;
    }
    Some(acc)
}

fn normalize_utc_rfc3339(ts: &str) -> Result<String, String> {
    let trimmed = ts.trim();
    if !trimmed.is_ascii() || trimmed.len() < 20 || !trimmed.ends_with('Z') {
        return Err("DELEGATION_EXPIRED".to_string());
    }
    let b = trimmed.as_bytes();
    if b[4] != b'-' || b[7] != b'-' || b[10] != b'T' || b[13] != b':' || b[16] != b':' {
        return Err("DELEGATION_EXPIRED".to_string());
    }
    // Validate optional fractional seconds before trailing 'Z'
    if b.len() > 20 {
        if b[19] != b'.' || b.len() == 21 || !b[20..b.len() - 1].iter().all(|c| c.is_ascii_digit()) {
            return Err("DELEGATION_EXPIRED".to_string());
        }
    }
    let _year = parse_ascii_digits(&b[0..4]).ok_or_else(|| "DELEGATION_EXPIRED".to_string())?;
    let month = parse_ascii_digits(&b[5..7]).ok_or_else(|| "DELEGATION_EXPIRED".to_string())?;
    let day = parse_ascii_digits(&b[8..10]).ok_or_else(|| "DELEGATION_EXPIRED".to_string())?;
    let hour = parse_ascii_digits(&b[11..13]).ok_or_else(|| "DELEGATION_EXPIRED".to_string())?;
    let min = parse_ascii_digits(&b[14..16]).ok_or_else(|| "DELEGATION_EXPIRED".to_string())?;
    let sec = parse_ascii_digits(&b[17..19]).ok_or_else(|| "DELEGATION_EXPIRED".to_string())?;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || min > 59
        || sec > 59
    {
        return Err("DELEGATION_EXPIRED".to_string());
    }
    let base = std::str::from_utf8(&b[..19]).map_err(|_| "DELEGATION_EXPIRED".to_string())?;
    Ok(format!("{}Z", base))
}

fn is_subset_strings(child: &[String], parent: &[String]) -> bool {
    if parent.len() == 1 && parent[0] == "*" {
        return true;
    }
    let allowed: HashSet<&str> = parent.iter().map(|s| s.as_str()).collect();
    child.iter().all(|c| allowed.contains(c.as_str()))
}

/// Verifies hierarchical sub-agent `DelegationChain` strict subset attenuation, depth cap,
/// expiry, and cascading revocation. Returns the verified `root_human_did`.
pub fn verify_delegation_chain(
    chain: &[DelegationGrant],
    revoked_ids: &HashSet<String>,
    now_iso_utc: Option<&str>,
) -> Result<String, String> {
    if chain.is_empty() {
        return Err("INVALID_DELEGATION_CHAIN".to_string());
    }
    let root_human = chain[0].root_human_did.trim().to_string();
    if root_human.is_empty() {
        return Err("INVALID_DELEGATION_CHAIN".to_string());
    }
    let max_depth = chain[0].max_delegation_depth.max(1);
    let now_norm = match now_iso_utc {
        Some(n) => Some(normalize_utc_rfc3339(n)?),
        None => None,
    };

    let mut prev: Option<&DelegationGrant> = None;
    let mut prev_exp: Option<String> = None;

    for (idx, link) in chain.iter().enumerate() {
        if revoked_ids.contains(&link.grant_id)
            || revoked_ids.contains(&link.issuer_did)
            || revoked_ids.contains(&link.delegate_did)
            || revoked_ids.contains(&link.root_human_did)
        {
            return Err("DELEGATION_CHAIN_REVOKED".to_string());
        }
        if link.depth > max_depth || idx >= max_depth {
            return Err("DELEGATION_DEPTH_EXCEEDED".to_string());
        }
        let exp_norm = normalize_utc_rfc3339(&link.expires_at)?;
        if let Some(ref now_s) = now_norm {
            if now_s > &exp_norm {
                return Err("DELEGATION_EXPIRED".to_string());
            }
        }
        if !link.max_spend_usd.is_finite() || link.max_spend_usd < 0.0 {
            return Err("DELEGATION_ATTENUATION_VIOLATION".to_string());
        }
        if let Some(parent) = prev {
            if link.root_human_did != root_human
                || link.issuer_did != parent.delegate_did
                || link.parent_grant_id.as_deref() != Some(parent.grant_id.as_str())
            {
                return Err("DELEGATION_ATTENUATION_VIOLATION".to_string());
            }
            if link.max_delegation_depth > parent.max_delegation_depth {
                return Err("DELEGATION_ATTENUATION_VIOLATION".to_string());
            }
            if !is_subset_strings(&link.actions, &parent.actions)
                || !is_subset_strings(&link.origins, &parent.origins)
            {
                return Err("DELEGATION_ATTENUATION_VIOLATION".to_string());
            }
            if link.max_spend_usd > parent.max_spend_usd + 1e-9 {
                return Err("DELEGATION_ATTENUATION_VIOLATION".to_string());
            }
            if let Some(ref p_exp) = prev_exp {
                if &exp_norm > p_exp {
                    return Err("DELEGATION_ATTENUATION_VIOLATION".to_string());
                }
            }
        }
        prev = Some(link);
        prev_exp = Some(exp_norm);
    }

    Ok(root_human)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RefusalRecord {
    pub agent_id: String,
    pub action: String,
    pub resource: String,
    pub reason_code: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OfflineAuditBundle {
    pub schema: String,
    pub lobby_id: String,
    pub agent_id: String,
    pub spent_usd: f64,
    pub refusals: Vec<RefusalRecord>,
    pub bundle_sha256: String,
}

/// Zero-server in-process Rust governance bridge.
/// Fails closed with `NO_TRUSTED_SIGNERS_CONFIGURED` unless `trusted_public_keys` or
/// Concordium on-chain verification (`guard_mutating_tool_with_concordium_verifier`) is configured,
/// or `allow_untrusted_self_signed` is explicitly enabled for local testing.
pub struct LocalGovernanceBridge {
    pub lobby_id: String,
    pub agent_id: String,
    pub max_spend_usd: Option<f64>,
    pub trusted_public_keys: Vec<String>,
    pub trusted_concordium_accounts: Vec<String>,
    pub allow_untrusted_self_signed: bool,
    spent_usd: f64,
    refusals: Vec<RefusalRecord>,
}

impl LocalGovernanceBridge {
    pub fn new(lobby_id: impl Into<String>, agent_id: impl Into<String>, max_spend_usd: Option<f64>) -> Self {
        Self {
            lobby_id: lobby_id.into(),
            agent_id: agent_id.into(),
            max_spend_usd,
            trusted_public_keys: Vec::new(),
            trusted_concordium_accounts: Vec::new(),
            allow_untrusted_self_signed: false,
            spent_usd: 0.0,
            refusals: Vec::new(),
        }
    }

    pub fn with_trusted_public_keys(mut self, keys: Vec<String>) -> Self {
        self.trusted_public_keys = keys;
        self
    }

    pub fn with_trusted_concordium_accounts(mut self, accounts: Vec<String>) -> Self {
        self.trusted_concordium_accounts = accounts;
        self
    }

    pub fn enforce_spend_cap(&mut self, amount_usd: f64, resource: &str) -> Result<f64, String> {
        if amount_usd < 0.0 || !amount_usd.is_finite() {
            self.refusals.push(RefusalRecord {
                agent_id: self.agent_id.clone(),
                action: "spend".to_string(),
                resource: resource.to_string(),
                reason_code: "POLICY_DENIED".to_string(),
                reason: "Negative or non-finite spend rejected.".to_string(),
            });
            return Err("POLICY_DENIED".to_string());
        }
        if let Some(cap) = self.max_spend_usd {
            if self.spent_usd + amount_usd > cap + 1e-9 {
                self.refusals.push(RefusalRecord {
                    agent_id: self.agent_id.clone(),
                    action: "spend".to_string(),
                    resource: resource.to_string(),
                    reason_code: "SPEND_CAP_EXCEEDED".to_string(),
                    reason: format!("Spend {:.2} exceeds cap {:.2}", self.spent_usd + amount_usd, cap),
                });
                return Err("SPEND_CAP_EXCEEDED".to_string());
            }
        }
        self.spent_usd += amount_usd;
        Ok(self.spent_usd)
    }

    pub fn guard_mutating_tool(
        &mut self,
        action: &str,
        resource: &str,
        request: &Value,
        receipt: Option<&Value>,
    ) -> Result<String, String> {
        self.guard_mutating_tool_with_concordium_verifier(action, resource, request, receipt, None::<fn(&Value, &str) -> Result<(), String>>)
    }

    pub fn guard_mutating_tool_with_concordium_verifier<F>(
        &mut self,
        action: &str,
        resource: &str,
        request: &Value,
        receipt: Option<&Value>,
        concordium_verifier: Option<F>,
    ) -> Result<String, String>
    where
        F: Fn(&Value, &str) -> Result<(), String>,
    {
        let terms_digest = compute_terms_digest(request);
        let Some(rec) = receipt else {
            self.refusals.push(RefusalRecord {
                agent_id: self.agent_id.clone(),
                action: action.to_string(),
                resource: resource.to_string(),
                reason_code: "APPROVAL_REQUIRED".to_string(),
                reason: "Mutating tool requires cryptographic DecisionReceipt.".to_string(),
            });
            return Err("APPROVAL_REQUIRED".to_string());
        };
        let scheme = rec
            .get("signer")
            .and_then(|s| s.get("scheme"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let verify_res = if scheme == "concordium-account" {
            let Some(verifier) = concordium_verifier else {
                self.refusals.push(RefusalRecord {
                    agent_id: self.agent_id.clone(),
                    action: action.to_string(),
                    resource: resource.to_string(),
                    reason_code: "NO_TRUSTED_SIGNERS_CONFIGURED".to_string(),
                    reason: "Concordium on-chain verifier must be supplied for concordium-account receipts.".to_string(),
                });
                return Err("NO_TRUSTED_SIGNERS_CONFIGURED".to_string());
            };
            let signer_id = rec
                .get("signer")
                .and_then(|s| s.get("id"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if !self.trusted_concordium_accounts.is_empty()
                && !self.trusted_concordium_accounts.iter().any(|a| a.trim() == signer_id)
            {
                self.refusals.push(RefusalRecord {
                    agent_id: self.agent_id.clone(),
                    action: action.to_string(),
                    resource: resource.to_string(),
                    reason_code: "UNTRUSTED_RECEIPT_SIGNER".to_string(),
                    reason: "Concordium signer account is not in trusted_concordium_accounts.".to_string(),
                });
                return Err("UNTRUSTED_RECEIPT_SIGNER".to_string());
            }
            verifier(rec, &terms_digest)
        } else if !self.trusted_public_keys.is_empty() {
            let refs: Vec<&str> = self.trusted_public_keys.iter().map(|s| s.as_str()).collect();
            verify_decision_receipt_ed25519_with_trusted_keys(rec, Some(&terms_digest), &refs)
        } else if self.allow_untrusted_self_signed {
            verify_decision_receipt_ed25519_internal(rec, Some(&terms_digest), None, false)
        } else {
            self.refusals.push(RefusalRecord {
                agent_id: self.agent_id.clone(),
                action: action.to_string(),
                resource: resource.to_string(),
                reason_code: "NO_TRUSTED_SIGNERS_CONFIGURED".to_string(),
                reason: "Configure trusted_public_keys or trusted_concordium_accounts + concordium_verifier before approving mutating tools.".to_string(),
            });
            return Err("NO_TRUSTED_SIGNERS_CONFIGURED".to_string());
        };

        if let Err(code) = verify_res {
            self.refusals.push(RefusalRecord {
                agent_id: self.agent_id.clone(),
                action: action.to_string(),
                resource: resource.to_string(),
                reason_code: code.clone(),
                reason: format!("DecisionReceipt cryptographic verification failed: {}", code),
            });
            return Err(code);
        }
        let decision = rec
            .get("payload")
            .and_then(|p| p.get("decision"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if decision != "approved" {
            self.refusals.push(RefusalRecord {
                agent_id: self.agent_id.clone(),
                action: action.to_string(),
                resource: resource.to_string(),
                reason_code: "DECISION_DENIED".to_string(),
                reason: "DecisionReceipt decision was not approved.".to_string(),
            });
            return Err("DECISION_DENIED".to_string());
        }
        Ok(terms_digest)
    }

    pub fn export_offline_audit_bundle(&self) -> OfflineAuditBundle {
        let body = serde_json::json!({
            "schema": "agent-os-rust-audit/v1",
            "lobby_id": self.lobby_id,
            "agent_id": self.agent_id,
            "spent_usd": self.spent_usd,
            "refusals": self.refusals,
        });
        let bundle_sha256 = sha256_hex(&canonical_json(&body));
        OfflineAuditBundle {
            schema: "agent-os-rust-audit/v1".to_string(),
            lobby_id: self.lobby_id.clone(),
            agent_id: self.agent_id.clone(),
            spent_usd: self.spent_usd,
            refusals: self.refusals.clone(),
            bundle_sha256,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn open_protocol_v1_conformance_vectors_byte_identical() {
        let mut path = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        path.push("../../../spec/v1/vectors/conformance-vectors-v1.json");
        let raw = std::fs::read_to_string(&path).expect("conformance-vectors-v1.json must exist");
        let doc: Value = serde_json::from_str(&raw).expect("valid vectors json");
        let vectors = doc["vectors"].as_array().expect("vectors array");

        let mut checked = 0usize;
        for v in vectors {
            let id = v["id"].as_str().unwrap_or("");
            let kind = v["kind"].as_str().unwrap_or("");
            let expect_valid = v["expectValid"].as_bool().unwrap_or(false);
            let input = &v["input"];

            match kind {
                "canonical-json" => {
                    let got = canonical_json(&input["value"]);
                    let want = input["expectedCanonicalJson"].as_str().unwrap_or("");
                    assert_eq!(got == want, expect_valid, "vector {} failed (got={} want={})", id, got, want);
                    checked += 1;
                }
                "terms-digest" => {
                    let got = compute_terms_digest(&input["request"]);
                    let want = input["expectedTermsDigest"].as_str().unwrap_or("");
                    assert_eq!(got == want, expect_valid, "vector {} failed (got={} want={})", id, got, want);
                    checked += 1;
                }
                "decision-receipt" => {
                    let receipt = &input["receipt"];
                    let scheme = receipt["signer"]["scheme"].as_str().unwrap_or("");
                    if scheme == "ed25519" {
                        let expected_td = input.get("expectedTermsDigest").and_then(|v| v.as_str());
                        #[allow(deprecated)]
                        let res = verify_decision_receipt_ed25519(receipt, expected_td);
                        assert_eq!(
                            res.is_ok(),
                            expect_valid,
                            "vector {} Ed25519 verification mismatch: {:?}",
                            id,
                            res
                        );
                        checked += 1;
                    } else if expect_valid {
                        let got_pd = compute_receipt_payload_digest(&receipt["payload"]);
                        let want_pd = receipt["payload_digest"].as_str().unwrap_or("");
                        assert_eq!(got_pd, want_pd, "vector {} payload_digest mismatch", id);
                        checked += 1;
                    }
                }
                _ => {}
            }
        }
        assert!(checked >= 6, "expected at least 6 Rust conformance vectors, got {}", checked);
    }

    #[test]
    fn local_governance_bridge_fail_closed_and_audit() {
        let mut bridge = LocalGovernanceBridge::new("lobby-rust", "rust-agent-1", Some(10.0));
        assert!(bridge.enforce_spend_cap(4.0, "x402://api").is_ok());
        assert_eq!(bridge.enforce_spend_cap(8.0, "x402://api").unwrap_err(), "SPEND_CAP_EXCEEDED");

        let req = serde_json::json!({
            "title": "Restart worker pool",
            "category": "ops",
            "terms": { "pool": "eu-west" }
        });
        assert_eq!(
            bridge.guard_mutating_tool("pool.restart", "k8s://eu-west", &req, None).unwrap_err(),
            "APPROVAL_REQUIRED"
        );

        // Self-signed / unpinned receipt MUST fail closed with NO_TRUSTED_SIGNERS_CONFIGURED by default
        let td = compute_terms_digest(&req);
        let dummy_payload = serde_json::json!({
            "version": 1,
            "request_id": "req-1",
            "lobby_id": "lobby-rust",
            "decision": "approved",
            "agent_id": "rust-agent-1",
            "terms_digest": td,
            "decided_by": "did:ccd:human:owner",
            "decided_at": "2026-12-11T12:00:00Z"
        });
        let dummy_receipt = serde_json::json!({
            "payload": dummy_payload,
            "payload_digest": compute_receipt_payload_digest(&dummy_payload),
            "signer": { "scheme": "ed25519", "id": "did:ccd:human:owner", "public_key": "00".repeat(32) },
            "signature": "00".repeat(64)
        });
        assert_eq!(
            verify_decision_receipt_ed25519_with_trusted_keys(&dummy_receipt, Some(&td), &[]).unwrap_err(),
            "NO_TRUSTED_SIGNERS_CONFIGURED"
        );
        assert_eq!(
            bridge.guard_mutating_tool("pool.restart", "k8s://eu-west", &req, Some(&dummy_receipt)).unwrap_err(),
            "NO_TRUSTED_SIGNERS_CONFIGURED"
        );

        // Concordium on-chain account verifier root of trust
        let ccd_receipt = serde_json::json!({
            "payload": dummy_payload,
            "payload_digest": compute_receipt_payload_digest(&dummy_payload),
            "signer": { "scheme": "concordium-account", "id": "3XSLuJcXg6xEua6iBPnWacc3iWh93yEDMCqX8FbE3RDSbEnT9P" },
            "signature": "{\"0\":{\"0\":\"deadbeef\"}}"
        });
        assert_eq!(
            bridge.guard_mutating_tool("pool.restart", "k8s://eu-west", &req, Some(&ccd_receipt)).unwrap_err(),
            "NO_TRUSTED_SIGNERS_CONFIGURED"
        );
        let mut ccd_bridge = LocalGovernanceBridge::new("lobby-rust", "rust-agent-1", Some(10.0))
            .with_trusted_concordium_accounts(vec!["3XSLuJcXg6xEua6iBPnWacc3iWh93yEDMCqX8FbE3RDSbEnT9P".to_string()]);
        assert!(ccd_bridge
            .guard_mutating_tool_with_concordium_verifier(
                "pool.restart",
                "k8s://eu-west",
                &req,
                Some(&ccd_receipt),
                Some(|_r: &Value, _td: &str| Ok(())),
            )
            .is_ok());

        let bundle = bridge.export_offline_audit_bundle();
        assert_eq!(bundle.bundle_sha256.len(), 64);
        assert_eq!(bundle.refusals.len(), 4);
    }

    #[test]
    fn open_protocol_v11_conformance_vectors_byte_identical() {
        let mut path = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        path.push("../../../spec/v1.1/vectors/conformance-vectors-v1.1.json");
        let raw = std::fs::read_to_string(&path).expect("conformance-vectors-v1.1.json must exist");
        let doc: Value = serde_json::from_str(&raw).expect("valid v1.1 vectors json");
        let vectors = doc["vectors"].as_array().expect("vectors array");

        let mut checked = 0usize;
        for v in vectors {
            let id = v["id"].as_str().unwrap_or("");
            let kind = v["kind"].as_str().unwrap_or("");
            let expect_valid = v["expectValid"].as_bool().unwrap_or(false);
            let input = &v["input"];

            match kind {
                "vop-close-match" => {
                    let got = compute_terms_digest(&input["request"]);
                    let want = input["expectedTermsDigest"].as_str().unwrap_or("");
                    assert_eq!(got == want, expect_valid, "v1.1 vector {} failed", id);
                    checked += 1;
                }
                "workload-identity" => {
                    let res = verify_workload_identity(&input["artifact"]);
                    assert_eq!(res.is_ok(), expect_valid, "v1.1 vector {} failed: {:?}", id, res);
                    checked += 1;
                }
                "pq-cosignature" => {
                    let pd = input["payloadDigest"].as_str().unwrap_or("");
                    let res = verify_pq_cosignature_envelope(pd, &input["artifact"], false);
                    assert_eq!(res.is_ok(), expect_valid, "v1.1 vector {} failed: {:?}", id, res);
                    if expect_valid {
                        let strict_res = verify_pq_cosignature_envelope(pd, &input["artifact"], true);
                        assert_eq!(strict_res.unwrap_err(), "PQ_VERIFIER_UNAVAILABLE");
                    }
                    checked += 1;
                }
                _ => {}
            }
        }
        assert_eq!(checked, 6, "expected 6 v1.1 conformance vectors checked");
    }

    #[test]
    fn delegation_chain_attenuation_depth_and_revocation() {
        let root = DelegationGrant {
            grant_id: "grant-root".to_string(),
            parent_grant_id: None,
            issuer_did: "did:ccd:mainnet:human-alice".to_string(),
            delegate_did: "did:ccd:mainnet:boss-agent".to_string(),
            root_human_did: "did:ccd:mainnet:human-alice".to_string(),
            depth: 0,
            max_delegation_depth: 3,
            actions: vec!["read".to_string(), "pay-x402".to_string(), "audit".to_string()],
            origins: vec![
                "https://checkout.fizzl.eu".to_string(),
                "https://api.acme.example".to_string(),
            ],
            max_spend_usd: 50.0,
            expires_at: "2026-12-10T18:00:00Z".to_string(),
        };
        let child = DelegationGrant {
            grant_id: "grant-child".to_string(),
            parent_grant_id: Some("grant-root".to_string()),
            issuer_did: "did:ccd:mainnet:boss-agent".to_string(),
            delegate_did: "did:ccd:mainnet:commerce-agent".to_string(),
            root_human_did: "did:ccd:mainnet:human-alice".to_string(),
            depth: 1,
            max_delegation_depth: 3,
            actions: vec!["pay-x402".to_string()],
            origins: vec!["https://checkout.fizzl.eu".to_string()],
            max_spend_usd: 20.0,
            expires_at: "2026-12-10T15:00:00Z".to_string(),
        };

        let empty_revoked: HashSet<String> = HashSet::new();
        let ok_root = verify_delegation_chain(
            &[root.clone(), child.clone()],
            &empty_revoked,
            Some("2026-12-10T12:00:00Z"),
        )
        .expect("valid delegation chain");
        assert_eq!(ok_root, "did:ccd:mainnet:human-alice");

        let mut widened = child.clone();
        widened.max_spend_usd = 75.0;
        assert_eq!(
            verify_delegation_chain(&[root.clone(), widened], &empty_revoked, Some("2026-12-10T12:00:00Z"))
                .unwrap_err(),
            "DELEGATION_ATTENUATION_VIOLATION"
        );

        let mut deep = child.clone();
        deep.depth = 4;
        assert_eq!(
            verify_delegation_chain(&[root.clone(), deep], &empty_revoked, Some("2026-12-10T12:00:00Z"))
                .unwrap_err(),
            "DELEGATION_DEPTH_EXCEEDED"
        );

        let mut revoked: HashSet<String> = HashSet::new();
        revoked.insert("grant-root".to_string());
        assert_eq!(
            verify_delegation_chain(&[root.clone(), child.clone()], &revoked, Some("2026-12-10T12:00:00Z")).unwrap_err(),
            "DELEGATION_CHAIN_REVOKED"
        );

        // Non-date / multi-byte UTF-8 expires_at must fail closed without panicking
        let mut forged_ts = child.clone();
        forged_ts.expires_at = "zzzzzzzzzzzzzzzzzzzZ".to_string();
        assert_eq!(
            verify_delegation_chain(&[root.clone(), forged_ts], &empty_revoked, Some("2026-12-10T12:00:00Z"))
                .unwrap_err(),
            "DELEGATION_EXPIRED"
        );
        let mut utf8_ts = child.clone();
        utf8_ts.expires_at = "2026-12-10T15:00:\u{1F600}Z".to_string();
        assert_eq!(
            verify_delegation_chain(&[root.clone(), utf8_ts], &empty_revoked, Some("2026-12-10T12:00:00Z"))
                .unwrap_err(),
            "DELEGATION_EXPIRED"
        );

        // NaN max_spend_usd must fail closed
        let mut nan_spend = child;
        nan_spend.max_spend_usd = f64::NAN;
        assert_eq!(
            verify_delegation_chain(&[root, nan_spend], &empty_revoked, Some("2026-12-10T12:00:00Z"))
                .unwrap_err(),
            "DELEGATION_ATTENUATION_VIOLATION"
        );
    }
}
