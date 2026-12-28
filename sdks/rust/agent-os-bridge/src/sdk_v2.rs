// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

//! Unified SDK v2 Handoff & Delivery Record v1.0 offline cross-org verification
//! (Phase 53 Sprint 53.0.2 / P21).
//!
//! Zero new crate dependencies: reuses `ed25519-dalek`, `sha2`, `hex`, `base64`, `serde`,
//! and `serde_json` to match TypeScript, Python, and Go byte-for-byte across:
//! - `spec/conformance/sdk-v2-handoff-result-v1.json`
//! - `spec/conformance/delivery-record-v1.json`

use crate::{canonical_json, sha256_hex};
use base64::{engine::general_purpose, Engine as _};
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::HashSet;

pub const SDK_V2_HANDOFF_RESULT_SCHEMA: &str = "agent-os/sdk-v2-handoff-result/v1";
pub const DELIVERY_RECORD_SCHEMA_VERSION: &str = "1.0";
pub const DELIVERY_RECORD_DOMAIN_PREFIX: &str = "agent-os-delivery-record-v1:";
pub const DELIVERY_RECORD_ENVELOPE_SCHEMA: &str = "agent-os/delivery-record-envelope/v1";
pub const DELIVERY_RECORD_ENVELOPE_DOMAIN_PREFIX: &str = "agent-os-delivery-record-envelope-v1:";
pub const DELIVERY_DEFAULT_MAX_CHECK_AGE_SECS: i64 = 86_400;
pub const DELIVERY_CLOCK_SKEW_SECS: i64 = 300;

