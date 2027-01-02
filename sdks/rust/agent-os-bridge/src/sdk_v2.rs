// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

//! Unified SDK v2 Handoff & Delivery Record v1.0 / v1.1 offline cross-org verification
//! (Phase 53 Sprint 53.0.2 / P21; Phase 61 Sprint 61.0.1 / V9-20).
//!
//! Zero new crate dependencies: reuses `ed25519-dalek`, `sha2`, `hex`, `base64`, `serde`,
//! and `serde_json` to match TypeScript, Python, Go, and Browser `/verify/` byte-for-byte across:
//! - `spec/conformance/sdk-v2-handoff-result-v1.json`
//! - `spec/conformance/delivery-record-v1.json`
//! - `spec/conformance/delivery-record-v1.1.json`

use crate::{canonical_json, sha256_hex};
use base64::{engine::general_purpose, Engine as _};
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};

pub const SDK_V2_HANDOFF_RESULT_SCHEMA: &str = "agent-os/sdk-v2-handoff-result/v1";
pub const DELIVERY_RECORD_SCHEMA_VERSION: &str = "1.0";
pub const DELIVERY_RECORD_V1_1_SCHEMA_VERSION: &str = "1.1";
pub const DELIVERY_RECORD_DOMAIN_PREFIX: &str = "agent-os-delivery-record-v1:";
pub const DELIVERY_RECORD_V1_1_DOMAIN_PREFIX: &str = "agent-os-delivery-record-v1.1:";
pub const DELIVERY_RECORD_ENVELOPE_SCHEMA: &str = "agent-os/delivery-record-envelope/v1";
pub const DELIVERY_RECORD_V1_1_ENVELOPE_SCHEMA: &str = "agent-os/delivery-record-envelope/v1.1";
pub const DELIVERY_RECORD_ENVELOPE_DOMAIN_PREFIX: &str = "agent-os-delivery-record-envelope-v1:";
pub const DELIVERY_RECORD_V1_1_ENVELOPE_DOMAIN_PREFIX: &str = "agent-os-delivery-record-envelope-v1.1:";
pub const DELIVERY_REDACTION_MANIFEST_V1_SCHEMA: &str = "agent-os/delivery-redaction-manifest/v1";
pub const DELIVERY_REDACTION_MANIFEST_V1_1_SCHEMA: &str = "agent-os/delivery-redaction-manifest/v1.1";
pub const DELIVERY_VOTE_V1_1_DOMAIN_PREFIX: &str = "agent-os-delivery-vote-v1.1:";
pub const DELIVERY_DEFAULT_MAX_CHECK_AGE_SECS: i64 = 86_400;
pub const DELIVERY_CLOCK_SKEW_SECS: i64 = 300;
pub const DELIVERY_V1_1_MAX_ENVELOPE_BYTES: usize = 1_048_576;
pub const DELIVERY_V1_1_MAX_NESTING_DEPTH: usize = 32;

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

fn verify_ed25519_hex(pub_hex: &str, sig_hex: &str, message: &[u8]) -> bool {
    if !is_hex_len(pub_hex, 64) || !is_hex_len(sig_hex, 128) {
        return false;
    }
    let pub_raw = match hex::decode(pub_hex) {
        Ok(b) => b,
        Err(_) => return false,
    };
    let sig_raw = match hex::decode(sig_hex) {
        Ok(b) => b,
        Err(_) => return false,
    };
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
    vk.verify(message, &sig).is_ok()
}

fn is_non_neg_finite_num(v: &Value) -> bool {
    v.as_f64().is_some_and(|n| n.is_finite() && n >= 0.0)
}

fn is_v11_ext_name(s: &str) -> bool {
    matches!(
        s,
        "actor_migrations" | "swarm_protocol_consensus" | "local_compositor_provenance"
    )
}

fn is_v11_protocol_kind(s: &str) -> bool {
    matches!(
        s,
        "hierarchical" | "peer_to_peer" | "adversarial_debate" | "self_organizing"
    )
}

fn is_v11_outcome(s: &str) -> bool {
    matches!(s, "decided" | "tie" | "no_quorum" | "timeout" | "dissent")
}

fn is_v11_engine_family(s: &str) -> bool {
    matches!(
        s,
        "ollama" | "lmstudio" | "llamacpp" | "vllm" | "sglang" | "mlx" | "unsloth"
    )
}

fn check_closed_keys_rust(obj: &Map<String, Value>, allowed: &[&str], label: &str) -> Option<String> {
    for k in obj.keys() {
        if !allowed.iter().any(|a| *a == k.as_str()) {
            return Some(format!("Unknown field \"{}\" on {}.", k, label));
        }
    }
    None
}

