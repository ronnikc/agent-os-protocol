// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

//! 2-line drop-in `govern()` facade and single-contract policy evaluator (Phase 44 Sprint 44.0.3).
//!
//! Evaluates `agent-os-govern-policy/v1` identically across TypeScript, Python, Go, and Rust
//! against `spec/conformance/govern-policy-v1.json`.

use serde::{Deserialize, Serialize};

pub const GOVERN_POLICY_SCHEMA_VERSION: &str = "agent-os-govern-policy/v1";
pub const GOVERN_MEDIATION_BOUNDARY: &str = "Mediates wrapped tool calls, MCP traffic, child process OS confinement, and declared approval gates; does not mediate opaque uninstrumented in-memory library internals.";

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct GovernPolicy {
    #[serde(rename = "schemaVersion", default)]
    pub schema_version: Option<String>,
    #[serde(rename = "defaultEffect", default)]
    pub default_effect: Option<String>,
    #[serde(rename = "maxSpendUsd", default)]
    pub max_spend_usd: Option<f64>,
    #[serde(rename = "deniedTools", default)]
    pub denied_tools: Vec<String>,
    #[serde(rename = "allowedTools", default)]
    pub allowed_tools: Vec<String>,
    #[serde(rename = "approvalRequiredTools", default)]
    pub approval_required_tools: Vec<String>,
    #[serde(rename = "deniedResourcePrefixes", default)]
    pub denied_resource_prefixes: Vec<String>,
    #[serde(rename = "allowedResourcePrefixes", default)]
    pub allowed_resource_prefixes: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct GovernPolicyInvocation {
    pub tool: String,
    #[serde(default)]
    pub resource: String,
    #[serde(rename = "spendUsd", default)]
    pub spend_usd: f64,
    #[serde(rename = "cumulativeSpendUsd", default)]
    pub cumulative_spend_usd: f64,
    #[serde(rename = "killSwitchActive", default)]
    pub kill_switch_active: bool,
    #[serde(rename = "hasVerifiedReceipt", default)]
    pub has_verified_receipt: bool,
    #[serde(rename = "receiptApproved", default)]
    pub receipt_approved: bool,
    #[serde(rename = "receiptTermsDigestMatches", default)]
    pub receipt_terms_digest_matches: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct GovernPolicyDecision {
    pub allowed: bool,
    pub code: String,
    pub requires_approval: bool,
    pub reason: String,
    pub mediation_boundary: String,
}

fn matches_pattern(value: &str, pattern: &str) -> bool {
    let p = pattern.trim();
    if p.is_empty() {
        return false;
    }
    if p == "*" {
        return true;
    }
    if let Some(prefix) = p.strip_suffix('*') {
        return value.starts_with(prefix);
    }
    value == p
}

fn matches_any_pattern(value: &str, patterns: &[String]) -> bool {
    patterns.iter().any(|p| matches_pattern(value, p))
}

fn matches_any_prefix(value: &str, prefixes: &[String]) -> bool {
    prefixes.iter().any(|pref| {
        let p = pref.trim();
        !p.is_empty() && value.starts_with(p)
    })
}

fn make_decision(allowed: bool, code: &str, requires_approval: bool, reason: String) -> GovernPolicyDecision {
    GovernPolicyDecision {
        allowed,
        code: code.to_string(),
        requires_approval,
        reason,
        mediation_boundary: GOVERN_MEDIATION_BOUNDARY.to_string(),
    }
}

/// Deterministic evaluator matching `spec/conformance/govern-policy-v1.json` across TS/Python/Go/Rust.
pub fn evaluate_govern_policy(policy: &GovernPolicy, inv: &GovernPolicyInvocation) -> GovernPolicyDecision {
    let tool = inv.tool.trim();
    let resource = inv.resource.trim();

    if inv.kill_switch_active {
        return make_decision(false, "KILL_SWITCH_ACTIVE", false, format!("Kill switch is active; blocked \"{}\".", tool));
    }
    if !inv.spend_usd.is_finite() || inv.spend_usd < 0.0 {
        return make_decision(false, "INVALID_SPEND_AMOUNT", false, format!("Spend amount must be finite and >= 0 (got {}).", inv.spend_usd));
    }
    if let Some(max_spend) = policy.max_spend_usd {
        if max_spend.is_finite() && inv.cumulative_spend_usd + inv.spend_usd > max_spend + 1e-9 {
            return make_decision(
                false,
                "SPEND_CAP_EXCEEDED",
                false,
                format!("Projected spend {:.4} exceeds cap {:.2}.", inv.cumulative_spend_usd + inv.spend_usd, max_spend),
            );
        }
    }
    if matches_any_pattern(tool, &policy.denied_tools) {
        return make_decision(false, "TOOL_DENIED", false, format!("Tool \"{}\" is explicitly denied by policy.", tool));
    }
    if !resource.is_empty() && matches_any_prefix(resource, &policy.denied_resource_prefixes) {
        return make_decision(false, "RESOURCE_DENIED", false, format!("Resource \"{}\" matches a denied prefix.", resource));
    }
    if !policy.allowed_resource_prefixes.is_empty()
        && (resource.is_empty() || !matches_any_prefix(resource, &policy.allowed_resource_prefixes))
    {
        return make_decision(false, "RESOURCE_NOT_ALLOWED", false, format!("Resource \"{}\" is outside allowedResourcePrefixes.", resource));
    }
    let has_allow_list = !policy.allowed_tools.is_empty();
    let tool_allowed = if has_allow_list {
        matches_any_pattern(tool, &policy.allowed_tools)
    } else {
        false
    };
    if has_allow_list && !tool_allowed {
        return make_decision(false, "TOOL_NOT_ALLOWED", false, format!("Tool \"{}\" is not in allowedTools.", tool));
    }
    if matches_any_pattern(tool, &policy.approval_required_tools) {
        if inv.has_verified_receipt {
            if !inv.receipt_approved {
                return make_decision(false, "DECISION_DENIED", true, format!("DecisionReceipt denied \"{}\".", tool));
            }
            if !inv.receipt_terms_digest_matches {
                return make_decision(false, "TERMS_DIGEST_MISMATCH", true, format!("DecisionReceipt terms_digest mismatch for \"{}\".", tool));
            }
            return make_decision(true, "ALLOWED_WITH_RECEIPT", true, format!("Approved by verified DecisionReceipt for \"{}\".", tool));
        }
        return make_decision(false, "APPROVAL_REQUIRED", true, format!("Tool \"{}\" requires a verified DecisionReceipt.", tool));
    }
    if tool_allowed {
        return make_decision(true, "ALLOWED_BY_POLICY", false, format!("Tool \"{}\" permitted by allowlist.", tool));
    }
    if policy.default_effect.as_deref() == Some("allow") {
        return make_decision(true, "ALLOWED_BY_DEFAULT", false, format!("Tool \"{}\" permitted by defaultEffect=allow.", tool));
    }
    make_decision(false, "DEFAULT_DENY", false, format!("Tool \"{}\" denied by fail-closed defaultEffect=deny.", tool))
}

/// 2-line drop-in Rust governance wrapper around any closure or tool function.
pub struct GovernedTool<F> {
    tool_name: String,
    policy: GovernPolicy,
    func: F,
    revoked: bool,
    spent_usd: f64,
}

impl<F> GovernedTool<F> {
    pub fn revoke(&mut self) {
        self.revoked = true;
    }

    pub fn mediation_boundary(&self) -> &'static str {
        GOVERN_MEDIATION_BOUNDARY
    }

    pub fn call<A, R>(
        &mut self,
        args: A,
        resource: &str,
        spend_usd: f64,
        has_verified_receipt: bool,
        receipt_approved: bool,
        receipt_terms_digest_matches: bool,
    ) -> Result<(R, GovernPolicyDecision), GovernPolicyDecision>
    where
        F: FnMut(A) -> R,
    {
        let res = if resource.is_empty() {
            format!("tool:{}", self.tool_name)
        } else {
            resource.to_string()
        };
        let decision = evaluate_govern_policy(
            &self.policy,
            &GovernPolicyInvocation {
                tool: self.tool_name.clone(),
                resource: res,
                spend_usd,
                cumulative_spend_usd: self.spent_usd,
                kill_switch_active: self.revoked,
                has_verified_receipt,
                receipt_approved,
                receipt_terms_digest_matches,
            },
        );
        if !decision.allowed {
            return Err(decision);
        }
        self.spent_usd += spend_usd;
        Ok(((self.func)(args), decision))
    }
}

pub fn govern<F>(tool_name: impl Into<String>, mut policy: GovernPolicy, func: F) -> GovernedTool<F> {
    if policy.default_effect.is_none() {
        policy.default_effect = Some("deny".to_string());
    }
    if policy.max_spend_usd.is_none() {
        policy.max_spend_usd = Some(0.0);
    }
    GovernedTool {
        tool_name: tool_name.into(),
        policy,
        func,
        revoked: false,
        spent_usd: 0.0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    use std::path::PathBuf;

    #[test]
    fn govern_policy_v1_conformance_vectors_exact_parity() {
        let mut path = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        path.push("../../../spec/conformance/govern-policy-v1.json");
        let raw = std::fs::read_to_string(&path).expect("govern-policy-v1.json must exist");
        let doc: Value = serde_json::from_str(&raw).expect("valid vectors json");
        assert_eq!(doc["mediationBoundary"].as_str(), Some(GOVERN_MEDIATION_BOUNDARY));
        let vectors = doc["vectors"].as_array().expect("vectors array");
        assert!(vectors.len() >= 12);
        for v in vectors {
            let id = v["id"].as_str().unwrap_or("");
            let policy: GovernPolicy = serde_json::from_value(v["policy"].clone()).expect("policy");
            let inv: GovernPolicyInvocation = serde_json::from_value(v["invocation"].clone()).expect("invocation");
            let got = evaluate_govern_policy(&policy, &inv);
            let exp = &v["expected"];
            assert_eq!(got.allowed, exp["allowed"].as_bool().unwrap(), "{} allowed mismatch", id);
            assert_eq!(got.code, exp["code"].as_str().unwrap(), "{} code mismatch", id);
            assert_eq!(got.requires_approval, exp["requiresApproval"].as_bool().unwrap(), "{} requiresApproval mismatch", id);
        }
    }

    #[test]
    fn two_line_dropin_govern_and_revoke() {
        let mut calls = 0usize;
        let mut safe_read = govern(
            "read_file",
            GovernPolicy {
                allowed_tools: vec!["read_file".to_string()],
                denied_resource_prefixes: vec![".env".to_string()],
                ..Default::default()
            },
            |p: &str| {
                calls += 1;
                format!("ok:{}", p)
            },
        );
        let (out, dec) = safe_read.call("src/lib.rs", "workspace:src/lib.rs", 0.0, false, false, false).unwrap();
        assert_eq!(out, "ok:src/lib.rs");
        assert!(dec.allowed);
        let err_deny = safe_read.call(".env", ".env", 0.0, false, false, false).unwrap_err();
        assert_eq!(err_deny.code, "RESOURCE_DENIED");
        safe_read.revoke();
        let err_kill = safe_read.call("src/lib.rs", "workspace:src/lib.rs", 0.0, false, false, false).unwrap_err();
        assert_eq!(err_kill.code, "KILL_SWITCH_ACTIVE");
        assert_eq!(calls, 1);
    }
}