const ED25519_SPKI_PREFIX: [u8; 12] = [
    0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
];

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct SdkV2HandoffRequest {
    #[serde(rename = "projectLocalOnly", default)]
    pub project_local_only: bool,
    #[serde(rename = "sourceRuntimeId", default)]
    pub source_runtime_id: String,
    #[serde(rename = "targetRuntimeId", default)]
    pub target_runtime_id: String,
    #[serde(rename = "targetIsLocalOnly", default)]
    pub target_is_local_only: bool,
    #[serde(rename = "targetSupportsNativeResume", default)]
    pub target_supports_native_resume: bool,
    #[serde(rename = "targetSupportsContextRebuild", default)]
    pub target_supports_context_rebuild: bool,
    #[serde(rename = "hasStructuredContextSummary", default)]
    pub has_structured_context_summary: bool,
    #[serde(rename = "priorSessionId", default)]
    pub prior_session_id: String,
    #[serde(rename = "nativeVendorContinuityClaimed", default)]
    pub native_vendor_continuity_claimed: bool,
    #[serde(rename = "inheritedAuthorityKeys", default)]
    pub inherited_authority_keys: Vec<String>,
    #[serde(rename = "unconfirmedExternalActions", default)]
    pub unconfirmed_external_actions: Vec<String>,
    #[serde(rename = "previewDigest", default)]
    pub preview_digest: String,
    #[serde(rename = "confirmedPreviewDigest", default)]
    pub confirmed_preview_digest: String,
    #[serde(default)]
    pub confirmed: bool,
    #[serde(rename = "billingModeChanged", default)]
    pub billing_mode_changed: bool,
    #[serde(rename = "billingChangeApproved", default)]
    pub billing_change_approved: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SdkV2HandoffDecision {
    pub allowed: bool,
    pub code: String,
    pub negotiated_resume_mode: String,
    pub reason: String,
}

fn is_hex_len(s: &str, len: usize) -> bool {
    s.len() == len && s.bytes().all(|b| b.is_ascii_hexdigit())
}

pub fn negotiate_sdk_v2_resume_mode(req: &SdkV2HandoffRequest) -> String {
    let prior = req.prior_session_id.trim();
    let src = req.source_runtime_id.trim();
    let dst = req.target_runtime_id.trim();
    if !prior.is_empty() && !src.is_empty() && !dst.is_empty() && src == dst && req.target_supports_native_resume {
        return "native_resume".to_string();
    }
    if req.target_supports_context_rebuild && req.has_structured_context_summary {
        return "rebuilt_context".to_string();
    }
    "fresh_start".to_string()
}

pub fn evaluate_sdk_v2_handoff(req: &SdkV2HandoffRequest) -> SdkV2HandoffDecision {
    let mode = negotiate_sdk_v2_resume_mode(req);
    let src = req.source_runtime_id.trim();
    let dst = req.target_runtime_id.trim();
    let make = |allowed: bool, code: &str, reason: &str| SdkV2HandoffDecision {
        allowed,
        code: code.to_string(),
        negotiated_resume_mode: mode.clone(),
        reason: reason.to_string(),
    };

    if src.is_empty() || dst.is_empty() {
        return make(false, "INVALID_HANDOFF_REQUEST", "sourceRuntimeId and targetRuntimeId are required.");
    }
    if req.project_local_only && !req.target_is_local_only {
        return make(false, "LOCAL_ONLY_CLOUD_EXPORT_BLOCKED", "local_only Project refuses cloud handoff.");
    }
    if !req.inherited_authority_keys.is_empty() {
        return make(false, "AMBIENT_AUTHORITY_INHERITANCE_BLOCKED", "Handoff cannot inherit ambient authority keys.");
    }
    if !req.unconfirmed_external_actions.is_empty() {
        return make(false, "RECONCILIATION_REQUIRED_BEFORE_HANDOFF", "Unconfirmed external actions must be reconciled first.");
    }
    if req.native_vendor_continuity_claimed && mode != "native_resume" {
        return make(false, "FALSE_NATIVE_CONTINUITY_CLAIM", "Cannot claim native continuity when negotiated mode is not native_resume.");
    }
    let preview = req.preview_digest.trim();
    if !req.confirmed || !is_hex_len(preview, 64) {
        return make(false, "HANDOFF_APPROVAL_REQUIRED", "Explicit confirmation and 64-hex previewDigest are required.");
    }
    if !req.confirmed_preview_digest.trim().eq_ignore_ascii_case(preview) {
        return make(false, "HANDOFF_PREVIEW_DRIFT", "confirmedPreviewDigest does not match current previewDigest.");
    }
    if req.billing_mode_changed && !req.billing_change_approved {
        return make(false, "BILLING_SWITCH_APPROVAL_REQUIRED", "Billing mode switch requires explicit billingChangeApproved=true.");
    }
    make(true, "HANDOFF_ALLOWED", "Handoff authorized.")
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DeliveryFourVerdicts {
    pub integrity: String,
    pub coverage: String,
    pub freshness: String,
    pub reproduction: String,
}

#[derive(Debug, Clone, Default)]
pub struct CrossOrgDeliveryVerifyOptions {
    pub trusted_public_keys: Vec<String>,
    pub now_iso: String,
    pub max_check_age_secs: i64,
    pub reproduced_artifact_sha256: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CrossOrgDeliveryVerificationResult {
    pub overall_acceptable: bool,
    pub verdicts: DeliveryFourVerdicts,
    pub reason_codes: Vec<String>,
    pub errors: Vec<String>,
    pub requires_live_lookup: Vec<String>,
    pub trusted_signer_id: Option<String>,
    pub executed_bundled_code: bool,
    pub made_network_calls: bool,
}

fn push_unique(list: &mut Vec<String>, code: &str) {
    if !list.iter().any(|x| x == code) {
        list.push(code.to_string());
    }
}

fn normalize_ed25519_pubkey_hex(raw_key: &str) -> Option<String> {
    let trimmed = raw_key.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.contains("BEGIN PUBLIC KEY") {
        let b64: String = trimmed
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty() && !l.starts_with("-----"))
            .collect();
        let der = general_purpose::STANDARD.decode(b64).ok()?;
        if der.len() == 44 && der[..12] == ED25519_SPKI_PREFIX {
            return Some(hex::encode(&der[12..]));
        }
        return None;
    }
    let hex_cand = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
        .unwrap_or(trimmed);
    if is_hex_len(hex_cand, 64) {
        return Some(hex_cand.to_ascii_lowercase());
    }
    let raw = general_purpose::URL_SAFE_NO_PAD
        .decode(trimmed)
        .or_else(|_| general_purpose::URL_SAFE.decode(trimmed))
        .or_else(|_| general_purpose::STANDARD.decode(trimmed))
        .ok()?;
    if raw.len() == 32 {
        return Some(hex::encode(&raw));
    }
    if raw.len() == 44 && raw[..12] == ED25519_SPKI_PREFIX {
        return Some(hex::encode(&raw[12..]));
    }
    None
}

fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = month as u64;
    let d = day as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + (doe as i64) - 719_468
}

/// Parses ISO-8601 UTC timestamps (`YYYY-MM-DDTHH:MM:SSZ` or `+00:00`, optional `.sss`) into epoch seconds.
pub fn parse_iso8601_utc_secs(raw: &str) -> Option<i64> {
    let s = raw.trim();
    let core = s
        .strip_suffix('Z')
        .or_else(|| s.strip_suffix("+00:00"))?;
    let (main_part, fraction) = core.split_once('.').unwrap_or((core, "0"));
    if main_part.len() != 19 || fraction.is_empty() || !fraction.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let mut parts = main_part.split('T');
    let date_part = parts.next()?;
    let time_part = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    let d: Vec<&str> = date_part.split('-').collect();
    let t: Vec<&str> = time_part.split(':').collect();
    if d.len() != 3 || t.len() != 3 {
        return None;
    }
    if d[0].len() != 4 || d[1..].iter().chain(t.iter()).any(|part| part.len() != 2)
        || !d.iter().chain(t.iter()).all(|part| part.bytes().all(|b| b.is_ascii_digit())) {
        return None;
    }
    let year: i64 = d[0].parse().ok()?;
    let month: u32 = d[1].parse().ok()?;
    let day: u32 = d[2].parse().ok()?;
    let hour: i64 = t[0].parse().ok()?;
    let min: i64 = t[1].parse().ok()?;
    let sec: i64 = t[2].parse().ok()?;
    let max_day = match month {
        2 if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    };
    if !(1..=12).contains(&month)
        || !(1..=max_day).contains(&day)
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&min)
        || !(0..=59).contains(&sec)
    {
        return None;
    }
    let days = days_from_civil(year, month, day);
    Some(days * 86_400 + hour * 3_600 + min * 60 + sec)
}