const V11_ENVELOPE_KEYS: &[&str] = &[
    "envelope_schema", "record", "redaction_manifest", "reproduction_spec",
    "signer", "envelope_digest", "signature",
];
const V11_SIGNER_KEYS: &[&str] = &["scheme", "id", "public_key"];
const V11_REDACTION_MANIFEST_KEYS: &[&str] = &[
    "redaction_schema", "source_record_sha256", "recipient_scope",
    "exported_by", "exported_at", "omissions",
];
const V11_OMISSION_KEYS: &[&str] = &["field_path", "omitted_sha256", "reason", "is_required_evidence"];
const V11_REPRODUCTION_SPEC_KEYS: &[&str] = &[
    "input_digest", "artifact_digests", "reproducible_checks", "instructions",
];
const V11_RECORD_KEYS: &[&str] = &[
    "schema_version", "delivery_record_id", "created_at", "agreement", "actors", "changes",
    "checks", "cost_breakdown", "open_items", "linked_audit_bundle_sha256",
    "linked_attestation_digest", "record_sha256",
    "actor_migrations", "swarm_protocol_consensus", "local_compositor_provenance",
];
const V11_AGREEMENT_KEYS: &[&str] = &[
    "project_id", "task_id", "operation_id", "assignment_revision", "input_digest",
    "acceptance_checks", "allowed_scope", "owner_id", "budget_ceiling_usd",
    "expires_at", "required_v1_1_extensions",
];
const V11_ACTORS_KEYS: &[&str] = &[
    "attempt_id", "worker", "reviewer", "execution_location", "decision_receipt_digests",
];
const V11_ACTOR_ID_KEYS: &[&str] = &[
    "account_id", "agent_id", "model_id", "display_name", "runtime_profile",
];
const V11_CHANGES_KEYS: &[&str] = &[
    "base_sha", "pr_head_sha", "tested_tree_sha256", "reviewed_selection_digest",
    "selected_files", "pr_number", "pr_url", "pr_draft", "merged_sha",
];
const V11_CHECK_KEYS: &[&str] = &[
    "check_id", "name", "provenance", "runner_id", "attempt_id",
    "observed_at", "verdict", "evidence_digest",
];
const V11_COST_BREAKDOWN_KEYS: &[&str] = &[
    "confirmed_usd", "reserved_usd", "estimated_usd", "unresolved_usd", "units",
];
const V11_COST_UNIT_KEYS: &[&str] = &["category", "amount_usd", "freshness", "unit_label"];
const V11_OPEN_ITEM_KEYS: &[&str] = &["kind", "summary", "required_authority"];
const V11_MIGRATION_KEYS: &[&str] = &[
    "migration_id", "actor_id", "checkpoint_generation", "checkpoint_sha256",
    "prev_checkpoint_sha256", "base_revision", "source_worker_id", "target_worker_id",
    "file_manifest_sha256", "restored_manifest_sha256", "cleanup_canary_scan_result",
    "observed_at", "assertion_scope",
];
const V11_CONSENSUS_KEYS: &[&str] = &[
    "protocol_kind", "round_id", "round_tuple_digest", "message_log_root_digest",
    "send_budget_used", "send_budget_cap", "quorum_required", "vote_count",
    "outcome", "winning_option", "judge_principal_id", "votes",
];
const V11_VOTE_KEYS: &[&str] = &[
    "vote_id", "voter_principal_id", "option", "round_tuple_digest",
    "vote_digest", "voter_public_key_hex", "signature",
];
const V11_COMPOSITOR_KEYS: &[&str] = &[
    "gateway_mode", "local_only_enforced", "engines", "tiered_routing_used",
    "draft_attempts", "target_verifier_rollbacks", "first_verified_token_ms",
    "draft_generation_ms", "hardware_tuple",
];
const V11_COMPOSITOR_ENGINE_KEYS: &[&str] = &["engine_id", "family", "model_id", "verified_enrollment"];
const V11_HARDWARE_TUPLE_KEYS: &[&str] = &[
    "host_os", "arch", "device_label", "unified_memory_counted_once",
    "no_universal_chip_claim", "gpu_vram_telemetry",
];

fn scan_json_strict_rust(raw: &str) -> Result<(), (&'static str, String)> {
    if raw.len() > DELIVERY_V1_1_MAX_ENVELOPE_BYTES {
        return Err(("DELIVERY_SIZE_LIMIT_EXCEEDED", "Envelope exceeds 1 MiB limit.".to_string()));
    }
    let bytes = raw.as_bytes();
    let n = bytes.len();
    let mut i: usize = 0;

    fn skip_ws(bytes: &[u8], i: &mut usize) {
        while *i < bytes.len() && matches!(bytes[*i], b' ' | b'\t' | b'\n' | b'\r') {
            *i += 1;
        }
    }

    fn read_json_string(raw: &str, bytes: &[u8], i: &mut usize) -> Option<String> {
        if *i >= bytes.len() || bytes[*i] != b'"' {
            return None;
        }
        let start = *i;
        *i += 1;
        while *i < bytes.len() {
            let b = bytes[*i];
            if b == b'\\' {
                *i += 2;
                continue;
            }
            if b == b'"' {
                *i += 1;
                if !raw.is_char_boundary(start) || !raw.is_char_boundary(*i) {
                    return None;
                }
                return serde_json::from_str::<String>(&raw[start..*i]).ok();
            }
            if b < 0x20 {
                return None;
            }
            *i += 1;
        }
        None
    }

    fn walk_value(
        raw: &str,
        bytes: &[u8],
        i: &mut usize,
        depth: usize,
    ) -> Result<(), (&'static str, String)> {
        skip_ws(bytes, i);
        if *i >= bytes.len() {
            return Err(("DELIVERY_INVALID_ENVELOPE", "Unexpected end of JSON.".to_string()));
        }
        match bytes[*i] {
            b'{' => {
                if depth + 1 > DELIVERY_V1_1_MAX_NESTING_DEPTH {
                    return Err(("DELIVERY_SIZE_LIMIT_EXCEEDED", "JSON nesting depth exceeds 32.".to_string()));
                }
                *i += 1;
                skip_ws(bytes, i);
                if *i < bytes.len() && bytes[*i] == b'}' {
                    *i += 1;
                    return Ok(());
                }
                let mut seen: HashSet<String> = HashSet::new();
                while *i < bytes.len() {
                    skip_ws(bytes, i);
                    let key = read_json_string(raw, bytes, i)
                        .ok_or(("DELIVERY_INVALID_ENVELOPE", "Malformed object key.".to_string()))?;
                    if !seen.insert(key.clone()) {
                        return Err(("DELIVERY_DUPLICATE_KEY", format!("Duplicate JSON object key \"{}\".", key)));
                    }
                    skip_ws(bytes, i);
                    if *i >= bytes.len() || bytes[*i] != b':' {
                        return Err(("DELIVERY_INVALID_ENVELOPE", "Expected ':' after key.".to_string()));
                    }
                    *i += 1;
                    walk_value(raw, bytes, i, depth + 1)?;
                    skip_ws(bytes, i);
                    if *i < bytes.len() && bytes[*i] == b',' {
                        *i += 1;
                        continue;
                    }
                    if *i < bytes.len() && bytes[*i] == b'}' {
                        *i += 1;
                        return Ok(());
                    }
                    return Err(("DELIVERY_INVALID_ENVELOPE", "Expected ',' or '}' in object.".to_string()));
                }
                Err(("DELIVERY_INVALID_ENVELOPE", "Unterminated object.".to_string()))
            }
            b'[' => {
                if depth + 1 > DELIVERY_V1_1_MAX_NESTING_DEPTH {
                    return Err(("DELIVERY_SIZE_LIMIT_EXCEEDED", "JSON nesting depth exceeds 32.".to_string()));
                }
                *i += 1;
                skip_ws(bytes, i);
                if *i < bytes.len() && bytes[*i] == b']' {
                    *i += 1;
                    return Ok(());
                }
                while *i < bytes.len() {
                    walk_value(raw, bytes, i, depth + 1)?;
                    skip_ws(bytes, i);
                    if *i < bytes.len() && bytes[*i] == b',' {
                        *i += 1;
                        continue;
                    }
                    if *i < bytes.len() && bytes[*i] == b']' {
                        *i += 1;
                        return Ok(());
                    }
                    return Err(("DELIVERY_INVALID_ENVELOPE", "Expected ',' or ']' in array.".to_string()));
                }
                Err(("DELIVERY_INVALID_ENVELOPE", "Unterminated array.".to_string()))
            }
            b'"' => {
                read_json_string(raw, bytes, i)
                    .map(|_| ())
                    .ok_or(("DELIVERY_INVALID_ENVELOPE", "Malformed JSON string.".to_string()))
            }
            b't' if raw[*i..].starts_with("true") => {
                *i += 4;
                Ok(())
            }
            b'f' if raw[*i..].starts_with("false") => {
                *i += 5;
                Ok(())
            }
            b'n' if raw[*i..].starts_with("null") => {
                *i += 4;
                Ok(())
            }
            b'-' | b'0'..=b'9' => {
                if bytes[*i] == b'-' {
                    *i += 1;
                    if *i >= bytes.len() || !bytes[*i].is_ascii_digit() {
                        return Err(("DELIVERY_INVALID_ENVELOPE", "Malformed number.".to_string()));
                    }
                }
                if bytes[*i] == b'0' {
                    *i += 1;
                } else {
                    while *i < bytes.len() && bytes[*i].is_ascii_digit() {
                        *i += 1;
                    }
                }
                if *i < bytes.len() && bytes[*i] == b'.' {
                    *i += 1;
                    if *i >= bytes.len() || !bytes[*i].is_ascii_digit() {
                        return Err(("DELIVERY_INVALID_ENVELOPE", "Malformed fraction.".to_string()));
                    }
                    while *i < bytes.len() && bytes[*i].is_ascii_digit() {
                        *i += 1;
                    }
                }
                if *i < bytes.len() && matches!(bytes[*i], b'e' | b'E') {
                    *i += 1;
                    if *i < bytes.len() && matches!(bytes[*i], b'+' | b'-') {
                        *i += 1;
                    }
                    if *i >= bytes.len() || !bytes[*i].is_ascii_digit() {
                        return Err(("DELIVERY_INVALID_ENVELOPE", "Malformed exponent.".to_string()));
                    }
                    while *i < bytes.len() && bytes[*i].is_ascii_digit() {
                        *i += 1;
                    }
                }
                Ok(())
            }
            _ => Err(("DELIVERY_INVALID_ENVELOPE", "Unexpected JSON token.".to_string())),
        }
    }

    walk_value(raw, bytes, &mut i, 0)?;
    skip_ws(bytes, &mut i);
    if i != n {
        return Err(("DELIVERY_INVALID_ENVELOPE", "Trailing characters after JSON.".to_string()));
    }
    Ok(())
}

