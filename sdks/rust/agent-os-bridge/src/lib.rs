// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

//! Minimal Rust Governance Bridge implementing Agent OS Open Protocol v1.0.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

pub const DECISION_TERMS_DOMAIN_PREFIX: &str = "agent-os-decision-terms-v1:";
pub const DECISION_RECEIPT_DOMAIN_PREFIX: &str = "agent-os-decision-receipt-v1:";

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

/// Computes the Open Protocol v1.0 canonical `DecisionReceipt.payload_digest`.
pub fn compute_receipt_payload_digest(payload: &Value) -> String {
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
    let prefixed = format!(
        "{}{}",
        DECISION_RECEIPT_DOMAIN_PREFIX,
        canonical_json(&Value::Object(normalized))
    );
    sha256_hex(&prefixed)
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
pub struct LocalGovernanceBridge {
    pub lobby_id: String,
    pub agent_id: String,
    pub max_spend_usd: Option<f64>,
    spent_usd: f64,
    refusals: Vec<RefusalRecord>,
}

impl LocalGovernanceBridge {
    pub fn new(lobby_id: impl Into<String>, agent_id: impl Into<String>, max_spend_usd: Option<f64>) -> Self {
        Self {
            lobby_id: lobby_id.into(),
            agent_id: agent_id.into(),
            max_spend_usd,
            spent_usd: 0.0,
            refusals: Vec::new(),
        }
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
        let payload = rec.get("payload").ok_or_else(|| "INVALID_DECISION_RECEIPT".to_string())?;
        let rec_terms = payload
            .get("terms_digest")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if rec_terms.to_lowercase() != terms_digest {
            self.refusals.push(RefusalRecord {
                agent_id: self.agent_id.clone(),
                action: action.to_string(),
                resource: resource.to_string(),
                reason_code: "TERMS_DIGEST_MISMATCH".to_string(),
                reason: "DecisionReceipt terms_digest mismatch.".to_string(),
            });
            return Err("TERMS_DIGEST_MISMATCH".to_string());
        }
        let expected_pd = compute_receipt_payload_digest(payload);
        let actual_pd = rec.get("payload_digest").and_then(|v| v.as_str()).unwrap_or("");
        if actual_pd != expected_pd {
            return Err("PAYLOAD_DIGEST_MISMATCH".to_string());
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
                    if expect_valid {
                        let receipt = &input["receipt"];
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

        let bundle = bridge.export_offline_audit_bundle();
        assert_eq!(bundle.bundle_sha256.len(), 64);
        assert_eq!(bundle.refusals.len(), 2);
    }
}