fn is_forbidden_key(k: &str) -> bool {
    let l = k.to_ascii_lowercase();
    const NEEDLES: [&str; 14] = [
        "api_key",
        "apikey",
        "api-key",
        "secret",
        "password",
        "passwd",
        "private_key",
        "access_token",
        "refresh_token",
        "bearer",
        "credential",
        "signing_key",
        "authorization",
        "mnemonic",
    ];
    NEEDLES.iter().any(|n| l.contains(n)) || l.contains("wallet_seed") || l == "vault"
}

fn has_secret_value(s: &str) -> bool {
    s.contains("PRIVATE KEY-----")
        || s.contains("sk-ant-")
        || s.contains("ghp_")
        || s.contains("gho_")
        || s.contains("ghu_")
        || s.contains("ghs_")
        || s.contains("AKIA")
        || s.contains("AIza")
        || s.to_ascii_lowercase().contains("bearer ")
        || s.split(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '-')
            .any(|tok| tok.starts_with("sk-") && tok.len() >= 19)
}

fn detect_secrets(val: &Value, found: &mut bool) {
    if *found {
        return;
    }
    match val {
        Value::String(s) => {
            if has_secret_value(s) {
                *found = true;
            }
        }
        Value::Array(arr) => {
            for item in arr {
                detect_secrets(item, found);
            }
        }
        Value::Object(map) => {
            for (k, v) in map {
                if is_forbidden_key(k) {
                    *found = true;
                    return;
                }
                detect_secrets(v, found);
            }
        }
        _ => {}
    }
}

fn is_authoritative_check(prov: &str) -> bool {
    prov == "aos_verified" || prov == "ci_observed" || prov == "independent_reproduction"
}