/// Strictly offline Delivery Record (`v1.0` & `v1.1`) verifier taking raw JSON text,
/// enforcing the 1 MiB size limit, 32-level depth limit, and duplicate-key refusal.
pub fn verify_delivery_record_cross_org_json(
    raw_json: &str,
    opts: &CrossOrgDeliveryVerifyOptions,
) -> CrossOrgDeliveryVerificationResult {
    let live_lookup = vec![
        "signer_revocation_status".to_string(),
        "current_repository_permissions".to_string(),
        "latest_ci_head_status".to_string(),
    ];
    if let Err((code, msg)) = scan_json_strict_rust(raw_json) {
        return CrossOrgDeliveryVerificationResult {
            overall_acceptable: false,
            verdicts: DeliveryFourVerdicts {
                integrity: "invalid".to_string(),
                coverage: "invalid".to_string(),
                freshness: "stale".to_string(),
                reproduction: "not_reproducible".to_string(),
            },
            reason_codes: vec![code.to_string()],
            errors: vec![msg],
            requires_live_lookup: live_lookup,
            trusted_signer_id: None,
            executed_bundled_code: false,
            made_network_calls: false,
        };
    }
    let val: Value = match serde_json::from_str(raw_json) {
        Ok(v) => v,
        Err(_) => {
            return CrossOrgDeliveryVerificationResult {
                overall_acceptable: false,
                verdicts: DeliveryFourVerdicts {
                    integrity: "invalid".to_string(),
                    coverage: "invalid".to_string(),
                    freshness: "stale".to_string(),
                    reproduction: "not_reproducible".to_string(),
                },
                reason_codes: vec!["DELIVERY_INVALID_ENVELOPE".to_string()],
                errors: vec!["Delivery envelope must be valid JSON.".to_string()],
                requires_live_lookup: live_lookup,
                trusted_signer_id: None,
                executed_bundled_code: false,
                made_network_calls: false,
            };
        }
    };
    verify_delivery_record_cross_org(&val, opts)
}