/// Strictly offline Delivery Record v1.0 cross-organization verifier emitting 4 separate verdicts.
pub fn verify_delivery_record_cross_org(
    envelope: &Value,
    opts: &CrossOrgDeliveryVerifyOptions,
) -> CrossOrgDeliveryVerificationResult {
    let live_lookup = vec![
        "signer_revocation_status".to_string(),
        "current_repository_permissions".to_string(),
        "latest_ci_head_status".to_string(),
    ];
    let mut reason_codes: Vec<String> = Vec::new();
    let mut errors: Vec<String> = Vec::new();

    let fail_invalid = |code: &str, msg: &str| CrossOrgDeliveryVerificationResult {
        overall_acceptable: false,
        verdicts: DeliveryFourVerdicts {
            integrity: "invalid".to_string(),
            coverage: "invalid".to_string(),
            freshness: "stale".to_string(),
            reproduction: "not_reproducible".to_string(),
        },
        reason_codes: vec![code.to_string()],
        errors: vec![msg.to_string()],
        requires_live_lookup: live_lookup.clone(),
        trusted_signer_id: None,
        executed_bundled_code: false,
        made_network_calls: false,
    };

    let env_obj = match envelope.as_object() {
        Some(o) => o,
        None => return fail_invalid("DELIVERY_INVALID_ENVELOPE", "Delivery envelope must be a JSON object."),
    };
    if env_obj.get("envelope_schema").and_then(Value::as_str) != Some(DELIVERY_RECORD_ENVELOPE_SCHEMA) {
        return fail_invalid("DELIVERY_INVALID_ENVELOPE", "Unsupported envelope_schema.");
    }
    let record_val = match env_obj.get("record") {
        Some(v) if v.is_object() => v,
        _ => return fail_invalid("DELIVERY_INVALID_ENVELOPE", "Missing record object."),
    };
    let record = record_val.as_object().unwrap();
    if record.get("schema_version").and_then(Value::as_str) != Some(DELIVERY_RECORD_SCHEMA_VERSION) {
        return fail_invalid("DELIVERY_INVALID_ENVELOPE", "Unsupported record.schema_version.");
    }

    if let Some(m) = env_obj.get("redaction_manifest").filter(|v| !v.is_null()) {
        let present = |obj: &Value, k: &str| obj.get(k).and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty());
        let digest = |obj: &Value, k: &str| obj.get(k).and_then(Value::as_str).is_some_and(|s| is_hex_len(s, 64));
        let valid = m["redaction_schema"] == "agent-os/delivery-redaction-manifest/v1"
            && present(m, "recipient_scope") && present(m, "exported_by") && present(m, "exported_at")
            && digest(m, "source_record_sha256")
            && m.get("omissions").and_then(Value::as_array).is_some_and(|items| {
                !items.is_empty() && items.iter().all(|item| {
                    present(item, "field_path") && present(item, "reason") && digest(item, "omitted_sha256")
                        && item.get("is_required_evidence").is_some_and(Value::is_boolean)
                })
            });
        if !valid {
            return fail_invalid("DELIVERY_INVALID_ENVELOPE", "Invalid redaction manifest.");
        }
    }

    // 1. INTEGRITY
    let mut integrity = "verified".to_string();
    let mut trusted_signer_id: Option<String> = None;

    let mut leaked = false;
    detect_secrets(envelope, &mut leaked);
    if leaked {
        integrity = "invalid".to_string();
        push_unique(&mut reason_codes, "DELIVERY_SECRET_LEAK_DETECTED");
        errors.push("Secret material detected in Delivery Record envelope.".to_string());
    }

    let mut rec_body = Map::new();
    for (k, v) in record {
        if k != "record_sha256" {
            rec_body.insert(k.clone(), v.clone());
        }
    }
    let expected_rec_sha = sha256_hex(&format!(
        "{}{}",
        DELIVERY_RECORD_DOMAIN_PREFIX,
        canonical_json(&Value::Object(rec_body))
    ));
    let claimed_rec_sha = record.get("record_sha256").and_then(Value::as_str).unwrap_or("");
    if claimed_rec_sha != expected_rec_sha {
        integrity = "tampered".to_string();
        push_unique(&mut reason_codes, "DELIVERY_RECORD_TAMPERED");
        errors.push("record.record_sha256 mismatch.".to_string());
    }

    let mut env_body = Map::new();
    env_body.insert("envelope_schema".to_string(), Value::String(DELIVERY_RECORD_ENVELOPE_SCHEMA.to_string()));
    env_body.insert("record".to_string(), record_val.clone());
    env_body.insert(
        "redaction_manifest".to_string(),
        env_obj.get("redaction_manifest").cloned().unwrap_or(Value::Null),
    );
    env_body.insert(
        "reproduction_spec".to_string(),
        env_obj.get("reproduction_spec").cloned().unwrap_or(Value::Null),
    );
    let signing_input = format!(
        "{}{}",
        DELIVERY_RECORD_ENVELOPE_DOMAIN_PREFIX,
        canonical_json(&Value::Object(env_body))
    );
    let expected_env_digest = sha256_hex(&signing_input);
    let claimed_env_digest = env_obj.get("envelope_digest").and_then(Value::as_str).unwrap_or("");
    if claimed_env_digest != expected_env_digest {
        integrity = "tampered".to_string();
        push_unique(&mut reason_codes, "DELIVERY_RECORD_TAMPERED");
        errors.push("envelope_digest mismatch.".to_string());
    }

    let signer_opt = env_obj.get("signer").and_then(Value::as_object);
    let sig_str = env_obj.get("signature").and_then(Value::as_str).unwrap_or("").trim();
    match signer_opt {
        Some(signer)
            if signer.get("scheme").and_then(Value::as_str) == Some("ed25519")
                && signer.get("public_key").and_then(Value::as_str).is_some()
                && !sig_str.is_empty() =>
        {
            let pub_str = signer.get("public_key").and_then(Value::as_str).unwrap();
            let signer_hex = normalize_ed25519_pubkey_hex(pub_str);
            if signer_hex.is_none() || !is_hex_len(sig_str, 128) {
                integrity = "tampered".to_string();
                push_unique(&mut reason_codes, "DELIVERY_SIGNATURE_INVALID");
                errors.push("Malformed Ed25519 key or signature.".to_string());
            } else {
                let s_hex = signer_hex.unwrap();
                let pub_raw = hex::decode(&s_hex).unwrap_or_default();
                let sig_raw = hex::decode(sig_str).unwrap_or_default();
                let verified_math = (|| -> bool {
                    let pub_arr: [u8; 32] = match pub_raw.try_into() {
                        Ok(a) => a,
                        Err(_) => return false,
                    };
                    let vk = match VerifyingKey::from_bytes(&pub_arr) {
                        Ok(k) => k,
                        Err(_) => return false,
                    };
                    let sig = match Signature::from_slice(&sig_raw) {
                        Ok(s) => s,
                        Err(_) => return false,
                    };
                    vk.verify(signing_input.as_bytes(), &sig).is_ok()
                })();

                if !verified_math {
                    integrity = "tampered".to_string();
                    push_unique(&mut reason_codes, "DELIVERY_SIGNATURE_INVALID");
                    errors.push("Ed25519 signature verification failed.".to_string());
                } else {
                    let pinned: HashSet<String> = opts
                        .trusted_public_keys
                        .iter()
                        .filter_map(|k| normalize_ed25519_pubkey_hex(k))
                        .collect();
                    if !pinned.contains(&s_hex) {
                        if integrity == "verified" {
                            integrity = "untrusted".to_string();
                        }
                        push_unique(&mut reason_codes, "DELIVERY_SIGNER_UNTRUSTED");
                        errors.push("Signer public key is not pinned.".to_string());
                    } else {
                        if integrity == "verified" {
                            trusted_signer_id = Some(s_hex);
                        }
                    }
                }
            }
        }
        _ => {
            integrity = "invalid".to_string();
            push_unique(&mut reason_codes, "DELIVERY_SIGNATURE_INVALID");
            errors.push("Missing signer metadata or signature.".to_string());
        }
    }

    // 2. COVERAGE
    let mut coverage = "complete".to_string();
    if let Some(actors) = record.get("actors").and_then(Value::as_object) {
        let wa = actors
            .get("worker")
            .and_then(|w| w.get("agent_id"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let ra = actors
            .get("reviewer")
            .and_then(|r| r.get("agent_id"))
            .and_then(Value::as_str)
            .unwrap_or("");
        if !wa.is_empty() && wa == ra {
            coverage = "invalid".to_string();
            push_unique(&mut reason_codes, "DELIVERY_SELF_REVIEW_FORBIDDEN");
            errors.push("Worker and reviewer identities must be distinct.".to_string());
        }
    }

    let tested_tree = record
        .get("changes")
        .and_then(|c| c.get("tested_tree_sha256"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let reviewed_sel = record
        .get("changes")
        .and_then(|c| c.get("reviewed_selection_digest"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if tested_tree.is_empty() || reviewed_sel.is_empty() || tested_tree != reviewed_sel {
        if coverage == "complete" {
            coverage = "invalid".to_string();
        }
        push_unique(&mut reason_codes, "DELIVERY_SELECTION_DIGEST_MISMATCH");
        errors.push("reviewed_selection_digest mismatch.".to_string());
    }

    let required_checks: Vec<String> = record
        .get("agreement")
        .and_then(|a| a.get("acceptance_checks"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default();
    let req_set: HashSet<&str> = required_checks.iter().map(String::as_str).collect();

    let mut withheld_required = 0usize;
    if let Some(omissions) = env_obj
        .get("redaction_manifest")
        .and_then(|m| m.get("omissions"))
        .and_then(Value::as_array)
    {
        for om in omissions {
            let is_req = om.get("is_required_evidence").and_then(Value::as_bool).unwrap_or(false);
            let fp = om.get("field_path").and_then(Value::as_str).unwrap_or("");
            if is_req || fp.starts_with("changes.tested_tree_sha256") || fp.starts_with("agreement.input_digest") {
                withheld_required += 1;
            } else if let Some(inner) = fp.strip_prefix("checks[").and_then(|s| s.strip_suffix(']')) {
                if req_set.contains(inner) {
                    withheld_required += 1;
                }
            }
        }
    }
    if withheld_required > 0 {
        if coverage == "complete" {
            coverage = "incomplete_omissions".to_string();
        }
        push_unique(&mut reason_codes, "DELIVERY_EVIDENCE_WITHHELD");
        errors.push("Redacted export withheld required evidence.".to_string());
    }

    let mut auth_passing: Vec<&Map<String, Value>> = Vec::new();
    let mut worker_only = 0usize;
    if let Some(checks) = record.get("checks").and_then(Value::as_array) {
        for item in checks {
            if let Some(chk) = item.as_object() {
                let prov = chk.get("provenance").and_then(Value::as_str).unwrap_or("");
                let verd = chk.get("verdict").and_then(Value::as_str).unwrap_or("");
                if is_authoritative_check(prov) {
                    if verd == "passed" {
                        auth_passing.push(chk);
                    }
                } else {
                    worker_only += 1;
                }
            }
        }
    }

    let missing_req = required_checks
        .iter()
        .filter(|rc| {
            !auth_passing.iter().any(|c| {
                c.get("check_id").and_then(Value::as_str) == Some(rc.as_str())
                    || c.get("name").and_then(Value::as_str) == Some(rc.as_str())
            })
        })
        .count();

    if auth_passing.is_empty() {
        if coverage == "complete" {
            coverage = if withheld_required > 0 {
                "incomplete_omissions".to_string()
            } else {
                "missing_required_checks".to_string()
            };
        }
        push_unique(
            &mut reason_codes,
            if worker_only > 0 {
                "DELIVERY_WORKER_ONLY_CHECKS"
            } else {
                "DELIVERY_MISSING_REQUIRED_CHECK"
            },
        );
        errors.push("No passing authoritative checks present.".to_string());
    } else if missing_req > 0 {
        if coverage == "complete" {
            coverage = "missing_required_checks".to_string();
        }
        push_unique(&mut reason_codes, "DELIVERY_MISSING_REQUIRED_CHECK");
        errors.push("Missing required authoritative check(s).".to_string());
    }

    // 3. FRESHNESS
    let mut freshness = "fresh".to_string();
    let Some(now_secs) = parse_iso8601_utc_secs(&opts.now_iso) else {
        return fail_invalid("DELIVERY_INVALID_ENVELOPE", "Invalid verification timestamp.");
    };
    let max_age = if opts.max_check_age_secs > 0 {
        opts.max_check_age_secs
    } else {
        DELIVERY_DEFAULT_MAX_CHECK_AGE_SECS
    };

    if let Some(exp_str) = record
        .get("agreement")
        .and_then(|a| a.get("expires_at"))
        .filter(|v| !v.is_null())
        .map(|v| v.as_str().unwrap_or(""))
    {
        match parse_iso8601_utc_secs(exp_str) {
            Some(exp_secs) if exp_secs > now_secs => {}
            _ => {
                freshness = "stale".to_string();
                push_unique(&mut reason_codes, "DELIVERY_EXPIRED");
                errors.push("Delivery agreement expired.".to_string());
            }
        }
    }

    for chk in &auth_passing {
        let obs_str = chk.get("observed_at").and_then(Value::as_str).unwrap_or("");
        match parse_iso8601_utc_secs(obs_str) {
            Some(obs_secs) => {
                let age = now_secs - obs_secs;
                if age > max_age || age < -DELIVERY_CLOCK_SKEW_SECS {
                    freshness = "stale".to_string();
                    push_unique(&mut reason_codes, "DELIVERY_CHECK_STALE");
                    errors.push("Check observation timestamp is stale.".to_string());
                }
            }
            None => {
                freshness = "stale".to_string();
                push_unique(&mut reason_codes, "DELIVERY_CHECK_STALE");
                errors.push("Invalid check observed_at.".to_string());
            }
        }
    }

    if let Some(open_items) = record.get("open_items").and_then(Value::as_array) {
        if open_items
            .iter()
            .any(|i| i.get("kind").and_then(Value::as_str) == Some("stale_check"))
        {
            freshness = "stale".to_string();
            push_unique(&mut reason_codes, "DELIVERY_CHECK_STALE");
        }
    }

    // 4. REPRODUCTION
    let mut reproduction = "not_reproducible".to_string();
    let input_digest = record
        .get("agreement")
        .and_then(|a| a.get("input_digest"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let actors = record.get("actors");
    let attempt = actors.and_then(|a| a.get("attempt_id")).and_then(Value::as_str);
    let checks = record.get("checks").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    let mut seen = HashSet::new();
    let identities = ["worker", "reviewer"].iter().all(|role| {
        actors.and_then(|a| a.get(*role)).and_then(|a| a.get("agent_id"))
            .and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty())
    });
    if !identities || req_set.is_empty() || req_set.len() != required_checks.len()
        || !checks.iter().all(|c| c.get("check_id").and_then(Value::as_str)
            .is_some_and(|id| !id.is_empty() && seen.insert(id)))
        || required_checks.iter().any(|req| checks.iter().filter(|c| {
            ["check_id", "name"].iter().any(|k| c.get(*k).and_then(Value::as_str) == Some(req.as_str()))
        }).count() > 1)
        || auth_passing.iter().any(|c| {
            attempt.unwrap_or("").is_empty() || c.get("attempt_id").and_then(Value::as_str) != attempt
                || !is_hex_len(c.get("evidence_digest").and_then(Value::as_str).unwrap_or(""), 64)
        })
    {
        coverage = "invalid".to_string();
        push_unique(&mut reason_codes, "DELIVERY_INVALID_EVIDENCE");
    }
    let bound = env_obj.get("reproduction_spec").is_some_and(|spec| {
        spec.get("input_digest").and_then(Value::as_str) == Some(input_digest)
            && spec.get("instructions").and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty())
            && spec.pointer("/artifact_digests/tested_tree_sha256").and_then(Value::as_str) == Some(tested_tree)
            && spec.pointer("/artifact_digests/reviewed_selection_digest").and_then(Value::as_str) == Some(reviewed_sel)
            && spec.get("reproducible_checks").and_then(Value::as_array).is_some_and(|listed| {
                listed.len() == auth_passing.len() && auth_passing.iter().all(|c| {
                    c.get("check_id").is_some_and(|id| listed.contains(id))
                })
            })
    });
    if !bound || !is_hex_len(input_digest, 64) || !is_hex_len(tested_tree, 64) {
        push_unique(&mut reason_codes, "DELIVERY_REPRODUCTION_SPEC_INVALID");
    }
    if bound && is_hex_len(input_digest, 64)
        && is_hex_len(tested_tree, 64)
        && !auth_passing.is_empty()
        && withheld_required == 0
    {
        reproduction = "reproducible".to_string();
        if let Some(ref supplied) = opts.reproduced_artifact_sha256 {
            let trimmed = supplied.trim();
            if !trimmed.is_empty() {
                if trimmed.eq_ignore_ascii_case(tested_tree) {
                    reproduction = "verified_reproduced".to_string();
                } else {
                    reproduction = "reproduction_mismatch".to_string();
                    push_unique(&mut reason_codes, "DELIVERY_REPRODUCTION_MISMATCH");
                    errors.push("Reproduced artifact digest mismatch.".to_string());
                }
            }
        }
    }

    let overall_acceptable = integrity == "verified"
        && coverage == "complete"
        && freshness == "fresh"
        && reproduction != "reproduction_mismatch"
        && reproduction != "not_reproducible";

    CrossOrgDeliveryVerificationResult {
        overall_acceptable,
        verdicts: DeliveryFourVerdicts {
            integrity,
            coverage,
            freshness,
            reproduction,
        },
        reason_codes,
        errors,
        requires_live_lookup: live_lookup,
        trusted_signer_id,
        executed_bundled_code: false,
        made_network_calls: false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn sdk_v2_handoff_conformance_vectors_exact_parity() {
        let mut path = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        path.push("../../../spec/conformance/sdk-v2-handoff-result-v1.json");
        let raw = std::fs::read_to_string(&path).expect("sdk-v2-handoff-result-v1.json must exist");
        let doc: Value = serde_json::from_str(&raw).expect("valid handoff vectors json");
        assert_eq!(doc["schemaVersion"].as_str(), Some(SDK_V2_HANDOFF_RESULT_SCHEMA));
        let vectors = doc["vectors"].as_array().expect("vectors array");
        assert!(vectors.len() >= 10, "expected >= 10 handoff vectors");
        for v in vectors {
            let id = v["id"].as_str().unwrap_or("");
            let req: SdkV2HandoffRequest = serde_json::from_value(v["request"].clone()).expect("request");
            let got = evaluate_sdk_v2_handoff(&req);
            let exp = &v["expected"];
            assert_eq!(got.allowed, exp["allowed"].as_bool().unwrap(), "{} allowed mismatch", id);
            assert_eq!(got.code, exp["code"].as_str().unwrap(), "{} code mismatch", id);
            assert_eq!(
                got.negotiated_resume_mode,
                exp["negotiatedResumeMode"].as_str().unwrap(),
                "{} mode mismatch",
                id
            );
        }
    }

    #[test]
    fn delivery_record_v1_conformance_vectors_exact_parity() {
        let mut path = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        path.push("../../../spec/conformance/delivery-record-v1.json");
        let raw = std::fs::read_to_string(&path).expect("delivery-record-v1.json must exist");
        let doc: Value = serde_json::from_str(&raw).expect("valid delivery vectors json");
        let vectors = doc["vectors"].as_array().expect("vectors array");
        assert!(vectors.len() >= 10, "expected >= 10 delivery vectors");
        for v in vectors {
            let id = v["id"].as_str().unwrap_or("");
            let trusted_keys: Vec<String> = v["trustedPublicKeys"]
                .as_array()
                .unwrap()
                .iter()
                .map(|k| k.as_str().unwrap().to_string())
                .collect();
            let opts = CrossOrgDeliveryVerifyOptions {
                trusted_public_keys: trusted_keys,
                now_iso: v["now"].as_str().unwrap().to_string(),
                max_check_age_secs: v["maxCheckAgeSeconds"].as_i64().unwrap_or(DELIVERY_DEFAULT_MAX_CHECK_AGE_SECS),
                reproduced_artifact_sha256: v.get("reproducedArtifactSha256").and_then(Value::as_str).map(ToString::to_string),
            };
            let got = verify_delivery_record_cross_org(&v["envelope"], &opts);
            let exp = &v["expected"];
            assert_eq!(
                got.overall_acceptable,
                exp["overall_acceptable"].as_bool().unwrap(),
                "{} overall mismatch (codes={:?})",
                id,
                got.reason_codes
            );
            assert_eq!(got.verdicts.integrity, exp["verdicts"]["integrity"].as_str().unwrap(), "{} integrity", id);
            assert_eq!(got.verdicts.coverage, exp["verdicts"]["coverage"].as_str().unwrap(), "{} coverage", id);
            assert_eq!(got.verdicts.freshness, exp["verdicts"]["freshness"].as_str().unwrap(), "{} freshness", id);
            assert_eq!(got.verdicts.reproduction, exp["verdicts"]["reproduction"].as_str().unwrap(), "{} reproduction", id);
            for code in exp["required_reason_codes"].as_array().unwrap() {
                let c = code.as_str().unwrap();
                assert!(
                    got.reason_codes.iter().any(|x| x == c),
                    "{} missing reason code {} (got {:?})",
                    id,
                    c,
                    got.reason_codes
                );
            }
        }
    }

    #[test]
    fn formal_kernel_v11_traces_replay_rust() {
        use crate::govern::GovernBudgetLedger;
        use std::sync::Arc;
        let mut path = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        path.push("../../../spec/formal/policy-kernel-v1.1-traces.json");
        let raw = std::fs::read_to_string(&path).expect("policy-kernel-v1.1-traces.json must exist");
        let doc: Value = serde_json::from_str(&raw).expect("valid formal traces json");
        assert_eq!(doc["modelProofDoesNotReplaceRuntimeChecks"].as_bool(), Some(true));

        let traces = doc["budgetTraces"].as_array().unwrap();
        assert_eq!(traces.len(), 3);
        for trace in traces {
            let shared = GovernBudgetLedger::new(trace["capMicroUsd"].as_f64().unwrap() / 1e6, "shared").unwrap();
            let steps = trace["steps"].as_array().unwrap();
            let races = steps.iter().filter(|s| s["op"] == "race_reserve").count();
            let start = Arc::new(std::sync::Barrier::new(races + 1));
            let mut workers = Vec::new();
            for step in steps {
                let id = step["operationId"].as_str().unwrap().to_string();
                let op = step["op"].as_str().unwrap();
                let amount = step["microUsd"].as_i64().unwrap_or_default();
                if op == "race_reserve" {
                    let ledger = Arc::clone(&shared);
                    let barrier = Arc::clone(&start);
                    workers.push(std::thread::spawn(move || {
                        barrier.wait();
                        let mut guard = ledger.lock().unwrap();
                        guard.reserve_operation(&id, amount)
                    }));
                    continue;
                }
                let mut ledger = shared.lock().unwrap();
                let result = if op == "reserve" {
                    ledger.reserve_operation(&id, amount)
                } else {
                    ledger.resolve_operation(&id, op)
                };
                assert_eq!(Some(result.is_ok()), step["expectOk"].as_bool());
                if let Err(code) = result {
                    assert_eq!(Some(code), step["expectCode"].as_str());
                }
            }
            start.wait();
            let mut wins = 0;
            let mut losses = 0;
            for worker in workers {
                match worker.join().unwrap() {
                    Ok(()) => wins += 1,
                    Err("budget_exceeded") => losses += 1,
                    Err(err) => panic!("unexpected outcome: {}", err),
                }
            }
            assert_eq!(wins, trace["expectRaceWinners"].as_u64().unwrap_or(0));
            assert_eq!(losses, trace["expectRaceBudgetExceeded"].as_u64().unwrap_or(0));
            assert_eq!(shared.lock().unwrap().committed_micros(), trace["expectFinalCommittedMicroUsd"].as_i64().unwrap());
        }
    }
}