/// Strictly offline Delivery Record `v1.0` & `v1.1` cross-organization verifier emitting 4 separate verdicts.
/// Never falls back from a failed `v1.1` verification to `v1.0`.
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
    let env_schema = env_obj.get("envelope_schema").and_then(Value::as_str).unwrap_or("");
    let is_v1 = env_schema == DELIVERY_RECORD_ENVELOPE_SCHEMA;
    let is_v11 = env_schema == DELIVERY_RECORD_V1_1_ENVELOPE_SCHEMA;
    if !is_v1 && !is_v11 {
        if env_schema.starts_with("agent-os/delivery-record-envelope/") {
            return fail_invalid("DELIVERY_UNSUPPORTED_VERSION", "Unsupported envelope_schema.");
        }
        return fail_invalid("DELIVERY_INVALID_ENVELOPE", "Unsupported envelope_schema.");
    }
    let record_val = match env_obj.get("record") {
        Some(v) if v.is_object() => v,
        _ => return fail_invalid("DELIVERY_INVALID_ENVELOPE", "Missing record object."),
    };
    let record = record_val.as_object().unwrap();
    let rec_ver = record.get("schema_version").and_then(Value::as_str).unwrap_or("");
    if (is_v1 && rec_ver == DELIVERY_RECORD_V1_1_SCHEMA_VERSION)
        || (is_v11 && rec_ver == DELIVERY_RECORD_SCHEMA_VERSION)
    {
        return fail_invalid("DELIVERY_SCHEMA_MISMATCH", "Mixed envelope_schema and record.schema_version.");
    }
    if is_v11 && rec_ver != DELIVERY_RECORD_V1_1_SCHEMA_VERSION {
        return fail_invalid("DELIVERY_UNSUPPORTED_VERSION", "Unsupported record.schema_version for v1.1.");
    }
    if is_v1 && rec_ver != DELIVERY_RECORD_SCHEMA_VERSION {
        if !rec_ver.trim().is_empty() {
            return fail_invalid("DELIVERY_UNSUPPORTED_VERSION", "Unsupported record.schema_version.");
        }
        return fail_invalid("DELIVERY_INVALID_ENVELOPE", "Unsupported record.schema_version.");
    }

    // Strict v1.1 unsigned-extension, closed-object, and numeric bounds checks
    if is_v11 {
        for ext_key in ["actor_migrations", "swarm_protocol_consensus", "local_compositor_provenance"] {
            if env_obj.contains_key(ext_key) {
                return fail_invalid(
                    "DELIVERY_UNSIGNED_EXTENSION",
                    "Extension must live inside signed record, not envelope root.",
                );
            }
        }
        if let Some(msg) = check_closed_keys_rust(env_obj, V11_ENVELOPE_KEYS, "envelope") {
            return fail_invalid("DELIVERY_UNKNOWN_FIELD", &msg);
        }
        if let Some(msg) = check_closed_keys_rust(record, V11_RECORD_KEYS, "record") {
            return fail_invalid("DELIVERY_UNKNOWN_FIELD", &msg);
        }
        let check_sub = |val: Option<&Value>, allowed: &[&str], label: &str| -> Option<String> {
            val.and_then(Value::as_object)
                .and_then(|m| check_closed_keys_rust(m, allowed, label))
        };
        let actors_val = record.get("actors");
        for check_res in [
            check_sub(env_obj.get("signer"), V11_SIGNER_KEYS, "signer"),
            check_sub(env_obj.get("reproduction_spec"), V11_REPRODUCTION_SPEC_KEYS, "reproduction_spec"),
            check_sub(env_obj.get("redaction_manifest"), V11_REDACTION_MANIFEST_KEYS, "redaction_manifest"),
            check_sub(record.get("agreement"), V11_AGREEMENT_KEYS, "record.agreement"),
            check_sub(actors_val, V11_ACTORS_KEYS, "record.actors"),
            check_sub(actors_val.and_then(|a| a.get("worker")), V11_ACTOR_ID_KEYS, "record.actors.worker"),
            check_sub(actors_val.and_then(|a| a.get("reviewer")), V11_ACTOR_ID_KEYS, "record.actors.reviewer"),
            check_sub(record.get("changes"), V11_CHANGES_KEYS, "record.changes"),
            check_sub(record.get("cost_breakdown"), V11_COST_BREAKDOWN_KEYS, "record.cost_breakdown"),
        ] {
            if let Some(msg) = check_res {
                return fail_invalid("DELIVERY_UNKNOWN_FIELD", &msg);
            }
        }
        if let Some(oms) = env_obj
            .get("redaction_manifest")
            .and_then(|m| m.get("omissions"))
            .and_then(Value::as_array)
        {
            if oms.len() > 256 {
                return fail_invalid("DELIVERY_BOUNDS_EXCEEDED", "omissions exceeds 256 entries.");
            }
            for om in oms {
                if let Some(msg) = check_sub(Some(om), V11_OMISSION_KEYS, "redaction_manifest.omissions[]") {
                    return fail_invalid("DELIVERY_UNKNOWN_FIELD", &msg);
                }
            }
        }
        if let Some(chks) = record.get("checks").and_then(Value::as_array) {
            if chks.len() > 256 {
                return fail_invalid("DELIVERY_BOUNDS_EXCEEDED", "checks exceeds 256 entries.");
            }
            for c in chks {
                if let Some(msg) = check_sub(Some(c), V11_CHECK_KEYS, "record.checks[]") {
                    return fail_invalid("DELIVERY_UNKNOWN_FIELD", &msg);
                }
            }
        }
        if let Some(ois) = record.get("open_items").and_then(Value::as_array) {
            if ois.len() > 256 {
                return fail_invalid("DELIVERY_BOUNDS_EXCEEDED", "open_items exceeds 256 entries.");
            }
            for oi in ois {
                if let Some(msg) = check_sub(Some(oi), V11_OPEN_ITEM_KEYS, "record.open_items[]") {
                    return fail_invalid("DELIVERY_UNKNOWN_FIELD", &msg);
                }
            }
        }
        if let Some(units) = record
            .get("cost_breakdown")
            .and_then(|c| c.get("units"))
            .and_then(Value::as_array)
        {
            for u in units {
                if let Some(msg) = check_sub(Some(u), V11_COST_UNIT_KEYS, "record.cost_breakdown.units[]") {
                    return fail_invalid("DELIVERY_UNKNOWN_FIELD", &msg);
                }
            }
        }
        let agr_bounds_ok = record.get("agreement").and_then(Value::as_object).is_some_and(|a| {
            a.get("assignment_revision").and_then(Value::as_u64).is_some_and(|r| r >= 1)
                && a.get("budget_ceiling_usd").is_some_and(is_non_neg_finite_num)
        });
        let cb_bounds_ok = record.get("cost_breakdown").and_then(Value::as_object).is_some_and(|c| {
            c.get("confirmed_usd").is_some_and(is_non_neg_finite_num)
                && c.get("reserved_usd").is_some_and(is_non_neg_finite_num)
                && c.get("estimated_usd").is_some_and(is_non_neg_finite_num)
                && c.get("unresolved_usd").is_some_and(is_non_neg_finite_num)
        });
        if !agr_bounds_ok || !cb_bounds_ok {
            return fail_invalid("DELIVERY_BOUNDS_EXCEEDED", "Numeric bounds violated on agreement or cost_breakdown.");
        }
    }

    if let Some(m) = env_obj.get("redaction_manifest").filter(|v| !v.is_null()) {
        let rm_schema = m.get("redaction_schema").and_then(Value::as_str).unwrap_or("");
        if (is_v1 && rm_schema == DELIVERY_REDACTION_MANIFEST_V1_1_SCHEMA)
            || (is_v11 && rm_schema == DELIVERY_REDACTION_MANIFEST_V1_SCHEMA)
        {
            return fail_invalid("DELIVERY_SCHEMA_MISMATCH", "Mixed redaction_schema.");
        }
        let expected_rm_schema = if is_v11 {
            DELIVERY_REDACTION_MANIFEST_V1_1_SCHEMA
        } else {
            DELIVERY_REDACTION_MANIFEST_V1_SCHEMA
        };
        if rm_schema != expected_rm_schema {
            if rm_schema.starts_with("agent-os/delivery-redaction-manifest/") {
                return fail_invalid("DELIVERY_UNSUPPORTED_VERSION", "Unsupported redaction_schema.");
            }
            return fail_invalid("DELIVERY_INVALID_ENVELOPE", "Invalid redaction manifest.");
        }
        let present = |obj: &Value, k: &str| obj.get(k).and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty());
        let digest = |obj: &Value, k: &str| obj.get(k).and_then(Value::as_str).is_some_and(|s| is_hex_len(s, 64));
        let valid = present(m, "recipient_scope")
            && present(m, "exported_by")
            && present(m, "exported_at")
            && digest(m, "source_record_sha256")
            && m.get("omissions").and_then(Value::as_array).is_some_and(|items| {
                !items.is_empty()
                    && items.iter().all(|item| {
                        present(item, "field_path")
                            && present(item, "reason")
                            && digest(item, "omitted_sha256")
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
    let rec_domain_prefix = if is_v11 {
        DELIVERY_RECORD_V1_1_DOMAIN_PREFIX
    } else {
        DELIVERY_RECORD_DOMAIN_PREFIX
    };
    let env_domain_prefix = if is_v11 {
        DELIVERY_RECORD_V1_1_ENVELOPE_DOMAIN_PREFIX
    } else {
        DELIVERY_RECORD_ENVELOPE_DOMAIN_PREFIX
    };
    let canon_env_schema = if is_v11 {
        DELIVERY_RECORD_V1_1_ENVELOPE_SCHEMA
    } else {
        DELIVERY_RECORD_ENVELOPE_SCHEMA
    };

    let expected_rec_sha = sha256_hex(&format!(
        "{}{}",
        rec_domain_prefix,
        canonical_json(&Value::Object(rec_body))
    ));
    let claimed_rec_sha = record.get("record_sha256").and_then(Value::as_str).unwrap_or("");
    if claimed_rec_sha != expected_rec_sha {
        integrity = "tampered".to_string();
        push_unique(&mut reason_codes, "DELIVERY_RECORD_TAMPERED");
        errors.push("record.record_sha256 mismatch.".to_string());
    }

    let mut env_body = Map::new();
    env_body.insert("envelope_schema".to_string(), Value::String(canon_env_schema.to_string()));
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
        env_domain_prefix,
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
                let verified_math = verify_ed25519_hex(&s_hex, sig_str, signing_input.as_bytes());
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
                    } else if integrity == "verified" {
                        trusted_signer_id = Some(s_hex);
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

    let mut required_v11_exts: Vec<String> = Vec::new();
    if is_v11 {
        if let Some(raw_exts) = record.get("agreement").and_then(|a| a.get("required_v1_1_extensions")) {
            let Some(arr) = raw_exts.as_array() else {
                return fail_invalid("DELIVERY_INVALID_ENVELOPE", "Invalid agreement.required_v1_1_extensions.");
            };
            let mut seen_e: HashSet<String> = HashSet::new();
            for item in arr {
                let Some(s) = item.as_str() else {
                    return fail_invalid("DELIVERY_INVALID_ENVELOPE", "Invalid agreement.required_v1_1_extensions.");
                };
                if !is_v11_ext_name(s) || !seen_e.insert(s.to_string()) {
                    return fail_invalid("DELIVERY_INVALID_ENVELOPE", "Invalid agreement.required_v1_1_extensions.");
                }
                required_v11_exts.push(s.to_string());
            }
        }
    }

    let mut withheld_required = 0usize;
    let mut omitted_paths: HashSet<String> = HashSet::new();
    if let Some(omissions) = env_obj
        .get("redaction_manifest")
        .and_then(|m| m.get("omissions"))
        .and_then(Value::as_array)
    {
        for om in omissions {
            let is_req = om.get("is_required_evidence").and_then(Value::as_bool).unwrap_or(false);
            let fp = om.get("field_path").and_then(Value::as_str).unwrap_or("");
            omitted_paths.insert(fp.to_string());
            if is_req || fp.starts_with("changes.tested_tree_sha256") || fp.starts_with("agreement.input_digest") {
                withheld_required += 1;
            } else if let Some(inner) = fp.strip_prefix("checks[").and_then(|s| s.strip_suffix(']')) {
                if req_set.contains(inner) {
                    withheld_required += 1;
                }
            } else if is_v11 && required_v11_exts.iter().any(|e| e == fp) {
                withheld_required += 1;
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

    // 3b. v1.1 OPTIONAL EXTENSIONS VERIFICATION
    if is_v11 {
        for req_ext in &required_v11_exts {
            if !record.contains_key(req_ext.as_str()) && !omitted_paths.contains(req_ext.as_str()) {
                if coverage == "complete" {
                    coverage = "missing_required_checks".to_string();
                }
                push_unique(&mut reason_codes, "DELIVERY_REQUIRED_EXTENSION_MISSING");
            }
        }

        if let Some(raw_migs) = record.get("actor_migrations") {
            match raw_migs.as_array() {
                None => {
                    coverage = "invalid".to_string();
                    push_unique(&mut reason_codes, "DELIVERY_MIGRATION_LINEAGE_INVALID");
                }
                Some(migs) if migs.is_empty() => {
                    coverage = "invalid".to_string();
                    push_unique(&mut reason_codes, "DELIVERY_MIGRATION_LINEAGE_INVALID");
                }
                Some(migs) if migs.len() > 64 => {
                    return fail_invalid("DELIVERY_BOUNDS_EXCEEDED", "actor_migrations exceeds 64 entries.");
                }
                Some(migs) => {
                    let mut last_by_actor: HashMap<String, (u64, String)> = HashMap::new();
                    let mut seen_mig_ids: HashSet<String> = HashSet::new();
                    for item in migs {
                        let Some(m) = item.as_object() else {
                            coverage = "invalid".to_string();
                            push_unique(&mut reason_codes, "DELIVERY_MIGRATION_LINEAGE_INVALID");
                            break;
                        };
                        if let Some(msg) = check_closed_keys_rust(m, V11_MIGRATION_KEYS, "actor_migrations[]") {
                            return fail_invalid("DELIVERY_UNKNOWN_FIELD", &msg);
                        }
                        let mig_id = m.get("migration_id").and_then(Value::as_str).unwrap_or("");
                        let actor_id = m.get("actor_id").and_then(Value::as_str).unwrap_or("");
                        let gen = m.get("checkpoint_generation").and_then(Value::as_u64);
                        let ckpt = m.get("checkpoint_sha256").and_then(Value::as_str).unwrap_or("");
                        let base_rev = m.get("base_revision").and_then(Value::as_str).unwrap_or("");
                        let src_w = m.get("source_worker_id").and_then(Value::as_str).unwrap_or("");
                        let dst_w = m.get("target_worker_id").and_then(Value::as_str).unwrap_or("");
                        let f_sha = m.get("file_manifest_sha256").and_then(Value::as_str).unwrap_or("");
                        let r_sha = m.get("restored_manifest_sha256").and_then(Value::as_str).unwrap_or("");
                        let scope = m.get("assertion_scope").and_then(Value::as_str).unwrap_or("");
                        let basics_ok = !mig_id.trim().is_empty()
                            && !seen_mig_ids.contains(mig_id)
                            && !actor_id.trim().is_empty()
                            && gen.is_some_and(|g| g >= 1)
                            && is_hex_len(ckpt, 64)
                            && !base_rev.trim().is_empty()
                            && !src_w.trim().is_empty()
                            && !dst_w.trim().is_empty()
                            && is_hex_len(f_sha, 64)
                            && is_hex_len(r_sha, 64)
                            && f_sha.eq_ignore_ascii_case(r_sha)
                            && scope == "producer_recorded_evidence";
                        if !basics_ok {
                            coverage = "invalid".to_string();
                            push_unique(&mut reason_codes, "DELIVERY_MIGRATION_LINEAGE_INVALID");
                        } else {
                            seen_mig_ids.insert(mig_id.to_string());
                            let g = gen.unwrap();
                            let prev_val = m.get("prev_checkpoint_sha256");
                            let prev_str = prev_val.and_then(Value::as_str);
                            if let Some((prev_g, prev_sha)) = last_by_actor.get(actor_id) {
                                if g <= *prev_g
                                    || !prev_str.is_some_and(|ps| ps.eq_ignore_ascii_case(prev_sha))
                                {
                                    coverage = "invalid".to_string();
                                    push_unique(&mut reason_codes, "DELIVERY_MIGRATION_LINEAGE_INVALID");
                                }
                            } else if g == 1 {
                                if !prev_val.is_some_and(Value::is_null) {
                                    coverage = "invalid".to_string();
                                    push_unique(&mut reason_codes, "DELIVERY_MIGRATION_LINEAGE_INVALID");
                                }
                            } else if !prev_str.is_some_and(|ps| is_hex_len(ps, 64)) {
                                coverage = "invalid".to_string();
                                push_unique(&mut reason_codes, "DELIVERY_MIGRATION_LINEAGE_INVALID");
                            }
                            last_by_actor.insert(actor_id.to_string(), (g, ckpt.to_string()));
                        }

                        let scan_res = m
                            .get("cleanup_canary_scan_result")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        if scan_res == "failed" || scan_res == "quarantined" {
                            coverage = "invalid".to_string();
                            push_unique(&mut reason_codes, "DELIVERY_MIGRATION_CLEANUP_FAILED");
                        } else if scan_res != "passed" {
                            coverage = "invalid".to_string();
                            push_unique(&mut reason_codes, "DELIVERY_MIGRATION_LINEAGE_INVALID");
                        }

                        let obs_str = m.get("observed_at").and_then(Value::as_str).unwrap_or("");
                        match parse_iso8601_utc_secs(obs_str) {
                            Some(obs_secs) => {
                                let age = now_secs - obs_secs;
                                if age > max_age || age < -DELIVERY_CLOCK_SKEW_SECS {
                                    freshness = "stale".to_string();
                                    push_unique(&mut reason_codes, "DELIVERY_CHECK_STALE");
                                }
                            }
                            None => {
                                freshness = "stale".to_string();
                                push_unique(&mut reason_codes, "DELIVERY_CHECK_STALE");
                            }
                        }
                    }
                }
            }
        }

        if let Some(raw_con) = record.get("swarm_protocol_consensus") {
            match raw_con.as_object() {
                None => {
                    coverage = "invalid".to_string();
                    push_unique(&mut reason_codes, "DELIVERY_CONSENSUS_VOTE_INVALID");
                }
                Some(con) => {
            if let Some(msg) = check_closed_keys_rust(con, V11_CONSENSUS_KEYS, "swarm_protocol_consensus") {
                return fail_invalid("DELIVERY_UNKNOWN_FIELD", &msg);
            }
            let sb_used = con.get("send_budget_used").and_then(Value::as_u64);
            let sb_cap = con.get("send_budget_cap").and_then(Value::as_u64);
            let quorum_req = con.get("quorum_required").and_then(Value::as_u64);
            let vote_cnt = con.get("vote_count").and_then(Value::as_u64);
            if sb_used.is_none()
                || sb_cap.is_none()
                || sb_cap.unwrap() < 1
                || sb_used.unwrap() > sb_cap.unwrap()
                || quorum_req.is_none()
                || quorum_req.unwrap() < 1
                || vote_cnt.is_none()
            {
                return fail_invalid("DELIVERY_BOUNDS_EXCEEDED", "Consensus numeric bounds violated.");
            }
            let quorum_req = quorum_req.unwrap();
            let vote_cnt = vote_cnt.unwrap();
            let p_kind = con.get("protocol_kind").and_then(Value::as_str).unwrap_or("");
            let outcome = con.get("outcome").and_then(Value::as_str).unwrap_or("");
            let round_id = con.get("round_id").and_then(Value::as_str).unwrap_or("");
            let rt_dig = con.get("round_tuple_digest").and_then(Value::as_str).unwrap_or("");
            let ml_dig = con.get("message_log_root_digest").and_then(Value::as_str).unwrap_or("");
            let win_val = con.get("winning_option");
            let win_str = win_val.and_then(Value::as_str);
            let judge_val = con.get("judge_principal_id");
            let judge_str = judge_val.and_then(Value::as_str);
            let win_ok = if outcome == "decided" {
                win_str.is_some_and(|s| !s.trim().is_empty())
            } else {
                win_val.is_some_and(Value::is_null)
            };
            let judge_ok = judge_val.is_some_and(Value::is_null)
                || judge_str.is_some_and(|s| !s.trim().is_empty());

            if !is_v11_protocol_kind(p_kind)
                || !is_v11_outcome(outcome)
                || round_id.trim().is_empty()
                || !is_hex_len(rt_dig, 64)
                || !is_hex_len(ml_dig, 64)
                || !win_ok
                || !judge_ok
            {
                coverage = "invalid".to_string();
                push_unique(&mut reason_codes, "DELIVERY_CONSENSUS_VOTE_INVALID");
            } else {
                match con.get("votes").and_then(Value::as_array) {
                    None => {
                        coverage = "invalid".to_string();
                        push_unique(&mut reason_codes, "DELIVERY_VOTE_SUMMARY_UNVERIFIABLE");
                    }
                    Some(votes) if votes.len() > 128 => {
                        return fail_invalid("DELIVERY_BOUNDS_EXCEEDED", "votes exceeds 128 entries.");
                    }
                    Some(votes) => {
                        if votes.len() as u64 != vote_cnt || (vote_cnt > 0 && votes.is_empty()) {
                            coverage = "invalid".to_string();
                            push_unique(&mut reason_codes, "DELIVERY_VOTE_SUMMARY_UNVERIFIABLE");
                        }
                        let mut seen_vids: HashSet<String> = HashSet::new();
                        let mut seen_voters: HashSet<String> = HashSet::new();
                        let mut seen_vdigs: HashSet<String> = HashSet::new();
                        let mut valid_winner_votes: u64 = 0;
                        for item in votes {
                            let Some(v) = item.as_object() else {
                                coverage = "invalid".to_string();
                                push_unique(&mut reason_codes, "DELIVERY_CONSENSUS_VOTE_INVALID");
                                continue;
                            };
                            if let Some(msg) = check_closed_keys_rust(v, V11_VOTE_KEYS, "swarm_protocol_consensus.votes[]") {
                                return fail_invalid("DELIVERY_UNKNOWN_FIELD", &msg);
                            }
                            let vid = v.get("vote_id").and_then(Value::as_str).unwrap_or("");
                            let voter = v.get("voter_principal_id").and_then(Value::as_str).unwrap_or("");
                            let opt = v.get("option").and_then(Value::as_str).unwrap_or("");
                            let vrt = v.get("round_tuple_digest").and_then(Value::as_str).unwrap_or("");
                            let vdig = v.get("vote_digest").and_then(Value::as_str).unwrap_or("");
                            let vpub = v.get("voter_public_key_hex").and_then(Value::as_str).unwrap_or("");
                            let vsig = v.get("signature").and_then(Value::as_str).unwrap_or("");
                            if vid.trim().is_empty()
                                || voter.trim().is_empty()
                                || opt.trim().is_empty()
                                || !is_hex_len(vrt, 64)
                                || !is_hex_len(vdig, 64)
                                || !is_hex_len(vpub, 64)
                                || !is_hex_len(vsig, 128)
                            {
                                coverage = "invalid".to_string();
                                push_unique(&mut reason_codes, "DELIVERY_CONSENSUS_VOTE_INVALID");
                                continue;
                            }
                            let low_dig = vdig.to_ascii_lowercase();
                            if seen_vids.contains(vid)
                                || seen_voters.contains(voter)
                                || seen_vdigs.contains(&low_dig)
                                || !vrt.eq_ignore_ascii_case(rt_dig)
                            {
                                coverage = "invalid".to_string();
                                push_unique(&mut reason_codes, "DELIVERY_CONSENSUS_VOTE_REPLAYED");
                                continue;
                            }
                            seen_vids.insert(vid.to_string());
                            seen_voters.insert(voter.to_string());
                            seen_vdigs.insert(low_dig.clone());
                            if judge_str.is_some_and(|j| j == voter) {
                                coverage = "invalid".to_string();
                                push_unique(&mut reason_codes, "DELIVERY_CONSENSUS_VOTE_INVALID");
                                continue;
                            }
                            let mut vote_payload = Map::new();
                            vote_payload.insert("option".to_string(), Value::String(opt.to_string()));
                            vote_payload.insert("round_tuple_digest".to_string(), Value::String(vrt.to_string()));
                            vote_payload.insert("vote_id".to_string(), Value::String(vid.to_string()));
                            vote_payload.insert("voter_principal_id".to_string(), Value::String(voter.to_string()));
                            let vote_signing = format!(
                                "{}{}",
                                DELIVERY_VOTE_V1_1_DOMAIN_PREFIX,
                                canonical_json(&Value::Object(vote_payload))
                            );
                            let exp_vdig = sha256_hex(&vote_signing);
                            if low_dig != exp_vdig
                                || !verify_ed25519_hex(&vpub.to_ascii_lowercase(), &vsig.to_ascii_lowercase(), vote_signing.as_bytes())
                            {
                                coverage = "invalid".to_string();
                                push_unique(&mut reason_codes, "DELIVERY_CONSENSUS_VOTE_INVALID");
                                continue;
                            }
                            if outcome == "decided" && win_str == Some(opt) {
                                valid_winner_votes += 1;
                            }
                        }
                        if outcome == "decided" && valid_winner_votes < quorum_req {
                            coverage = "invalid".to_string();
                            push_unique(&mut reason_codes, "DELIVERY_VOTE_SUMMARY_UNVERIFIABLE");
                        }
                    }
                }
            }
                }
            }
        }

        if let Some(raw_comp) = record.get("local_compositor_provenance") {
            match raw_comp.as_object() {
                None => {
                    coverage = "invalid".to_string();
                    push_unique(&mut reason_codes, "DELIVERY_COMPOSITOR_PROVENANCE_INVALID");
                }
                Some(comp) => {
                    if let Some(msg) = check_closed_keys_rust(comp, V11_COMPOSITOR_KEYS, "local_compositor_provenance") {
                        return fail_invalid("DELIVERY_UNKNOWN_FIELD", &msg);
                    }
                    let d_att = comp.get("draft_attempts").and_then(Value::as_u64);
                    let rb = comp.get("target_verifier_rollbacks").and_then(Value::as_u64);
                    let fvt_ok = comp
                        .get("first_verified_token_ms")
                        .is_some_and(|v| v.is_null() || is_non_neg_finite_num(v));
                    let dgm_ok = comp
                        .get("draft_generation_ms")
                        .is_some_and(|v| v.is_null() || is_non_neg_finite_num(v));
                    if d_att.is_none() || rb.is_none() || rb.unwrap() > d_att.unwrap() || !fvt_ok || !dgm_ok {
                        return fail_invalid("DELIVERY_BOUNDS_EXCEEDED", "Local compositor numeric bounds violated.");
                    }
                    let engines = comp.get("engines").and_then(Value::as_array);
                    if engines.is_some_and(|e| e.len() > 32) {
                        return fail_invalid("DELIVERY_BOUNDS_EXCEEDED", "engines exceeds 32 entries.");
                    }
                    let hw = comp.get("hardware_tuple").and_then(Value::as_object);
                    if let Some(hw_obj) = hw {
                        if let Some(msg) = check_closed_keys_rust(hw_obj, V11_HARDWARE_TUPLE_KEYS, "local_compositor_provenance.hardware_tuple") {
                            return fail_invalid("DELIVERY_UNKNOWN_FIELD", &msg);
                        }
                    }
                    let mut engines_ok = engines.is_some_and(|e| !e.is_empty());
                    if let Some(eng_list) = engines {
                        for item in eng_list {
                            let Some(eng) = item.as_object() else {
                                engines_ok = false;
                                break;
                            };
                            if let Some(msg) = check_closed_keys_rust(eng, V11_COMPOSITOR_ENGINE_KEYS, "local_compositor_provenance.engines[]") {
                                return fail_invalid("DELIVERY_UNKNOWN_FIELD", &msg);
                            }
                            let eid = eng.get("engine_id").and_then(Value::as_str).unwrap_or("");
                            let mid = eng.get("model_id").and_then(Value::as_str).unwrap_or("");
                            let fam = eng.get("family").and_then(Value::as_str).unwrap_or("");
                            let enr = eng.get("verified_enrollment").and_then(Value::as_bool) == Some(true);
                            if eid.trim().is_empty() || mid.trim().is_empty() || !is_v11_engine_family(fam) || !enr {
                                engines_ok = false;
                                break;
                            }
                        }
                    }
                    let hw_ok = hw.is_some_and(|h| {
                        h.get("host_os").and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty())
                            && h.get("arch").and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty())
                            && h.get("device_label").and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty())
                            && h.get("unified_memory_counted_once").and_then(Value::as_bool) == Some(true)
                            && h.get("no_universal_chip_claim").and_then(Value::as_bool) == Some(true)
                            && matches!(
                                h.get("gpu_vram_telemetry").and_then(Value::as_str),
                                Some("measured") | Some("unavailable")
                            )
                    });
                    let mode_ok = matches!(
                        comp.get("gateway_mode").and_then(Value::as_str),
                        Some("loopback_only") | Some("lan_authenticated")
                    );
                    let lo_ok = comp.get("local_only_enforced").and_then(Value::as_bool).is_some();
                    let tr_ok = comp.get("tiered_routing_used").and_then(Value::as_bool).is_some();
                    if !mode_ok || !lo_ok || !tr_ok || !engines_ok || !hw_ok {
                        coverage = "invalid".to_string();
                        push_unique(&mut reason_codes, "DELIVERY_COMPOSITOR_PROVENANCE_INVALID");
                    }
                }
            }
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
    fn delivery_record_v11_conformance_vectors_exact_parity() {
        let mut path = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        path.push("../../../spec/conformance/delivery-record-v1.1.json");
        let raw = std::fs::read_to_string(&path).expect("delivery-record-v1.1.json must exist");
        let doc: Value = serde_json::from_str(&raw).expect("valid v1.1 delivery vectors json");
        assert_eq!(doc["schemaVersion"].as_str(), Some("agent-os/delivery-record-conformance/v1.1"));
        let vectors = doc["vectors"].as_array().expect("vectors array");
        assert!(vectors.len() >= 20, "expected >= 20 v1.1 delivery vectors");
        let mut inputs: Vec<&Value> = vectors.iter().collect();
        let extra: Value;
        if let Some(path) = std::env::var_os("AGENT_OS_FLEET_VECTOR") {
            extra = serde_json::from_slice(&std::fs::read(path).expect("fleet vector")).expect("fleet JSON");
            let generated = extra["vectors"].as_array().expect("fleet vector array");
            assert_eq!(generated.len(), 2);
            inputs.extend(generated.iter());
        }
        for v in inputs {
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
            let got = if let Some(raw_str) = v.get("rawJson").and_then(Value::as_str) {
                verify_delivery_record_cross_org_json(raw_str, &opts)
            } else {
                let serialized = serde_json::to_string(&v["envelope"]).expect("serialize envelope");
                verify_delivery_record_cross_org_json(&serialized, &opts)
            };
            let exp = &v["expected"];
            assert_eq!(
                got.overall_acceptable,
                exp["overall_acceptable"].as_bool().unwrap(),
                "{} overall mismatch (codes={:?})",
                id,
                got.reason_codes
            );
            assert_eq!(got.verdicts.integrity, exp["verdicts"]["integrity"].as_str().unwrap(), "{} integrity (codes={:?})", id, got.reason_codes);
            assert_eq!(got.verdicts.coverage, exp["verdicts"]["coverage"].as_str().unwrap(), "{} coverage (codes={:?})", id, got.reason_codes);
            assert_eq!(got.verdicts.freshness, exp["verdicts"]["freshness"].as_str().unwrap(), "{} freshness (codes={:?})", id, got.reason_codes);
            assert_eq!(got.verdicts.reproduction, exp["verdicts"]["reproduction"].as_str().unwrap(), "{} reproduction (codes={:?})", id, got.reason_codes);
            assert!(!got.executed_bundled_code, "{} must not execute bundled code", id);
            assert!(!got.made_network_calls, "{} must not make network calls", id);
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
