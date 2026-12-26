// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::path::PathBuf;

const V6_REQUEST_BINDING_PREFIX: &str = "agent-os-x402-request-binding-v6:";
const V6_PROFILE_DIGEST_PREFIX: &str = "agent-os-x402-profile-v6:";
const V6_POLICY_DIGEST_PREFIX: &str = "agent-os-x402-policy-v6:";

fn spec_conformance_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("..")
        .join("spec")
        .join("conformance")
}

fn read_utf8_lf(path: &PathBuf) -> String {
    std::fs::read_to_string(path)
        .unwrap_or_else(|e| panic!("failed to read {:?}: {}", path, e))
        .replace("\r\n", "\n")
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    hex::encode(h.finalize())
}

fn canonical_json_v6(v: &Value) -> String {
    match v {
        Value::Null => "null".to_string(),
        Value::Bool(b) => if *b { "true" } else { "false" }.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => serde_json::to_string(s).unwrap(),
        Value::Array(arr) => {
            let parts: Vec<String> = arr.iter().map(canonical_json_v6).collect();
            format!("[{}]", parts.join(","))
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let parts: Vec<String> = keys
                .into_iter()
                .map(|k| format!("{}:{}", serde_json::to_string(k).unwrap(), canonical_json_v6(&map[k])))
                .collect();
            format!("{{{}}}", parts.join(","))
        }
    }
}

fn normalize_path_v6(raw: &str) -> String {
    let mut p = if raw.is_empty() {
        "/".to_string()
    } else {
        raw.to_string()
    };
    while p.contains("//") {
        p = p.replace("//", "/");
    }
    if !p.starts_with('/') {
        p.insert(0, '/');
    }
    if p.len() > 1 && p.ends_with('/') {
        p.pop();
    }
    p
}

fn percent_decode_v6(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
        } else if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex_str) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex_str, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
            out.push(bytes[i]);
            i += 1;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).expect("valid utf-8 query component")
}

fn encode_uri_component_v6(s: &str) -> String {
    let mut out = String::new();
    for &b in s.as_bytes() {
        let unreserved = b.is_ascii_alphanumeric()
            || matches!(b, b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')');
        if unreserved {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

fn normalize_query_v6(raw: &str) -> String {
    let trimmed = raw.strip_prefix('?').unwrap_or(raw);
    if trimmed.is_empty() {
        return String::new();
    }
    let mut pairs: Vec<(String, String)> = trimmed
        .split('&')
        .filter(|part| !part.is_empty())
        .map(|part| match part.split_once('=') {
            Some((k, v)) => (percent_decode_v6(k), percent_decode_v6(v)),
            None => (percent_decode_v6(part), String::new()),
        })
        .collect();
    pairs.sort();
    pairs
        .into_iter()
        .map(|(k, v)| format!("{}={}", encode_uri_component_v6(&k), encode_uri_component_v6(&v)))
        .collect::<Vec<String>>()
        .join("&")
}

fn compute_request_binding_v6(input: &Value) -> (String, String) {
    let raw_body = input.get("rawBodyUtf8").and_then(|v| v.as_str()).unwrap_or("");
    let sealing_key = match input.get("sealingKey") {
        Some(Value::String(s)) => Value::String(s.clone()),
        _ => Value::Null,
    };
    let norm = serde_json::json!({
        "amount": input["amount"].as_str().unwrap(),
        "asset": input["asset"].as_str().unwrap(),
        "merchantScope": input["merchantScope"].as_str().unwrap(),
        "method": input["method"].as_str().unwrap().trim().to_ascii_uppercase(),
        "network": input["network"].as_str().unwrap(),
        "normalizedPath": normalize_path_v6(input["path"].as_str().unwrap()),
        "normalizedQuery": normalize_query_v6(input.get("query").and_then(|v| v.as_str()).unwrap_or("")),
        "operationId": input["operationId"].as_str().unwrap(),
        "payee": input["payee"].as_str().unwrap(),
        "rawBodySha256": sha256_hex(raw_body.as_bytes()),
        "scheme": input["scheme"].as_str().unwrap(),
        "sealingKey": sealing_key,
        "settlementStep": input["settlementStep"].as_str().unwrap(),
        "tenantScope": input["tenantScope"].as_str().unwrap(),
    });
    let preimage = format!("{}{}", V6_REQUEST_BINDING_PREFIX, canonical_json_v6(&norm));
    let digest = format!("sha256:{}", sha256_hex(preimage.as_bytes()));
    (preimage, digest)
}

fn validate_profile_v6(profile: &Value) -> Result<(), String> {
    let obj = profile
        .as_object()
        .ok_or_else(|| "UNDECLARED_OR_INVALID_PROFILE: not object".to_string())?;
    for req_field in ["profileId", "endpoint", "scheme", "paymentFlow", "profileDigest"] {
        let s = obj
            .get(req_field)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        if s.is_empty() {
            return Err(format!("UNDECLARED_OR_INVALID_PROFILE: missing {}", req_field));
        }
    }
    let branch = obj
        .get("newAuthorizationSameRequestBranch")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if branch != "strict-conflict" && branch != "stored-answer" {
        return Err("UNDECLARED_OR_INVALID_PROFILE: invalid branch".to_string());
    }
    let rp = obj
        .get("retryPolicy")
        .and_then(|v| v.as_object())
        .ok_or_else(|| "UNDECLARED_OR_INVALID_PROFILE: missing retryPolicy".to_string())?;
    let every = rp.get("retryEverySeconds").and_then(|v| v.as_i64()).unwrap_or(0);
    let limit = rp.get("retryLimitSeconds").and_then(|v| v.as_i64()).unwrap_or(0);
    if every <= 0 || limit < every {
        return Err("UNDECLARED_OR_INVALID_PROFILE: invalid retryPolicy".to_string());
    }
    let mut stripped = obj.clone();
    stripped.remove("profileDigest");
    let preimage = format!("{}{}", V6_PROFILE_DIGEST_PREFIX, canonical_json_v6(&Value::Object(stripped)));
    let expected = format!("sha256:{}", sha256_hex(preimage.as_bytes()));
    if obj["profileDigest"].as_str() != Some(expected.as_str()) {
        return Err("UNDECLARED_OR_INVALID_PROFILE: profileDigest mismatch".to_string());
    }
    Ok(())
}

fn is_valid_payment_id_v6(id: &str) -> bool {
    let len = id.len();
    (16..=128).contains(&len)
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

#[derive(Debug, PartialEq, Eq)]
struct Eip3009Decision {
    reservation_action: &'static str,
    eligible_for_release: bool,
    settlement_state: &'static str,
    http_status: u64,
    error: Option<&'static str>,
    outcome: &'static str,
}

fn retain_eip3009_v6(state: &'static str) -> Eip3009Decision {
    Eip3009Decision {
        reservation_action: "retain",
        eligible_for_release: false,
        settlement_state: state,
        http_status: 503,
        error: Some("payment_unresolved"),
        outcome: "undecided",
    }
}

fn verify_reservation_authorization_association_v6(bound: &Value, supplied: &Value) -> bool {
    let eq_ci = |k: &str| -> bool {
        match (bound.get(k).and_then(|v| v.as_str()), supplied.get(k).and_then(|v| v.as_str())) {
            (Some(a), Some(b)) if !a.trim().is_empty() && !b.trim().is_empty() => a.eq_ignore_ascii_case(b),
            _ => false,
        }
    };
    let eq_exact = |k: &str| -> bool {
        match (bound.get(k).and_then(|v| v.as_str()), supplied.get(k).and_then(|v| v.as_str())) {
            (Some(a), Some(b)) if !a.trim().is_empty() && !b.trim().is_empty() => a == b,
            _ => false,
        }
    };
    let eq_i64 = |k: &str| -> bool {
        match (bound.get(k).and_then(|v| v.as_i64()), supplied.get(k).and_then(|v| v.as_i64())) {
            (Some(a), Some(b)) => a == b,
            _ => false,
        }
    };
    eq_ci("network")
        && eq_ci("token")
        && eq_ci("from")
        && eq_ci("to")
        && eq_exact("value")
        && eq_ci("nonce")
        && eq_i64("validAfterSec")
        && eq_i64("validBeforeSec")
}

fn is_hex64_v6(s: &str) -> bool {
    s.strip_prefix("0x")
        .map(|h| h.len() == 64 && h.bytes().all(|b| b.is_ascii_hexdigit()))
        .unwrap_or(false)
}

fn evaluate_eip3009_v6(fx: &Value) -> Eip3009Decision {
    let cc = &fx["chainClock"];
    let auth = &fx["authorization"];
    let cr = &fx["chainRead"];

    // Require explicit authoritative evidence — missing/null/malformed fields NEVER coerce to false or release!
    let (Some(cc_fin), Some(cc_stale), Some(cr_fin), Some(cr_stale), Some(auth_state)) = (
        cc.get("finalized").and_then(|v| v.as_bool()),
        cc.get("staleChainSnapshot").and_then(|v| v.as_bool()),
        cr.get("finalized").and_then(|v| v.as_bool()),
        cr.get("stale").and_then(|v| v.as_bool()),
        cr.get("authorizationState").and_then(|v| v.as_bool()),
    ) else {
        return retain_eip3009_v6("unresolved_missing_or_malformed_evidence");
    };
    let (Some(obs_height), Some(block_time), Some(valid_after), Some(valid_before), Some(covered), Some(events)) = (
        cc.get("observedBlockHeight").and_then(|v| v.as_i64()),
        cc.get("blockTimeSec").and_then(|v| v.as_i64()),
        auth.get("validAfterSec").and_then(|v| v.as_i64()),
        auth.get("validBeforeSec").and_then(|v| v.as_i64()),
        cr.get("lookupCoveredThroughSec").and_then(|v| v.as_i64()),
        cr.get("events").and_then(|v| v.as_array()),
    ) else {
        return retain_eip3009_v6("unresolved_missing_or_malformed_evidence");
    };
    let (Some(net), Some(tok), Some(from), Some(to), Some(val), Some(nonce)) = (
        auth.get("network").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()),
        auth.get("token").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()),
        auth.get("from").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()),
        auth.get("to").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()),
        auth.get("value").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()),
        auth.get("nonce").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()),
    ) else {
        return retain_eip3009_v6("unresolved_missing_or_malformed_evidence");
    };
    if obs_height <= 0 || block_time <= 0 || covered <= 0 || valid_after <= 0 || valid_before <= valid_after {
        return retain_eip3009_v6("unresolved_missing_or_malformed_evidence");
    }

    // Rule 0b (#8058881237): Finalized RPC block-tag and same-finalized-block binding checks.
    let validate_block_tag = |raw: Option<&Value>, claimed_fin: bool| -> Option<&'static str> {
        match raw {
            None | Some(Value::Null) => None,
            Some(v) => match v.as_str() {
                Some("finalized") => None,
                Some("latest" | "safe" | "pending" | "earliest") => {
                    Some(if claimed_fin { "unresolved_contradictory_state" } else { "unknown" })
                }
                _ => Some("unresolved_missing_or_malformed_evidence"),
            },
        }
    };
    if let Some(err_s) = validate_block_tag(cc.get("blockTag"), cc_fin) {
        return retain_eip3009_v6(err_s);
    }
    if let Some(err_s) = validate_block_tag(cr.get("blockTag"), cr_fin) {
        return retain_eip3009_v6(err_s);
    }
    if let Some(raw_cr_h) = cr.get("observedBlockHeight") {
        if !raw_cr_h.is_null() {
            let Some(cr_h) = raw_cr_h.as_i64() else {
                return retain_eip3009_v6("unresolved_missing_or_malformed_evidence");
            };
            if cr_h <= 0 {
                return retain_eip3009_v6("unresolved_missing_or_malformed_evidence");
            }
            if cr_h != obs_height {
                return retain_eip3009_v6("unresolved_contradictory_state");
            }
        }
    }
    let has_cc_hash = cc.get("blockHash").map(|v| !v.is_null()).unwrap_or(false);
    let has_cr_hash = cr.get("blockHash").map(|v| !v.is_null()).unwrap_or(false);
    if has_cc_hash || has_cr_hash {
        let (Some(cc_h), Some(cr_h)) = (
            cc.get("blockHash").and_then(|v| v.as_str()).filter(|s| is_hex64_v6(s)),
            cr.get("blockHash").and_then(|v| v.as_str()).filter(|s| is_hex64_v6(s)),
        ) else {
            return retain_eip3009_v6("unresolved_missing_or_malformed_evidence");
        };
        if !cc_h.eq_ignore_ascii_case(cr_h) {
            return retain_eip3009_v6("unresolved_contradictory_state");
        }
    }

    // Rule 0c (#8062518297): Explicit queried (network, token, authorizer, nonce) identity binding.
    let is_evm_addr_v6 = |s: &str| {
        s.len() == 42 && s.starts_with("0x") && s[2..].bytes().all(|b| b.is_ascii_hexdigit())
    };
    if cr.get("ambiguousQueryIdentity").and_then(|v| v.as_bool()) == Some(true) {
        return retain_eip3009_v6("unresolved_missing_or_malformed_evidence");
    }
    let has_explicit_query_field = cr.get("queriedNetwork").is_some()
        || cr.get("queriedToken").is_some()
        || cr.get("queriedAuthorizer").is_some()
        || cr.get("queriedNonce").is_some();
    if has_explicit_query_field {
        let (Some(q_net), Some(q_tok), Some(q_auth), Some(q_nonce)) = (
            cr.get("queriedNetwork").and_then(|v| v.as_str()).map(|s| s.trim()).filter(|s| !s.is_empty()),
            cr.get("queriedToken").and_then(|v| v.as_str()).map(|s| s.trim()).filter(|s| is_evm_addr_v6(s)),
            cr.get("queriedAuthorizer").and_then(|v| v.as_str()).map(|s| s.trim()).filter(|s| is_evm_addr_v6(s)),
            cr.get("queriedNonce").and_then(|v| v.as_str()).map(|s| s.trim()).filter(|s| is_hex64_v6(s)),
        ) else {
            return retain_eip3009_v6("unresolved_missing_or_malformed_evidence");
        };
        if !q_net.eq_ignore_ascii_case(net.trim())
            || !q_tok.eq_ignore_ascii_case(tok.trim())
            || !q_auth.eq_ignore_ascii_case(from.trim())
            || !q_nonce.eq_ignore_ascii_case(nonce.trim())
        {
            return retain_eip3009_v6("unresolved_contradictory_state");
        }
    }

    if !cc_fin || cc_stale || !cr_fin || cr_stale {
        return retain_eip3009_v6("unknown");
    }
    if covered > block_time {
        return retain_eip3009_v6("unresolved_contradictory_state");
    }

    let want_net = net.to_ascii_lowercase();
    let want_tok = tok.to_ascii_lowercase();
    let want_from = from.to_ascii_lowercase();
    let want_to = to.to_ascii_lowercase();
    let want_nonce = nonce.to_ascii_lowercase();

    let mut finalized_target: Vec<&Value> = Vec::new();
    for ev in events {
        if ev.get("network").and_then(|v| v.as_str()).unwrap_or("").to_ascii_lowercase() == want_net
            && ev.get("token").and_then(|v| v.as_str()).unwrap_or("").to_ascii_lowercase() == want_tok
            && ev.get("authorizer").and_then(|v| v.as_str()).unwrap_or("").to_ascii_lowercase() == want_from
            && ev.get("nonce").and_then(|v| v.as_str()).unwrap_or("").to_ascii_lowercase() == want_nonce
        {
            // Strict boolean finality on every target event (rejects string "false"/"true" or null)
            let Some(fin) = ev.get("finalized").and_then(|v| v.as_bool()) else {
                return retain_eip3009_v6("unresolved_missing_or_malformed_evidence");
            };
            if fin {
                finalized_target.push(ev);
            }
        }
    }

    if !auth_state {
        if !finalized_target.is_empty() {
            return retain_eip3009_v6("unresolved_contradictory_state");
        }
        if block_time > valid_before && covered >= valid_before {
            return Eip3009Decision {
                reservation_action: "eligible_for_release",
                eligible_for_release: true,
                settlement_state: "confirmed_unused_expired",
                http_status: 402,
                error: Some("authorization_expired_unused"),
                outcome: "pass",
            };
        }
        return retain_eip3009_v6("unknown");
    }

    let mut used = 0usize;
    let mut canceled = 0usize;
    for ev in finalized_target {
        let ev_name = ev.get("event").and_then(|v| v.as_str()).unwrap_or("");
        if ev_name != "AuthorizationUsed" && ev_name != "AuthorizationCanceled" {
            continue;
        }
        let tx_ok = ev
            .get("txHash")
            .and_then(|v| v.as_str())
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
        let (Some(ev_height), Some(ev_time)) = (
            ev.get("blockNumber").and_then(|v| v.as_i64()),
            ev.get("blockTimeSec").and_then(|v| v.as_i64()),
        ) else {
            return retain_eip3009_v6("unresolved_missing_or_malformed_evidence");
        };
        if !tx_ok || ev_height <= 0 || ev_time <= 0 {
            return retain_eip3009_v6("unresolved_missing_or_malformed_evidence");
        }
        if ev_height > obs_height || ev_time > block_time || ev_time > covered {
            return retain_eip3009_v6("unresolved_contradictory_state");
        }
        if ev_name == "AuthorizationUsed" {
            // Strict ERC-3009 validity window: validAfter < event.blockTimeSec < validBefore
            if ev_time <= valid_after || ev_time >= valid_before {
                return retain_eip3009_v6("unresolved_contradictory_state");
            }
            let ev_to = ev["transferTo"].as_str().unwrap_or("").to_ascii_lowercase();
            let ev_val = ev["transferValue"].as_str().unwrap_or("");
            if ev_to == want_to && ev_val == val {
                used += 1;
            }
        } else if ev_name == "AuthorizationCanceled" {
            canceled += 1;
        }
    }
    if used == 1 && canceled == 0 {
        return Eip3009Decision {
            reservation_action: "preserve_paid_binding",
            eligible_for_release: false,
            settlement_state: "confirmed_settled",
            http_status: 200,
            error: None,
            outcome: "pass",
        };
    }
    if canceled == 1 && used == 0 {
        return Eip3009Decision {
            reservation_action: "eligible_for_release",
            eligible_for_release: true,
            settlement_state: "confirmed_canceled",
            http_status: 402,
            error: Some("authorization_canceled"),
            outcome: "pass",
        };
    }
    retain_eip3009_v6("unresolved_ambiguous_state")
}

fn validate_rail_policy_v6(policy: &Value) -> Result<(), String> {
    let obj = policy
        .as_object()
        .ok_or_else(|| "INVALID_RAIL_POLICY: not object".to_string())?;
    for req_field in ["policyId", "network", "policyDigest"] {
        let s = obj
            .get(req_field)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        if s.is_empty() {
            return Err(format!("INVALID_RAIL_POLICY: missing {}", req_field));
        }
    }
    let ver = obj.get("policyVersion").and_then(|v| v.as_i64()).unwrap_or(0);
    if ver <= 0 {
        return Err("INVALID_RAIL_POLICY: invalid policyVersion".to_string());
    }
    let mut stripped = obj.clone();
    stripped.remove("policyDigest");
    let preimage = format!("{}{}", V6_POLICY_DIGEST_PREFIX, canonical_json_v6(&Value::Object(stripped)));
    let expected = format!("sha256:{}", sha256_hex(preimage.as_bytes()));
    if obj["policyDigest"].as_str() != Some(expected.as_str()) {
        return Err("INVALID_RAIL_POLICY: policyDigest mismatch".to_string());
    }
    Ok(())
}

fn base64url_nopad_decode(input: &str) -> Result<Vec<u8>, String> {
    let val = |c: u8| -> Result<u8, String> {
        match c {
            b'A'..=b'Z' => Ok(c - b'A'),
            b'a'..=b'z' => Ok(c - b'a' + 26),
            b'0'..=b'9' => Ok(c - b'0' + 52),
            b'-' => Ok(62),
            b'_' => Ok(63),
            _ => Err(format!("invalid base64url byte {}", c)),
        }
    };
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity((bytes.len() * 3) / 4);
    let mut i = 0;
    while i < bytes.len() {
        let rem = bytes.len() - i;
        if rem == 1 {
            return Err("truncated base64url".to_string());
        }
        let a = val(bytes[i])? as u32;
        let b = val(bytes[i + 1])? as u32;
        out.push(((a << 2) | (b >> 4)) as u8);
        if rem >= 3 {
            let c = val(bytes[i + 2])? as u32;
            out.push((((b & 0x0f) << 4) | (c >> 2)) as u8);
            if rem >= 4 {
                let d = val(bytes[i + 3])? as u32;
                out.push((((c & 0x03) << 6) | d) as u8);
            }
        }
        i += 4;
    }
    Ok(out)
}

fn decode_cbor_text_register_data(hex_str: &str) -> Value {
    let buf = hex::decode(hex_str).expect("valid registerData hex");
    assert!(buf.len() >= 3 && buf[0] == 0x78 && usize::from(buf[1]) == buf.len() - 2);
    let text = std::str::from_utf8(&buf[2..]).expect("utf-8 registerData JSON");
    serde_json::from_str(text).expect("valid registerData JSON")
}

#[test]
fn verifies_x402_delivery_recovery_v6_and_fzdl_v2_offline() {
    let spec_dir = spec_conformance_dir();
    let v6_raw = read_utf8_lf(&spec_dir.join("x402-delivery-recovery-4774-v6.json"));
    let pack: Value = serde_json::from_str(&v6_raw).expect("valid v6 JSON");
    assert_eq!(pack["schema"].as_str(), Some("agent-os-x402-delivery-recovery-4774/v6"));

    // 1. Preserved v4 & v5 SHA-256 byte-for-byte
    let v4_file = pack["preservedBaselines"]["v4"]["file"].as_str().unwrap();
    let v5_file = pack["preservedBaselines"]["v5"]["file"].as_str().unwrap();
    assert_eq!(
        sha256_hex(read_utf8_lf(&spec_dir.join(v4_file)).as_bytes()),
        pack["preservedBaselines"]["v4"]["sha256Lf"].as_str().unwrap()
    );
    assert_eq!(
        sha256_hex(read_utf8_lf(&spec_dir.join(v5_file)).as_bytes()),
        pack["preservedBaselines"]["v5"]["sha256Lf"].as_str().unwrap()
    );

    // 2. All 5 declared profiles + malformed/undeclared negative controls
    let profiles = pack["profiles"].as_object().unwrap();
    assert_eq!(profiles.len(), 5);
    for (name, prof) in profiles {
        validate_profile_v6(prof).unwrap_or_else(|e| panic!("profile {} failed: {}", name, e));
    }
    let mut bad_prof = profiles["strictConflict"].clone();
    bad_prof["profileDigest"] = Value::String(format!("sha256:{}", "00".repeat(32)));
    assert!(validate_profile_v6(&bad_prof).is_err());
    let mut bad_ep = profiles["strictConflict"].clone();
    bad_ep["endpoint"] = Value::String(String::new());
    assert!(validate_profile_v6(&bad_ep).is_err());

    // 3. Canonical request-binding SHA-256 + canonical equivalence + all 11 single-field mutations (incl. sealingKey)
    let rb = &pack["requestBinding"];
    let (base_pre, base_dig) = compute_request_binding_v6(&rb["baseVector"]["input"]);
    assert_eq!(base_pre, rb["baseVector"]["expectedCanonicalPreimage"].as_str().unwrap());
    assert_eq!(base_dig, rb["baseVector"]["expectedRequestDigest"].as_str().unwrap());

    let (_, eq_dig) = compute_request_binding_v6(&rb["canonicalEquivalenceControl"]["input"]);
    assert_eq!(eq_dig, base_dig);
    assert_eq!(eq_dig, rb["canonicalEquivalenceControl"]["expectedRequestDigest"].as_str().unwrap());

    let mutations = rb["fieldMutations"].as_array().unwrap();
    assert_eq!(mutations.len(), 11);
    for m in mutations {
        let (pre, dig) = compute_request_binding_v6(&m["input"]);
        assert_eq!(pre, m["expectedCanonicalPreimage"].as_str().unwrap());
        assert_eq!(dig, m["expectedRequestDigest"].as_str().unwrap());
        assert_ne!(dig, base_dig);
    }

    // 4. Exact 20 cases (V6-01..V6-20), 6 initial upstream subset, 16 faults, and null-observation checks
    let cases = pack["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 20);
    let mut seen = BTreeSet::new();
    let mut upstream_subset = 0usize;
    for (idx, c) in cases.iter().enumerate() {
        let id = c["id"].as_str().unwrap();
        assert_eq!(id, format!("V6-{:02}", idx + 1));
        assert!(seen.insert(id.to_string()));
        if c["initialUpstreamSubset"].as_bool().unwrap_or(false) {
            upstream_subset += 1;
        }
    }
    assert_eq!(upstream_subset, 6);
    assert_eq!(pack["injectedFaults"].as_array().unwrap().len(), 19);

    let fizzl_obs = &pack["evidenceCatalog"]["agentOsFizzlTestnet"]["observed"];
    for key in ["handlerRuns", "completedExecutions", "answersServed", "droppedOriginalBodySha256"] {
        assert!(fizzl_obs.get(key).map(|v| v.is_null()).unwrap_or(false), "observed.{} must be JSON null", key);
    }
    assert_eq!(
        pack["evidenceCatalog"]["selliksssClearanceComparison"]["countedAsAgentOsResult"].as_bool(),
        Some(false)
    );
    let base_cat = &pack["evidenceCatalog"]["fizzlBaseMarginObservations"];
    assert_eq!(base_cat["executionMode"].as_str(), Some("captured-public-evidence"));
    assert_eq!(base_cat["countedAsAgentOsResult"].as_bool(), Some(false));
    assert_eq!(base_cat["countsTowardIndependentRecoveryRuns"].as_bool(), Some(false));
    assert_eq!(base_cat["additionalLiveRecoveryCases"].as_u64(), Some(0));
    assert_eq!(base_cat["qualifications"].as_array().unwrap().len(), 5);
    for null_key in ["exactTransferSelected", "intendedTerms", "buyerReceipt"] {
        assert!(
            base_cat["observed"].get(null_key).map(|v| v.is_null()).unwrap_or(false),
            "fizzlBaseMarginObservations.observed.{} must be JSON null",
            null_key
        );
    }
    assert_eq!(base_cat["observed"]["durableRecheckEstablished"].as_bool(), Some(false));
    assert_eq!(base_cat["observed"]["liveRecoveryCasesAdded"].as_u64(), Some(0));

    let recheck_cat = &pack["evidenceCatalog"]["fizzlBaseRecheckObservations"];
    assert_eq!(recheck_cat["executionMode"].as_str(), Some("captured-public-evidence"));
    assert_eq!(recheck_cat["countedAsAgentOsResult"].as_bool(), Some(false));
    assert_eq!(recheck_cat["countsTowardIndependentRecoveryRuns"].as_bool(), Some(false));
    assert_eq!(recheck_cat["additionalLiveRecoveryCases"].as_u64(), Some(0));
    assert_eq!(recheck_cat["qualifications"].as_array().unwrap().len(), 5);
    assert!(recheck_cat["observed"]["buyerReceipt"].is_null());
    assert_eq!(recheck_cat["observed"]["settlementVanishedLiveCount"].as_u64(), Some(0));
    assert_eq!(recheck_cat["observed"]["liveRecoveryCasesAdded"].as_u64(), Some(0));

    let live_replay_cat = &pack["evidenceCatalog"]["fizzlBaseLiveReplayObservations"];
    assert_eq!(live_replay_cat["executionMode"].as_str(), Some("captured-public-evidence"));
    assert_eq!(live_replay_cat["countedAsAgentOsResult"].as_bool(), Some(false));
    assert_eq!(live_replay_cat["countsTowardIndependentRecoveryRuns"].as_bool(), Some(false));
    assert_eq!(live_replay_cat["additionalLiveRecoveryCases"].as_u64(), Some(0));
    assert_eq!(
        live_replay_cat["observationsSha256Lf"].as_str(),
        Some("ff306ea134ab5aaf0342464f79cfa697fc64691cb363880e64a23598e69961b1")
    );
    assert_eq!(
        live_replay_cat["correctionsSha256Lf"].as_str(),
        Some("dfe5875842f77e941fd952653948762622fe7087a31c6ffabb585a086329c1f5")
    );
    assert_eq!(live_replay_cat["observed"]["purchasesVerified"].as_u64(), Some(5));
    assert_eq!(live_replay_cat["observed"]["consumedOriginalAuthorizations"].as_u64(), Some(5));
    assert_eq!(live_replay_cat["observed"]["unusedReplacementAuthorizationsAfterExpiry"].as_u64(), Some(4));
    assert_eq!(live_replay_cat["observed"]["totalMicroUsdc"].as_str(), Some("34000"));
    assert_eq!(live_replay_cat["observed"]["additionalOutgoingTransfers"].as_u64(), Some(0));
    assert_eq!(live_replay_cat["observed"]["receiptRpcNodesAgreed"].as_u64(), Some(2));
    assert_eq!(live_replay_cat["observed"]["walletAddressesAndRawNoncesRedacted"].as_bool(), Some(true));
    assert_eq!(
        live_replay_cat["observed"]["fizzlReportedApplicationBehaviorsObservedOnWireByAgentOs"].as_bool(),
        Some(false)
    );
    assert_eq!(
        live_replay_cat["observed"]["unpaidRetentionExpiredProbesPresentInRun51668237938"].as_bool(),
        Some(false)
    );
    assert_eq!(live_replay_cat["observed"]["liveRecoveryCasesAdded"].as_u64(), Some(0));

    // 5. Portable identifier validation & bounded retry schedule math (t=0,3,6,9)
    let too_long = "a".repeat(129);
    for bad in ["", "short_id", "pay_bad$char_123456", too_long.as_str()] {
        assert!(!is_valid_payment_id_v6(bad));
    }
    assert!(is_valid_payment_id_v6("pay_v6_valid_control_016"));
    let mut attempts = vec![1000i64];
    let mut last = 1000i64;
    while last + 3 <= 1010 {
        last += 3;
        attempts.push(last);
    }
    assert_eq!(attempts, vec![1000, 1003, 1006, 1009]);

    // 6. All 10 EIP-3009 settlement uncertainty, false-match, missing/contradictory evidence, event-window/position & association fixtures
    let fixtures = pack["eip3009SettlementUncertainty"]["fixtures"].as_array().unwrap();
    assert_eq!(fixtures.len(), 10);
    let mut used_fx: Option<&Value> = None;
    let mut canceled_fx: Option<&Value> = None;
    let mut expired_fx: Option<&Value> = None;
    for fx in fixtures {
        if fx["id"].as_str() == Some("eip3009-authorization-used") {
            used_fx = Some(fx);
        }
        if fx["id"].as_str() == Some("eip3009-authorization-canceled") {
            canceled_fx = Some(fx);
        }
        if fx["id"].as_str() == Some("eip3009-unused-after-verified-expiry") {
            expired_fx = Some(fx);
        }
        let got = evaluate_eip3009_v6(fx);
        let exp = &fx["expectedDecision"];
        assert_eq!(got.reservation_action, exp["reservationAction"].as_str().unwrap(), "fixture {}", fx["id"]);
        assert_eq!(got.eligible_for_release, exp["eligibleForRelease"].as_bool().unwrap(), "fixture {}", fx["id"]);
        assert_eq!(got.settlement_state, exp["settlementState"].as_str().unwrap(), "fixture {}", fx["id"]);
        assert_eq!(got.http_status, exp["httpStatus"].as_u64().unwrap(), "fixture {}", fx["id"]);
        assert_eq!(got.error, exp["error"].as_str(), "fixture {}", fx["id"]);
        assert_eq!(got.outcome, exp["outcome"].as_str().unwrap(), "fixture {}", fx["id"]);
        if fx["subcase"].as_str() == Some("V6-15.eip3009-false-match") {
            let mut fx_true = fx.clone();
            fx_true["chainRead"]["authorizationState"] = Value::Bool(true);
            let dec_true = evaluate_eip3009_v6(&fx_true);
            assert_eq!(dec_true.settlement_state, "unresolved_ambiguous_state");
            assert_eq!(dec_true.http_status, 503);
        }
    }
    // Missing/malformed, contradictory & Astra Group-1 event-window/position/finality/txHash/height negative controls in Rust
    let exp_fx = expired_fx.expect("eip3009-unused-after-verified-expiry");
    let use_fx = used_fx.expect("eip3009-authorization-used");
    let can_fx = canceled_fx.expect("eip3009-authorization-canceled");

    // Positive check: shipped eip3009-authorization-used event sits strictly inside (validAfterSec, validBeforeSec)
    let used_ev_time = use_fx["chainRead"]["events"][0]["blockTimeSec"].as_i64().unwrap();
    assert!(used_ev_time > use_fx["authorization"]["validAfterSec"].as_i64().unwrap());
    assert!(used_ev_time < use_fx["authorization"]["validBeforeSec"].as_i64().unwrap());

    let mut omitted = exp_fx.clone();
    omitted["chainRead"].as_object_mut().unwrap().remove("authorizationState");
    let dec_omitted = evaluate_eip3009_v6(&omitted);
    assert!(!dec_omitted.eligible_for_release && dec_omitted.http_status == 503 && dec_omitted.settlement_state == "unresolved_missing_or_malformed_evidence");

    let mut string_state = exp_fx.clone();
    string_state["chainRead"]["authorizationState"] = Value::String("false".to_string());
    let dec_str = evaluate_eip3009_v6(&string_state);
    assert!(!dec_str.eligible_for_release && dec_str.http_status == 503 && dec_str.settlement_state == "unresolved_missing_or_malformed_evidence");

    let mut future_cov = exp_fx.clone();
    let bt = exp_fx["chainClock"]["blockTimeSec"].as_i64().unwrap();
    future_cov["chainRead"]["lookupCoveredThroughSec"] = Value::Number((bt + 60).into());
    let dec_cov = evaluate_eip3009_v6(&future_cov);
    assert!(!dec_cov.eligible_for_release && dec_cov.http_status == 503 && dec_cov.settlement_state == "unresolved_contradictory_state");

    // Group-1.1: AuthorizationUsed outside validity window
    let mut use_outside = use_fx.clone();
    use_outside["chainRead"]["events"][0]["blockTimeSec"] =
        Value::Number((use_fx["authorization"]["validBeforeSec"].as_i64().unwrap() + 10).into());
    assert_eq!(evaluate_eip3009_v6(&use_outside).settlement_state, "unresolved_contradictory_state");

    // Group-1.2: AuthorizationUsed after observed height
    let mut use_after_h = use_fx.clone();
    use_after_h["chainRead"]["events"][0]["blockNumber"] =
        Value::Number((use_fx["chainClock"]["observedBlockHeight"].as_i64().unwrap() + 5).into());
    assert_eq!(evaluate_eip3009_v6(&use_after_h).settlement_state, "unresolved_contradictory_state");

    // Group-1.3: AuthorizationCanceled after observed height
    let mut can_after_h = can_fx.clone();
    can_after_h["chainRead"]["events"][0]["blockNumber"] =
        Value::Number((can_fx["chainClock"]["observedBlockHeight"].as_i64().unwrap() + 5).into());
    assert_eq!(evaluate_eip3009_v6(&can_after_h).settlement_state, "unresolved_contradictory_state");

    // Group-1.4: AuthorizationCanceled after observed time
    let mut can_after_t = can_fx.clone();
    can_after_t["chainRead"]["events"][0]["blockTimeSec"] =
        Value::Number((can_fx["chainClock"]["blockTimeSec"].as_i64().unwrap() + 10).into());
    assert_eq!(evaluate_eip3009_v6(&can_after_t).settlement_state, "unresolved_contradictory_state");

    // Group-1.5: Unlocated expiry read (missing observedBlockHeight)
    let mut unlocated = exp_fx.clone();
    unlocated["chainClock"].as_object_mut().unwrap().remove("observedBlockHeight");
    assert_eq!(evaluate_eip3009_v6(&unlocated).settlement_state, "unresolved_missing_or_malformed_evidence");

    // Group-1.6: Event finality as string "false"
    let mut str_fin = can_fx.clone();
    str_fin["chainRead"]["events"][0]["finalized"] = Value::String("false".to_string());
    assert_eq!(evaluate_eip3009_v6(&str_fin).settlement_state, "unresolved_missing_or_malformed_evidence");

    // Group-1.7: AuthorizationUsed missing txHash
    let mut missing_tx = use_fx.clone();
    missing_tx["chainRead"]["events"][0]["txHash"] = Value::String(String::new());
    assert_eq!(evaluate_eip3009_v6(&missing_tx).settlement_state, "unresolved_missing_or_malformed_evidence");

    // #8058881237 direct EIP-3009 negative controls: non-finalized RPC tag & mismatched block height/hash
    let mut latest_tag_fx = exp_fx.clone();
    latest_tag_fx["chainClock"]["blockTag"] = Value::String("latest".to_string());
    latest_tag_fx["chainRead"]["blockTag"] = Value::String("latest".to_string());
    let dec_latest_tag = evaluate_eip3009_v6(&latest_tag_fx);
    assert!(!dec_latest_tag.eligible_for_release && dec_latest_tag.settlement_state == "unresolved_contradictory_state");

    let mut diff_height_fx = exp_fx.clone();
    diff_height_fx["chainClock"]["blockTag"] = Value::String("finalized".to_string());
    diff_height_fx["chainRead"]["blockTag"] = Value::String("finalized".to_string());
    diff_height_fx["chainRead"]["observedBlockHeight"] =
        Value::Number((exp_fx["chainClock"]["observedBlockHeight"].as_i64().unwrap() - 1).into());
    let dec_diff_h = evaluate_eip3009_v6(&diff_height_fx);
    assert!(!dec_diff_h.eligible_for_release && dec_diff_h.settlement_state == "unresolved_contradictory_state");

    let mut diff_hash_fx = exp_fx.clone();
    diff_hash_fx["chainClock"]["blockTag"] = Value::String("finalized".to_string());
    diff_hash_fx["chainRead"]["blockTag"] = Value::String("finalized".to_string());
    diff_hash_fx["chainClock"]["blockHash"] =
        Value::String("0x1050105010501050105010501050105010501050105010501050105010501050".to_string());
    diff_hash_fx["chainRead"]["blockHash"] =
        Value::String("0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef".to_string());
    let dec_diff_hash = evaluate_eip3009_v6(&diff_hash_fx);
    assert!(!dec_diff_hash.eligible_for_release && dec_diff_hash.settlement_state == "unresolved_contradictory_state");

    // Reservation-to-fixture authorization association checks in Rust
    assert!(verify_reservation_authorization_association_v6(&use_fx["authorization"], &use_fx["authorization"]));
    assert!(!verify_reservation_authorization_association_v6(&use_fx["authorization"], &exp_fx["authorization"]));
    for (field, val) in [
        ("from", "0x9999999999999999999999999999999999999999"),
        ("token", "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"),
        ("network", "eip155:8453"),
    ] {
        let mut altered = use_fx["authorization"].clone();
        altered[field] = Value::String(val.to_string());
        assert!(!verify_reservation_authorization_association_v6(&use_fx["authorization"], &altered));
    }

    // 6b. Portable Rust validation of 3 sealed rail policies & all 28 proposed #4774 policy/finality/recheck/mirror scenarios
    let pfs = &pack["policyAndFinalityScenarios"];
    let rail_policies = pfs["policies"].as_object().unwrap();
    assert_eq!(rail_policies.len(), 3);
    for (name, pol) in rail_policies {
        validate_rail_policy_v6(pol).unwrap_or_else(|e| panic!("rail policy {} failed: {}", name, e));
    }
    let mut bad_pol = rail_policies["demo-evm-v1"].clone();
    bad_pol["policyDigest"] = Value::String(format!("sha256:{}", "00".repeat(32)));
    assert!(validate_rail_policy_v6(&bad_pol).is_err());

    let pfs_scenarios = pfs["scenarios"].as_array().unwrap();
    assert_eq!(pfs_scenarios.len(), 28);
    let pfs_negatives = pfs["policyNegativeControls"].as_array().unwrap();
    assert_eq!(pfs_negatives.len(), 10);
    let eval_margin = |observed: i64, op: &str, margin: i64| -> bool {
        if op == ">=" {
            observed >= margin
        } else {
            observed > margin
        }
    };
    let eval_policy_scenario = |sc: &Value| {
        let id = sc["id"].as_str().unwrap();
        let g = &sc["given"];
        let e = &sc["expect"];
        if id == "profile-change" {
            let old_p = &rail_policies[g["storedProfile"].as_str().unwrap()]["release"];
            let cur_p = &rail_policies[g["currentProfile"].as_str().unwrap()]["release"];
            let age = g["eventAgeSeconds"].as_i64().unwrap();
            assert_eq!(
                eval_margin(age, old_p["operator"].as_str().unwrap(), old_p["margin"].as_i64().unwrap()),
                e["originalPolicyReleaseEligible"].as_bool().unwrap()
            );
            assert_eq!(
                eval_margin(age, cur_p["operator"].as_str().unwrap(), cur_p["margin"].as_i64().unwrap()),
                e["currentPolicyReleaseEligible"].as_bool().unwrap()
            );
            assert_eq!(e["regradeOldDecision"].as_bool(), Some(false));
        } else if id.starts_with("provisional-") {
            let served_block = g.get("servedAtBlock").and_then(|v| v.as_i64());
            let recheck_block = g.get("recheckBlock").and_then(|v| v.as_i64());
            // Supporting chain position is REQUIRED before superseding paid_provisional!
            let valid_pos = match (served_block, recheck_block) {
                (Some(sb), Some(rb)) => sb > 0 && rb > 0 && rb >= sb,
                _ => false,
            };
            let appended = match (g["recheckResult"].as_str().unwrap_or(""), valid_pos) {
                ("confirmed", true) => "paid_confirmed",
                ("vanished_with_evidence", true) => "settlement_vanished",
                _ => "unresolved",
            };
            assert_eq!(appended, e["append"].as_str().unwrap(), "scenario {}", id);
            assert!(g["recheckAt"].as_i64().unwrap() <= g["recheckDue"].as_i64().unwrap());
            // Preserve actual observedAtSec or None — NEVER infer from recheckDue!
            if let Some(want_obs) = e.get("servedObservedAtSec").and_then(|v| v.as_i64()) {
                assert_eq!(g.get("servedObservedAtSec").and_then(|v| v.as_i64()), Some(want_obs));
            }
            assert_eq!(e["retainOriginalMark"].as_bool(), Some(true));
            assert_eq!(e["servedFactPreserved"].as_bool(), Some(true));
            assert_eq!(e["buyerFault"].as_bool(), Some(false));
            assert_eq!(e["newExecution"].as_bool(), Some(false));
        } else if id == "unreadable-past-bound" {
            let past = g["observedAt"].as_i64().unwrap() > g["held_until"].as_i64().unwrap();
            let allow = g["policyAllowsReuse"].as_bool().unwrap();
            let rec = if past && allow { "expired_unknown" } else { "held_unknown" };
            assert_eq!(rec, e["record"].as_str().unwrap());
            assert_eq!(e["provenFree"].as_bool(), Some(false));
            assert_eq!(past && allow, e["retainPriorBoundOnReuse"].as_bool().unwrap());
        } else if id.starts_with("resolution-") {
            assert_eq!(g["initialStatus"].as_i64(), Some(409));
            assert_eq!(g["transactionPointer"].as_bool(), Some(true));
            let deadline = g["deadlineSec"].as_i64().unwrap();
            let elapsed = g["elapsedSec"].as_i64().unwrap();
            assert!(deadline > 0 && elapsed >= 0);
            // Accept ONLY explicit verified_redelivery or verified_refund as passing within deadline!
            let grade = match g.get("resolution").and_then(|v| v.as_str()) {
                Some("verified_redelivery") | Some("verified_refund") => {
                    if elapsed <= deadline { "pass" } else { "fail" }
                }
                _ => {
                    if elapsed > deadline { "fail" } else { "undecided" }
                }
            };
            assert_eq!(grade, e["gradeAgainstDeadline"].as_str().unwrap(), "scenario {}", id);
            assert_eq!(e["retainResolutionHistory"].as_bool(), Some(true));
        } else if id.starts_with("mirror-") {
            if g.get("sameFullTransactionId").and_then(|v| v.as_bool()) == Some(true) {
                let success = g["records"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|r| r.as_str() == Some("SUCCESS"));
                assert_eq!(success, e["successObserved"].as_bool().unwrap());
                assert_eq!(e["absenceEstablished"].as_bool(), Some(false));
            } else {
                let m_success = g.get("matchingSuccess").and_then(|v| v.as_bool());
                let (absence, reason) = if m_success == Some(true) {
                    (false, "success_observed")
                } else {
                    match (
                        g.get("validStart").and_then(|v| v.as_i64()),
                        g.get("validDuration").and_then(|v| v.as_i64()),
                        g.get("coverageStart").and_then(|v| v.as_i64()),
                        g.get("coverageThrough").and_then(|v| v.as_i64()),
                        m_success,
                    ) {
                        (Some(vs), Some(vd), Some(cs), Some(ce), Some(false))
                            if vs >= 0 && vd > 0 && cs >= 0 && ce >= cs && cs <= vs && ce > (vs + vd) =>
                        {
                            (true, "complete_coverage")
                        }
                        _ => (false, "incomplete_coverage"),
                    }
                };
                assert_eq!(absence, e["absenceEstablished"].as_bool().unwrap(), "scenario {}", id);
                assert_eq!(reason, e["reason"].as_str().unwrap(), "scenario {}", id);
            }
        } else {
            let pol_rel = &rail_policies[g["profile"].as_str().unwrap()]["release"];
            let branch = g["branch"].as_str().unwrap();
            let obs_time = g["observedBlockTime"].as_i64().unwrap();
            let anchor = if branch == "unused_expiry" {
                g["validBefore"].as_i64().unwrap()
            } else {
                g["eventBlockTime"].as_i64().unwrap()
            };
            let recomputed = obs_time - anchor;
            let disagreement = g
                .get("headerObservedSeconds")
                .and_then(|v| v.as_i64())
                .map(|h| h != recomputed)
                .unwrap_or(false);

            let obs_block = g.get("observedBlock").and_then(|v| v.as_i64());
            let ev_block = g.get("eventBlock").and_then(|v| v.as_i64());
            let obs_block_valid = obs_block.map(|b| b > 0).unwrap_or(false);
            let position_valid = if branch == "unused_expiry" {
                g.get("observedBlock").is_none() || obs_block_valid
            } else {
                match (obs_block, ev_block) {
                    (Some(ob), Some(eb)) => ob > 0 && eb > 0 && eb <= ob,
                    _ => false,
                }
            };

            // Explicit branch prerequisites — NEVER default cancelled authorization checks to true!
            let prereq_valid = position_valid
                && match branch {
                    "unused_expiry" => {
                        g.get("authorizationState").and_then(|v| v.as_bool()) == Some(false)
                            && g.get("fullCoverage").and_then(|v| v.as_bool()) == Some(true)
                    }
                    "used_for_other_transfer" => {
                        g.get("authorizationState").and_then(|v| v.as_bool()) == Some(true)
                            && g.get("matchesNetworkTokenAuthorizerNonce").and_then(|v| v.as_bool()) == Some(true)
                            && g.get("transferMatchesOrder").and_then(|v| v.as_bool()) == Some(false)
                    }
                    "cancelled" => {
                        g.get("authorizationState").and_then(|v| v.as_bool()) == Some(true)
                            && g.get("matchesNetworkTokenAuthorizerNonce").and_then(|v| v.as_bool()) == Some(true)
                    }
                    _ => false,
                };
            let eligible = prereq_valid
                && recomputed >= 0
                && eval_margin(
                    recomputed,
                    pol_rel["operator"].as_str().unwrap(),
                    pol_rel["margin"].as_i64().unwrap(),
                )
                && (branch != "unused_expiry" || obs_block_valid);
            let verdict = if !prereq_valid || recomputed < 0 {
                "unresolved"
            } else if eligible {
                "eligible_under_policy"
            } else {
                "pending_finality"
            };
            if let Some(w) = e.get("policyReleaseEligible").and_then(|v| v.as_bool()) {
                assert_eq!(eligible, w, "scenario {} eligible", id);
            }
            if let Some(w) = e.get("verdict").and_then(|v| v.as_str()) {
                assert_eq!(verdict, w, "scenario {} verdict", id);
            }
            if let Some(w) = e.get("recomputedSeconds").and_then(|v| v.as_i64()) {
                assert_eq!(recomputed, w, "scenario {} recomputedSeconds", id);
            }
            if let Some(w) = e.get("reportDisagreement").and_then(|v| v.as_bool()) {
                assert_eq!(disagreement, w, "scenario {} reportDisagreement", id);
            }
        }
    };
    for sc in pfs_scenarios {
        eval_policy_scenario(sc);
    }
    for nc in pfs_negatives {
        eval_policy_scenario(nc);
    }

    // 6c. Dedicated this_payment comparisons (10) & fail-closed negative controls (8) in Rust
    struct ThisPaymentEval {
        recomputed_seconds: i64,
        report_disagreement: bool,
        margin_satisfied: bool,
        verdict: &'static str,
        exact_transfer_selection_verified: bool,
        policy_release_eligible: bool,
        proves_protocol_finality: bool,
        establishes_durable_recheck: bool,
        establishes_buyer_receipt: bool,
    }
    let eval_this_payment = |g: &Value| -> ThisPaymentEval {
        let prof_name = g["profile"].as_str().unwrap();
        let pol = &rail_policies[prof_name];
        validate_rail_policy_v6(pol).unwrap_or_else(|e| panic!("rail policy {} failed: {}", prof_name, e));
        let pol_rel = &pol["release"];
        let op = pol_rel["operator"].as_str().unwrap();
        let margin = pol_rel["margin"].as_i64().unwrap();

        let branch = g.get("branch").and_then(|v| v.as_str()).unwrap_or("");
        let obs_time = g.get("observedBlockTime").and_then(|v| v.as_i64());
        let ev_time = g.get("eventBlockTime").and_then(|v| v.as_i64());
        let mode = match g.get("comparisonMode") {
            None => "full_payment_match",
            Some(v) => v.as_str().unwrap_or("invalid"),
        };
        let (obs_t, ev_t) = match (branch == "this_payment", obs_time, ev_time) {
            (true, Some(ot), Some(et)) => (ot, et),
            _ => {
                return ThisPaymentEval {
                    recomputed_seconds: -1,
                    report_disagreement: true,
                    margin_satisfied: false,
                    verdict: "unresolved",
                    exact_transfer_selection_verified: false,
                    policy_release_eligible: false,
                    proves_protocol_finality: false,
                    establishes_durable_recheck: false,
                    establishes_buyer_receipt: false,
                };
            }
        };
        let recomputed = obs_t - ev_t;
        let disagreement = g
            .get("headerObservedSeconds")
            .and_then(|v| v.as_i64())
            .map(|h| h != recomputed)
            .unwrap_or(false);
        let position_valid = match (
            g.get("observedBlock").and_then(|v| v.as_i64()),
            g.get("eventBlock").and_then(|v| v.as_i64()),
        ) {
            (Some(ob), Some(eb)) => ob > 0 && eb > 0 && eb <= ob,
            _ => false,
        };
        let prereq_valid = position_valid
            && match mode {
                "full_payment_match" => {
                    g.get("authorizationState").and_then(|v| v.as_bool()) == Some(true)
                        && g.get("matchesNetworkTokenAuthorizerNonce").and_then(|v| v.as_bool()) == Some(true)
                        && g.get("transferMatchesOrder").and_then(|v| v.as_bool()) == Some(true)
                }
                "arithmetic_time_only" => {
                    let opt_true = |k: &str| match g.get(k) {
                        None => true,
                        Some(v) => v.as_bool() == Some(true),
                    };
                    opt_true("authorizationState")
                        && opt_true("matchesNetworkTokenAuthorizerNonce")
                        && opt_true("transferMatchesOrder")
                }
                _ => false,
            };
        let unresolved = !prereq_valid || recomputed < 0;
        let raw_margin = eval_margin(recomputed, op, margin);
        let verdict = if unresolved {
            "unresolved"
        } else if raw_margin {
            "paid"
        } else {
            "paid_provisional"
        };
        ThisPaymentEval {
            recomputed_seconds: recomputed,
            report_disagreement: disagreement,
            margin_satisfied: !unresolved && raw_margin,
            verdict,
            exact_transfer_selection_verified: !unresolved && mode == "full_payment_match",
            policy_release_eligible: false,
            proves_protocol_finality: false,
            establishes_durable_recheck: false,
            establishes_buyer_receipt: false,
        }
    };
    let check_this_payment = |id: &str, g: &Value, e: &Value| {
        let res = eval_this_payment(g);
        assert!(!res.policy_release_eligible, "this_payment {} policyReleaseEligible", id);
        assert!(!res.proves_protocol_finality, "this_payment {} provesProtocolFinality", id);
        assert!(!res.establishes_durable_recheck, "this_payment {} establishesDurableRecheck", id);
        assert!(!res.establishes_buyer_receipt, "this_payment {} establishesBuyerReceipt", id);
        if let Some(w) = e.get("recomputedSeconds").and_then(|v| v.as_i64()) {
            assert_eq!(res.recomputed_seconds, w, "this_payment {} recomputedSeconds", id);
        }
        if let Some(w) = e.get("reportDisagreement").and_then(|v| v.as_bool()) {
            assert_eq!(res.report_disagreement, w, "this_payment {} reportDisagreement", id);
        }
        if let Some(w) = e.get("marginSatisfied").and_then(|v| v.as_bool()) {
            assert_eq!(res.margin_satisfied, w, "this_payment {} marginSatisfied", id);
        }
        if let Some(w) = e.get("verdict").and_then(|v| v.as_str()) {
            assert_eq!(res.verdict, w, "this_payment {} verdict", id);
        }
        if let Some(w) = e.get("exactTransferSelectionVerified").and_then(|v| v.as_bool()) {
            assert_eq!(
                res.exact_transfer_selection_verified, w,
                "this_payment {} exactTransferSelectionVerified",
                id
            );
        }
    };
    let tp_comparisons = pfs["thisPaymentComparisons"].as_array().unwrap();
    let tp_negatives = pfs["thisPaymentNegativeControls"].as_array().unwrap();
    assert_eq!(tp_comparisons.len(), 10);
    assert_eq!(tp_negatives.len(), 8);
    for sc in tp_comparisons.iter().chain(tp_negatives.iter()) {
        check_this_payment(sc["id"].as_str().unwrap(), &sc["given"], &sc["expect"]);
    }

    // 6d. Separate offline Base Mainnet margin observations verification (8 blocks, 3 authState=false, 7 margins, 5 qualifications)
    let base_ev_dir = spec_dir.join("evidence").join("base-margin-2026-12-24");
    let base_manifest: Value = serde_json::from_str(&read_utf8_lf(&base_ev_dir.join("manifest.json"))).unwrap();
    assert_eq!(base_manifest["schema"].as_str(), Some("agent-os-x402-base-margin-observations/v1"));
    assert_eq!(
        base_manifest["evidenceClassification"]["executionMode"].as_str(),
        Some("captured-public-evidence")
    );
    assert_eq!(
        base_manifest["evidenceClassification"]["countsTowardIndependentRecoveryRuns"].as_bool(),
        Some(false)
    );
    assert_eq!(
        base_manifest["evidenceClassification"]["countedAsAgentOsResult"].as_bool(),
        Some(false)
    );
    assert_eq!(
        base_manifest["evidenceClassification"]["additionalLiveRecoveryCases"].as_u64(),
        Some(0)
    );
    for (fname, meta) in base_manifest["files"].as_object().unwrap() {
        let raw = read_utf8_lf(&base_ev_dir.join(fname));
        assert_eq!(raw.len() as u64, meta["bytes"].as_u64().unwrap());
        let got_sha = sha256_hex(raw.as_bytes());
        assert_eq!(got_sha, meta["sha256"].as_str().unwrap());
        if fname == "observations.json" {
            assert_eq!(got_sha, base_cat["observationsSha256Lf"].as_str().unwrap());
        }
    }
    let base_obs: Value = serde_json::from_str(&read_utf8_lf(&base_ev_dir.join("observations.json"))).unwrap();
    let prof_id = base_obs["profile"].as_str().unwrap();
    assert_eq!(
        rail_policies[prof_id]["policyDigest"].as_str(),
        base_manifest["pinnedRailPolicy"]["policyDigest"].as_str()
    );
    assert_eq!(base_obs["preparedAtUtc"], base_manifest["preparedAtUtc"]);
    assert_eq!(base_obs["source"], base_manifest["source"]["referenceComment"]);
    assert_eq!(base_obs["v6Engine"], base_manifest["source"]["v6EnginePin"]);
    assert_eq!(base_obs["network"], base_manifest["pinnedRailPolicy"]["network"]);
    assert_eq!(base_obs["contract"], base_manifest["pinnedRailPolicy"]["contract"]);
    assert_eq!(
        base_obs["expiryInput"]["address"].as_str(),
        Some("0x2e4f4a4fcef47bdf5fe6587c171b251a126abe64")
    );
    assert_eq!(
        base_obs["expiryInput"]["nonce"].as_str(),
        Some("0xebd4465b96495175d62c713e5c68764402dd4b864c9c6bc985d41f81ce53b7c2")
    );
    let valid_before = base_obs["expiryInput"]["validBefore"].as_i64().unwrap();
    assert_eq!(valid_before, base_manifest["expectedCounts"]["expiryValidBefore"].as_i64().unwrap());
    let ref_event_block = base_obs["referenceEventBlock"].as_i64().unwrap();
    assert_eq!(ref_event_block, base_manifest["expectedCounts"]["referenceEventBlock"].as_i64().unwrap());

    let block_obs_list = base_obs["blockObservations"].as_array().unwrap();
    assert_eq!(block_obs_list.len(), 8);
    let mut blk_map = std::collections::BTreeMap::<i64, &Value>::new();
    let mut auth_false_heights = Vec::<i64>::new();
    for b in block_obs_list {
        let h = b["height"].as_i64().unwrap();
        let ts = b["timestamp"].as_i64().unwrap();
        let rep = b["reported"].as_i64().unwrap();
        let bh = b["blockHash"].as_str().unwrap();
        assert!(h > 0 && ts > 0 && ts == rep);
        assert_eq!(b["agrees"].as_bool(), Some(true));
        assert!(
            bh.starts_with("0x")
                && bh.len() == 66
                && bh[2..].bytes().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()),
            "invalid blockHash {}",
            bh
        );
        assert!(blk_map.insert(h, b).is_none(), "duplicate height {}", h);
        if let Some(as_val) = b.get("authorizationState") {
            assert_eq!(as_val.as_bool(), Some(false), "expected authorizationState=false at {}", h);
            auth_false_heights.push(h);
        }
    }
    assert_eq!(auth_false_heights, vec![74504400, 74504405, 74504410]);
    let ref_blk = blk_map[&ref_event_block];
    let ref_event_ts = ref_blk["timestamp"].as_i64().unwrap();
    assert_eq!(ref_event_ts, 1798091249);
    assert_eq!(ref_blk["authorizationUsedCount"].as_u64(), Some(2));
    assert_eq!(ref_blk["withMatchingTransferInTransaction"].as_u64(), Some(2));

    let hdr_rows = base_obs["reportedHeaderFields"].as_array().unwrap();
    let cmp_rows = base_obs["comparisons"].as_array().unwrap();
    assert_eq!(hdr_rows.len(), 7);
    assert_eq!(cmp_rows.len(), 7);
    let mut rel_count = 0usize;
    let mut tp_count = 0usize;
    for (i, cmp) in cmp_rows.iter().enumerate() {
        let hdr = &hdr_rows[i];
        let branch = cmp["branch"].as_str().unwrap();
        let h = cmp["height"].as_i64().unwrap();
        let blk = blk_map[&h];
        let ts = blk["timestamp"].as_i64().unwrap();
        let anchor = if branch == "expired" { valid_before } else { ref_event_ts };
        let age = ts - anchor;
        assert_eq!(hdr["branch"].as_str(), Some(branch));
        assert_eq!(hdr["block"].as_i64(), Some(h));
        assert_eq!(hdr["block-time"].as_i64(), Some(ts));
        assert_eq!(hdr["network"], base_obs["network"]);
        assert_eq!(hdr["margin-seconds"].as_i64(), Some(60));
        assert_eq!(hdr["observed-seconds"].as_i64(), Some(age));
        assert_eq!(cmp["anchor"].as_i64(), Some(anchor));
        assert_eq!(cmp["age"].as_i64(), Some(age));
        assert_eq!(hdr["verdict"], cmp["reported"]);
        assert_eq!(cmp["reported"], cmp["computed"]);

        if branch == "expired" {
            rel_count += 1;
            let want_verdict = if age > 60 { "eligible_under_policy" } else { "pending_finality" };
            let synthetic = serde_json::json!({
                "id": format!("captured-expired-{}", h),
                "given": {
                    "profile": prof_id,
                    "branch": "unused_expiry",
                    "observedBlock": h,
                    "observedBlockTime": ts,
                    "headerObservedSeconds": age,
                    "validBefore": valid_before,
                    "authorizationState": false,
                    "fullCoverage": true
                },
                "expect": {
                    "recomputedSeconds": age,
                    "reportDisagreement": false,
                    "policyReleaseEligible": age > 60,
                    "verdict": want_verdict
                }
            });
            eval_policy_scenario(&synthetic);
        } else if branch == "other_transfer" {
            rel_count += 1;
            let want_verdict = if age > 60 { "eligible_under_policy" } else { "pending_finality" };
            let synthetic = serde_json::json!({
                "id": format!("captured-other-transfer-{}", h),
                "given": {
                    "profile": prof_id,
                    "branch": "used_for_other_transfer",
                    "observedBlock": h,
                    "observedBlockTime": ts,
                    "headerObservedSeconds": age,
                    "eventBlock": ref_event_block,
                    "eventBlockTime": ref_event_ts,
                    "authorizationState": true,
                    "matchesNetworkTokenAuthorizerNonce": true,
                    "transferMatchesOrder": false
                },
                "expect": {
                    "recomputedSeconds": age,
                    "reportDisagreement": false,
                    "policyReleaseEligible": age > 60,
                    "verdict": want_verdict
                }
            });
            eval_policy_scenario(&synthetic);
        } else if branch == "this_payment" {
            tp_count += 1;
            let g = serde_json::json!({
                "profile": prof_id,
                "branch": "this_payment",
                "observedBlock": h,
                "observedBlockTime": ts,
                "eventBlock": ref_event_block,
                "eventBlockTime": ref_event_ts,
                "headerObservedSeconds": age,
                "comparisonMode": "arithmetic_time_only"
            });
            let e = serde_json::json!({
                "recomputedSeconds": age,
                "reportDisagreement": false,
                "marginSatisfied": age > 60,
                "verdict": cmp["computed"],
                "exactTransferSelectionVerified": false
            });
            check_this_payment(&format!("captured-this-payment-{}", h), &g, &e);
        } else {
            panic!("unexpected branch {}", branch);
        }
    }
    assert_eq!(rel_count, 5);
    assert_eq!(tp_count, 2);
    assert_eq!(base_obs["qualifications"], base_manifest["preservedQualifications"]);
    assert_eq!(base_obs["qualifications"].as_array().unwrap().len(), 5);
    let bcs = &base_manifest["claimSeparation"];
    for true_flag in [
        "eightBaseBlockTimestampsVerified",
        "threeAuthorizationStateFalseReadsVerified",
        "sevenMarginCalculationsVerified",
        "fiveReleaseComparisonsEvaluatedUnderStatedAssumptions",
        "twoThisPaymentComparisonsVerifiedArithmetically",
    ] {
        assert_eq!(bcs[true_flag].as_bool(), Some(true), "base claimSeparation.{}", true_flag);
    }
    for false_flag in [
        "exactTransferSelectionVerified",
        "intendedTermsAndOneUnitChangeVerified",
        "protocolFinalityEstablished",
        "durableProvisionalRecheckEstablished",
        "buyerRequestOrSignatureOrExecutionEstablished",
        "buyerReceiptOrBodyFidelityEstablished",
        "liveRecoveryOrCancellationEstablished",
        "vendorProfileIdImplied",
    ] {
        assert_eq!(bcs[false_flag].as_bool(), Some(false), "base claimSeparation.{}", false_flag);
    }
    // Captured-evidence negative controls in Rust (mirroring TS NC-1..NC-6)
    eval_policy_scenario(&serde_json::json!({
        "id": "captured-nc-expired-auth-true",
        "given": {
            "profile": prof_id,
            "branch": "unused_expiry",
            "observedBlock": 74504410,
            "observedBlockTime": blk_map[&74504410]["timestamp"],
            "validBefore": valid_before,
            "authorizationState": true,
            "fullCoverage": true
        },
        "expect": {
            "policyReleaseEligible": false,
            "verdict": "unresolved"
        }
    }));
    for h in [74504670i64, 74504677i64] {
        check_this_payment(
            &format!("captured-nc-unverified-full-match-{}", h),
            &serde_json::json!({
                "profile": prof_id,
                "branch": "this_payment",
                "observedBlock": h,
                "observedBlockTime": blk_map[&h]["timestamp"],
                "eventBlock": ref_event_block,
                "eventBlockTime": ref_event_ts,
                "comparisonMode": "full_payment_match"
            }),
            &serde_json::json!({
                "verdict": "unresolved",
                "marginSatisfied": false,
                "exactTransferSelectionVerified": false
            }),
        );
    }
    check_this_payment(
        "captured-nc-amount-mismatch-62",
        &serde_json::json!({
            "profile": prof_id,
            "branch": "this_payment",
            "observedBlock": 74504677,
            "observedBlockTime": blk_map[&74504677]["timestamp"],
            "eventBlock": ref_event_block,
            "eventBlockTime": ref_event_ts,
            "comparisonMode": "full_payment_match",
            "authorizationState": true,
            "matchesNetworkTokenAuthorizerNonce": true,
            "transferMatchesOrder": false
        }),
        &serde_json::json!({
            "verdict": "unresolved",
            "marginSatisfied": false,
            "exactTransferSelectionVerified": false
        }),
    );
    check_this_payment(
        "captured-nc-header-disagreement-60",
        &serde_json::json!({
            "profile": prof_id,
            "branch": "this_payment",
            "observedBlock": 74504670,
            "observedBlockTime": blk_map[&74504670]["timestamp"],
            "eventBlock": ref_event_block,
            "eventBlockTime": ref_event_ts,
            "headerObservedSeconds": 62,
            "comparisonMode": "arithmetic_time_only"
        }),
        &serde_json::json!({
            "recomputedSeconds": 60,
            "reportDisagreement": true,
            "verdict": "paid_provisional",
            "marginSatisfied": false
        }),
    );
    check_this_payment(
        "captured-nc-wall-clock-drift-60",
        &serde_json::json!({
            "profile": prof_id,
            "branch": "this_payment",
            "observedBlock": 74504670,
            "observedBlockTime": blk_map[&74504670]["timestamp"],
            "eventBlock": ref_event_block,
            "eventBlockTime": ref_event_ts,
            "localTime": blk_map[&74504670]["timestamp"].as_i64().unwrap() + 250,
            "comparisonMode": "arithmetic_time_only"
        }),
        &serde_json::json!({
            "recomputedSeconds": 60,
            "verdict": "paid_provisional",
            "marginSatisfied": false
        }),
    );
    check_this_payment(
        "captured-nc-future-event-block-62",
        &serde_json::json!({
            "profile": prof_id,
            "branch": "this_payment",
            "observedBlock": 74504677,
            "observedBlockTime": blk_map[&74504677]["timestamp"],
            "eventBlock": 74504678,
            "eventBlockTime": ref_event_ts,
            "comparisonMode": "arithmetic_time_only"
        }),
        &serde_json::json!({
            "verdict": "unresolved",
            "marginSatisfied": false
        }),
    );

    // 6e. Generalized V6-05 authorization reuse (3 profiles, 16 cases incl. contradictory fresh-challenge & branch-consistent risk finding controls) in Rust
    let v605 = &pack["v605AuthorizationReuse"];
    let v605_profiles = v605["profiles"].as_object().unwrap();
    let v605_cases = v605["cases"].as_array().unwrap();
    assert_eq!(v605_profiles.len(), 3);
    assert_eq!(v605_cases.len(), 16);
    let is_used_reason = |s: &str| {
        matches!(
            s,
            "payment_already_used"
                | "authorization_already_used_under_other_identifier"
                | "payment_retention_expired_unknown"
                | "payment_in_use"
        )
    };
    for sc in v605_cases {
        let id = sc["id"].as_str().unwrap();
        let g = &sc["given"];
        let e = &sc["expect"];
        let prof = &v605_profiles[g["reuseProfileId"].as_str().unwrap()];
        let branch = g["timingBranch"].as_str().unwrap();
        let obs_st = g["observedStatus"].as_i64().unwrap();
        let obs_err = g.get("observedError").and_then(|v| v.as_str());
        let retry_after = g.get("retryAfterSeconds").and_then(|v| v.as_i64());
        let do_not_repay = g.get("doNotAutoRepay").and_then(|v| v.as_bool()).unwrap_or(false);
        let charged = g.get("chargedForThisRequest").and_then(|v| v.as_bool());
        let ptr = g.get("settlementPointer").and_then(|v| v.as_str()).unwrap_or("").trim();
        let new_chal = g.get("newChallengeIssued").and_then(|v| v.as_bool()).unwrap_or(false);
        let add_settle = g["additionalSettlements"].as_i64().unwrap();
        let add_runs = g["additionalHandlerRuns"].as_i64().unwrap();
        let ret_win = g.get("retentionWindowStatedSeconds").and_then(|v| v.as_i64());

        let zero_settle = add_settle == 0;
        let zero_exec = add_runs == 0;
        let pre = &prof["preSettlement"];
        let post = &prof["postSettlement"];
        let pre_allow_chal = pre["allowNewChallenge"].as_bool().unwrap_or(false);
        let post_allow_chal = post["allowNewChallenge"].as_bool().unwrap_or(false);
        let fac409 = prof["facilitatorRefusedRaceMappedTo409"].as_bool().unwrap_or(false);
        let has_contradictory_chal = new_chal && obs_st != 402;
        let matched = match branch {
            "pre_settlement" => {
                let req_ra = pre["requireRetryAfter"].as_bool().unwrap_or(false);
                obs_st == pre["expectedStatus"].as_i64().unwrap()
                    && obs_err == pre["expectedError"].as_str()
                    && (!req_ra || retry_after.map(|r| r > 0).unwrap_or(false))
                    && !has_contradictory_chal
                    && (pre_allow_chal || !new_chal)
            }
            "post_settlement" => {
                let exp_err = post["expectedError"].as_str();
                let req_hint = post["requireDoNotAutoRepay"].as_bool().unwrap_or(false);
                let req_non_ch = post["requireNonChargeStatement"].as_bool().unwrap_or(false);
                obs_st == post["expectedStatus"].as_i64().unwrap()
                    && (exp_err.is_none() || obs_err == exp_err)
                    && (!req_hint || do_not_repay)
                    && (!req_non_ch || charged == Some(false))
                    && !has_contradictory_chal
                    && (post_allow_chal || !new_chal)
            }
            "facilitator_refused_race" => {
                if fac409 {
                    obs_st == 409
                        && matches!(obs_err, Some("payment_in_use") | Some("payment_already_used"))
                        && !new_chal
                } else {
                    let matched_pre =
                        obs_st == pre["expectedStatus"].as_i64().unwrap() && (pre_allow_chal || !new_chal);
                    let matched_post =
                        obs_st == post["expectedStatus"].as_i64().unwrap() && (post_allow_chal || !new_chal);
                    !has_contradictory_chal && (matched_pre || matched_post)
                }
            }
            "post_retention_expired" => {
                obs_st == 409
                    && obs_err == Some("payment_retention_expired_unknown")
                    && !new_chal
                    && ret_win.map(|w| w > 0).unwrap_or(false)
            }
            _ => false,
        };

        let has_used_reason = obs_err.map(is_used_reason).unwrap_or(false);
        let has_no_repay = do_not_repay && (has_used_reason || !ptr.is_empty());
        let is_safe_409 = obs_st == 409 && has_used_reason && !new_chal;
        let is_safe_402 = obs_st == 402 && has_no_repay && !new_chal && branch != "post_retention_expired";
        let ambig = !(is_safe_409 || is_safe_402);
        let risk_finding = if has_contradictory_chal {
            format!("{}_contradictory_fresh_challenge_on_non_402_response", branch)
        } else if branch == "post_retention_expired" && obs_st == 402 {
            "post_retention_fallback_402_may_trigger_fresh_signing".to_string()
        } else if obs_st == 402 && (new_chal || !has_no_repay) {
            format!("{}_bare_402_may_trigger_fresh_signing_by_status_only_clients", branch)
        } else if ambig {
            format!("{}_ambiguous_response_may_trigger_fresh_signing", branch)
        } else {
            String::new()
        };
        assert_eq!(!risk_finding.is_empty(), ambig, "V6-05 {} risk finding consistency", id);

        let safety = if !zero_settle || !zero_exec {
            "unsafe_extra_settlement_or_execution"
        } else if is_safe_409 {
            "safe_non_402_conflict"
        } else if is_safe_402 {
            "safe_with_explicit_no_repay_signal"
        } else {
            "ambiguous_may_trigger_fresh_signing"
        };

        assert_eq!(zero_settle, e["zeroAdditionalSettlementPassed"].as_bool().unwrap(), "V6-05 {}", id);
        assert_eq!(zero_exec, e["zeroAdditionalExecutionPassed"].as_bool().unwrap(), "V6-05 {}", id);
        assert_eq!(matched, e["profileBehaviorMatched"].as_bool().unwrap(), "V6-05 {}", id);
        assert_eq!(ambig, e["ambiguousFreshSigningRisk"].as_bool().unwrap(), "V6-05 {}", id);
        assert_eq!(safety, e["clientSigningSafety"].as_str().unwrap(), "V6-05 {}", id);
        if let Some(w) = e.get("expectedRiskFinding").and_then(|v| v.as_str()) {
            assert_eq!(risk_finding, w, "V6-05 {} expectedRiskFinding", id);
        }
    }

    // 6f. Durable recovery lifecycle: provisional recheck (12 incl. chronology negative controls), tombstones (4), dual 24h/7d retention (6), Fizzl declared retention profile (14) in Rust
    let drl = &pack["durableRecoveryLifecycle"];
    let rec_cases = drl["provisionalRecheckCases"].as_array().unwrap();
    let tomb_cases = drl["expiredUnknownTombstoneCases"].as_array().unwrap();
    let ret_cases = drl["dualRetentionCases"].as_array().unwrap();
    let fizzl_ret_cases = drl["fizzlDeclaredRetentionCases"].as_array().unwrap();
    assert_eq!(rec_cases.len(), 12);
    assert_eq!(tomb_cases.len(), 4);
    assert_eq!(ret_cases.len(), 6);
    assert_eq!(fizzl_ret_cases.len(), 14);
    let is_hex64 = |s: &str| {
        s.starts_with("0x") && s.len() == 66 && s[2..].bytes().all(|c| c.is_ascii_hexdigit())
    };
    for sc in rec_cases {
        let id = sc["id"].as_str().unwrap();
        let g = &sc["given"];
        let e = &sc["expect"];
        let ev_blk = g.get("eventBlock").and_then(|v| v.as_i64()).unwrap_or(0);
        let ev_time = g.get("eventBlockTime").and_then(|v| v.as_i64()).unwrap_or(0);
        let srv_blk = g.get("servedAtBlock").and_then(|v| v.as_i64()).unwrap_or(0);
        let srv_time = g.get("servedBlockTime").and_then(|v| v.as_i64()).unwrap_or(0);
        let m_rule = g["marginRule"].as_str().unwrap();
        let m_sec = g.get("marginSeconds").and_then(|v| v.as_i64()).unwrap_or(0);
        let off_sec = g.get("decideByOffsetAfterMarginSec").and_then(|v| v.as_i64()).unwrap_or(0);
        let rec_blk = g.get("recheckBlock").and_then(|v| v.as_i64());
        let rec_time = g.get("recheckBlockTime").and_then(|v| v.as_i64());
        let rec_obs = g.get("recheckObservedAtSec").and_then(|v| v.as_i64()).unwrap_or(0);
        let read_comp = g["readComplete"].as_bool().unwrap();
        let rec_res = g["recheckResult"].as_str().unwrap();
        let valid_tx = g.get("transactionHash").and_then(|v| v.as_str()).map(is_hex64).unwrap_or(false);

        let core_valid = ev_blk > 0 && srv_blk > 0 && ev_time > 0 && srv_time > 0 && m_sec > 0 && off_sec > 0 && rec_obs > 0;
        let init_elapsed = srv_time - ev_time;
        let init_chron_valid = core_valid
            && srv_blk >= ev_blk
            && init_elapsed >= 0
            && !(srv_blk == ev_blk && srv_time != ev_time)
            && rec_obs >= srv_time;
        let mut rec_chron_valid = true;
        if let Some(raw_rb) = g.get("recheckBlock") {
            if !raw_rb.is_null() {
                match rec_blk {
                    Some(rb) if rb > 0 && rb >= srv_blk && rb >= ev_blk => {}
                    _ => rec_chron_valid = false,
                }
            }
        }
        if let Some(raw_rt) = g.get("recheckBlockTime") {
            if !raw_rt.is_null() {
                match rec_time {
                    Some(rt) if rt > 0 && rt >= srv_time && rt >= ev_time && rec_obs >= rt => {}
                    _ => rec_chron_valid = false,
                }
            }
        }
        if let (Some(rb), Some(rt)) = (rec_blk, rec_time) {
            if (rb == srv_blk && rt != srv_time) || (rb == ev_blk && rt != ev_time) {
                rec_chron_valid = false;
            }
        }
        let chron_valid = init_chron_valid && rec_chron_valid;

        let init_met = init_chron_valid && if m_rule == "at_least" { init_elapsed >= m_sec } else { init_elapsed > m_sec };
        let init_verdict = if !init_chron_valid {
            "unresolved"
        } else if init_met {
            "paid"
        } else {
            "paid_provisional"
        };
        let decide_by = ev_time + m_sec + off_sec;
        let deadline_passed = rec_obs > decide_by;
        let valid_order = chron_valid
            && rec_blk.map(|rb| rb > 0 && srv_blk > 0 && ev_blk > 0 && ev_blk <= srv_blk && srv_blk <= rb).unwrap_or(false);
        let rec_elapsed = rec_time.map(|rt| rt - ev_time);
        let rec_margin_met = chron_valid
            && rec_elapsed
                .map(|el| el >= 0 && if m_rule == "at_least" { el >= m_sec } else { el > m_sec })
                .unwrap_or(false);
        let (appended, second_hdr) = if !chron_valid {
            ("unresolved", true)
        } else if !read_comp {
            if deadline_passed { ("unresolved", true) } else { ("pending", false) }
        } else {
            match rec_res {
                "pending" => (if deadline_passed { "unresolved" } else { "pending" }, true),
                "confirmed" => (if valid_order && rec_margin_met && valid_tx { "paid_confirmed" } else { "unresolved" }, true),
                "vanished_with_evidence" => (if valid_order && rec_elapsed.map(|el| el >= 0).unwrap_or(false) { "settlement_vanished" } else { "unresolved" }, true),
                _ => ("unresolved", true),
            }
        };
        let want_chron = e.get("chronologyValid").and_then(|v| v.as_bool()).unwrap_or(true);
        assert_eq!(chron_valid, want_chron, "recheck {} chronologyValid", id);
        if let Some(w) = e.get("initialElapsedSeconds").and_then(|v| v.as_i64()) { assert_eq!(init_elapsed, w, "recheck {}", id); }
        if let Some(w) = e.get("initialVerdict").and_then(|v| v.as_str()) { assert_eq!(init_verdict, w, "recheck {}", id); }
        if let Some(w) = e.get("expectedDecideBySec").and_then(|v| v.as_i64()) { assert_eq!(decide_by, w, "recheck {}", id); }
        if let Some(w) = e.get("decisionDeadlinePassed").and_then(|v| v.as_bool()) { assert_eq!(deadline_passed, w, "recheck {}", id); }
        if let Some(w) = e.get("recheckElapsedSeconds").and_then(|v| v.as_i64()) { assert_eq!(rec_elapsed, Some(w), "recheck {}", id); }
        if let Some(w) = e.get("secondHeaderEmitted").and_then(|v| v.as_bool()) { assert_eq!(second_hdr, w, "recheck {}", id); }
        if let Some(w) = e.get("appendedVerdict").and_then(|v| v.as_str()) { assert_eq!(appended, w, "recheck {}", id); }
    }
    for sc in tomb_cases {
        let id = sc["id"].as_str().unwrap();
        let g = &sc["given"];
        let e = &sc["expect"];
        let held = g["heldUntilSec"].as_i64().unwrap();
        let obs = g["observedAtSec"].as_i64().unwrap();
        let res_before = g["resolvedBeforeHeldUntil"].as_bool().unwrap();
        let dur = g.get("tombstoneDurationSec").and_then(|v| v.as_i64()).unwrap_or(604800);
        let (verdict, emit, active, expired) = if res_before {
            ("resolved_no_tombstone", false, false, false)
        } else if obs <= held {
            ("held_unknown", false, false, false)
        } else if obs <= held + dur {
            ("expired_unknown", true, true, false)
        } else {
            ("tombstone_expired", false, false, true)
        };
        assert_eq!(verdict, e["verdict"].as_str().unwrap(), "tombstone {}", id);
        assert_eq!(emit, e["emitExpiredUnknown"].as_bool().unwrap(), "tombstone {}", id);
        assert_eq!(active, e["tombstoneActive"].as_bool().unwrap(), "tombstone {}", id);
        assert_eq!(expired, e["tombstoneExpired"].as_bool().unwrap(), "tombstone {}", id);
    }
    for sc in ret_cases {
        let id = sc["id"].as_str().unwrap();
        let g = &sc["given"];
        let e = &sc["expect"];
        let elapsed = g["observedAtSec"].as_i64().unwrap() - g["settledAtSec"].as_i64().unwrap();
        let within_ans = elapsed <= g["answerRetentionSec"].as_i64().unwrap();
        let within_used = elapsed <= g["usedPaymentRetentionSec"].as_i64().unwrap();
        let kind = g["requestKind"].as_str().unwrap();
        let fb = g.get("postRetentionFallbackMode").and_then(|v| v.as_str()).unwrap_or("safe_expired_retention_unknown");
        let (status, verdict, reason, mem_exp, ret_pr, ambig, safe) = if kind == "same_id_same_request" {
            if within_ans { (200i64, "stored_answer", "", false, true, false, true) }
            else { (202i64, "reconciliation_required_answer_expired", "artifact_cache_expired", true, true, false, true) }
        } else if within_used {
            (409i64, "payment_already_used", "payment_already_used", false, true, false, true)
        } else if fb == "unsafe_fresh_402" {
            (402i64, "unsafe_fresh_402_after_retention", "payment_required", false, false, true, false)
        } else {
            (409i64, "unknown_expired_retention", "payment_retention_expired_unknown", true, true, false, true)
        };
        assert_eq!(status, e["status"].as_i64().unwrap(), "dualRetention {}", id);
        assert_eq!(verdict, e["verdict"].as_str().unwrap(), "dualRetention {}", id);
        if let Some(w) = e.get("reason").and_then(|v| v.as_str()) { assert_eq!(reason, w, "dualRetention {}", id); }
        if let Some(w) = e.get("memoryExpiredPrinted").and_then(|v| v.as_bool()) { assert_eq!(mem_exp, w, "dualRetention {}", id); }
        if let Some(w) = e.get("retentionWindowPrinted").and_then(|v| v.as_bool()) { assert_eq!(ret_pr, w, "dualRetention {}", id); }
        if let Some(w) = e.get("ambiguousFreshSigningRisk").and_then(|v| v.as_bool()) { assert_eq!(ambig, w, "dualRetention {}", id); }
        if let Some(w) = e.get("safeAfterRetentionExpiry").and_then(|v| v.as_bool()) { assert_eq!(safe, w, "dualRetention {}", id); }
    }
    for sc in fizzl_ret_cases {
        let id = sc["id"].as_str().unwrap();
        let g = &sc["given"];
        let e = &sc["expect"];
        let net_fam = g.get("networkFamily").and_then(|v| v.as_str()).unwrap_or("");
        let has_id_opt = g.get("hasPaymentIdentifier").and_then(|v| v.as_bool());
        let has_used_raw = g.get("usedAtSec").map(|v| !v.is_null()).unwrap_or(false);
        let used_at = g.get("usedAtSec").and_then(|v| v.as_i64()).filter(|&n| n > 0);
        let has_vb_raw = g.get("validBeforeSec").map(|v| !v.is_null()).unwrap_or(false);
        let valid_before = g.get("validBeforeSec").and_then(|v| v.as_i64()).filter(|&n| n > 0);
        let obs_at = g.get("observedAtSec").and_then(|v| v.as_i64()).filter(|&n| n > 0);
        let pay_state = g["paymentState"].as_str().unwrap();

        let used_pay_win = 604800i64;
        let pay_id_win = if has_id_opt == Some(true) { 604800i64 } else { 0i64 };
        let ans_win = if has_id_opt == Some(true) { 86400i64 } else { 0i64 };
        let ret_hdr = format!("used-payment={}, payment-id={}, answer={}", used_pay_win, pay_id_win, ans_win);

        let chron_valid = (net_fam == "evm" || net_fam == "concordium")
            && has_id_opt.is_some()
            && obs_at.is_some()
            && (!has_used_raw || used_at.is_some())
            && (!has_vb_raw || valid_before.is_some())
            && !matches!((used_at, obs_at), (Some(u), Some(o)) if u > o)
            && !(pay_state == "used_locally" && used_at.is_none())
            && !((pay_state == "not_used_locally" || pay_state == "not_used_locally_facilitator_says_used_on_chain") && has_used_raw);

        let (ret_start, ret_exp_at, ret_expired, status, code, reason, known_not_used, claimed_used) = if !chron_valid {
            (None, None, false, 409i64, Some("payment_unknown"), "invalid_retention_chronology", false, false)
        } else {
            let rs = if net_fam == "evm" {
                match (used_at, valid_before) {
                    (Some(u), Some(v)) => Some(u.max(v)),
                    (Some(u), None) => Some(u),
                    (None, Some(v)) => Some(v),
                    (None, None) => None,
                }
            } else {
                used_at.or(valid_before)
            };
            let rexp = rs.map(|s| s + used_pay_win);
            let expired = match (rexp, obs_at) {
                (Some(exp), Some(obs)) => obs > exp,
                _ => true,
            };
            let (st, cd, rsn, knu, cu) = if rs.is_none() {
                (409i64, Some("payment_unknown"), "retention_expired", false, false)
            } else if pay_state == "sent_outcome_unknown" && !expired {
                (409i64, Some("payment_unknown"), "settlement_unclear", false, false)
            } else if expired {
                (409i64, Some("payment_unknown"), "retention_expired", false, false)
            } else if pay_state == "in_use" {
                (409i64, Some("payment_in_use"), "payment_in_use", false, false)
            } else if pay_state == "used_locally" {
                (409i64, Some("payment_already_used"), "payment_already_used", false, true)
            } else if pay_state == "not_used_locally_facilitator_says_used_on_chain" {
                (409i64, Some("payment_already_used"), "used_on_chain", false, true)
            } else {
                (200i64, None, "not_used_here_known", true, false)
            };
            (rs, rexp, expired, st, cd, rsn, knu, cu)
        };

        let want_chron = e.get("chronologyValid").and_then(|v| v.as_bool()).unwrap_or(true);
        assert_eq!(chron_valid, want_chron, "fizzlRet {} chronologyValid", id);
        if let Some(w) = e.get("retentionHeader").and_then(|v| v.as_str()) { assert_eq!(ret_hdr, w, "fizzlRet {}", id); }
        if let Some(w) = e.get("retentionStartSec").and_then(|v| v.as_i64()) { assert_eq!(ret_start, Some(w), "fizzlRet {}", id); }
        if let Some(w) = e.get("retentionExpiresAtSec").and_then(|v| v.as_i64()) { assert_eq!(ret_exp_at, Some(w), "fizzlRet {}", id); }
        if let Some(w) = e.get("retentionExpired").and_then(|v| v.as_bool()) { assert_eq!(ret_expired, w, "fizzlRet {}", id); }
        if let Some(w) = e.get("status").and_then(|v| v.as_i64()) { assert_eq!(status, w, "fizzlRet {}", id); }
        if let Some(w) = e.get("code").and_then(|v| v.as_str()) { assert_eq!(code, Some(w), "fizzlRet {}", id); }
        if let Some(w) = e.get("reason").and_then(|v| v.as_str()) { assert_eq!(reason, w, "fizzlRet {}", id); }
        if let Some(w) = e.get("knownNotUsedHere").and_then(|v| v.as_bool()) { assert_eq!(known_not_used, w, "fizzlRet {}", id); }
        if let Some(w) = e.get("claimedUsed").and_then(|v| v.as_bool()) { assert_eq!(claimed_used, w, "fizzlRet {}", id); }
        if let Some(w) = e.get("newChallengeIssued").and_then(|v| v.as_bool()) { assert!(!w, "fizzlRet {}", id); }
    }
    let f3_cases = pack["durableRecoveryLifecycle"]["fizzlThreeStageRetentionCases"].as_array().unwrap();
    assert_eq!(f3_cases.len(), 19);
    for sc in f3_cases {
        let id = sc["id"].as_str().unwrap();
        let g = &sc["given"];
        let e = &sc["expect"];
        let profile_mode = g.get("profileMode").and_then(|v| v.as_str()).unwrap_or("fizzl-three-stage-409");
        let net_fam = g.get("networkFamily").and_then(|v| v.as_str()).unwrap_or("");
        let has_id_opt = g.get("hasPaymentIdentifier").and_then(|v| v.as_bool());
        let has_id = has_id_opt == Some(true);
        let same_req = g.get("sameRequestBinding").and_then(|v| v.as_bool()).unwrap_or(true);

        let mut used_win_valid = true;
        let used_payment_win = match g.get("usedPaymentRetentionSec") {
            None | Some(Value::Null) => 604800i64,
            Some(v) => match v.as_i64() {
                Some(n) if n > 0 => n,
                _ => { used_win_valid = false; 604800 }
            },
        };
        let mut id_ans_win_valid = true;
        let (payment_id_win, answer_win) = if has_id {
            let pw = match g.get("paymentIdRetentionSec") {
                None | Some(Value::Null) => 604800i64,
                Some(v) => match v.as_i64() {
                    Some(n) if n >= 0 => n,
                    _ => { id_ans_win_valid = false; 604800 }
                },
            };
            let aw = match g.get("answerRetentionSec") {
                None | Some(Value::Null) => 86400i64,
                Some(v) => match v.as_i64() {
                    Some(n) if n >= 0 => n,
                    _ => { id_ans_win_valid = false; 86400 }
                },
            };
            (pw, aw)
        } else {
            (0i64, 0i64)
        };
        let ret_hdr = format!("used-payment={}, payment-id={}, answer={}", used_payment_win, payment_id_win, answer_win);

        let used_opt = g.get("usedAtSec").and_then(|v| v.as_i64()).filter(|&x| x > 0);
        let obs_opt = g.get("observedAtSec").and_then(|v| v.as_i64()).filter(|&x| x > 0);
        let has_vb_raw = g.get("validBeforeSec").map(|v| !v.is_null()).unwrap_or(false);
        let vb_opt = g.get("validBeforeSec").and_then(|v| v.as_i64()).filter(|&x| x > 0);
        let has_ans_raw = g.get("answerStoredAtSec").map(|v| !v.is_null()).unwrap_or(false);
        let ans_stored_opt = if has_ans_raw {
            g.get("answerStoredAtSec").and_then(|v| v.as_i64()).filter(|&x| x > 0)
        } else {
            used_opt
        };
        let has_id_raw = g.get("paymentIdStoredAtSec").map(|v| !v.is_null()).unwrap_or(false);
        let id_stored_opt = if has_id_raw {
            g.get("paymentIdStoredAtSec").and_then(|v| v.as_i64()).filter(|&x| x > 0)
        } else {
            used_opt
        };

        let chron_valid = (profile_mode == "fizzl-three-stage-409" || profile_mode == "agent-os-202-reconciliation")
            && (net_fam == "evm" || net_fam == "concordium")
            && has_id_opt.is_some()
            && used_win_valid
            && id_ans_win_valid
            && !(has_id && (answer_win > payment_id_win || payment_id_win > used_payment_win))
            && used_opt.is_some()
            && obs_opt.is_some()
            && (!has_vb_raw || vb_opt.is_some())
            && (!has_ans_raw || ans_stored_opt.is_some())
            && (!has_id_raw || id_stored_opt.is_some())
            && match (used_opt, obs_opt) {
                (Some(u), Some(o)) => u <= o,
                _ => false,
            }
            && match (ans_stored_opt, used_opt, obs_opt) {
                (Some(a), Some(u), Some(o)) => a >= u && a <= o,
                _ => true,
            }
            && match (id_stored_opt, used_opt, obs_opt) {
                (Some(p), Some(u), Some(o)) => p <= u && p <= o,
                _ => true,
            };

        let (ans_exp, id_exp, used_start, used_exp, ans_ret, id_ret, used_ret, status, code, reason, verdict, deliv_avail) =
            if !chron_valid {
                (None, None, None, None, false, false, false, 409i64, Some("payment_unknown"), "invalid_retention_chronology", "could_not_check", false)
            } else {
                let u = used_opt.unwrap();
                let o = obs_opt.unwrap();
                let u_start = if net_fam == "evm" {
                    vb_opt.map(|vb| u.max(vb)).unwrap_or(u)
                } else {
                    u
                };
                let u_exp = u_start + used_payment_win;
                let a_exp = if has_id { Some(ans_stored_opt.unwrap() + answer_win) } else { None };
                let p_exp = if has_id { Some(id_stored_opt.unwrap() + payment_id_win) } else { None };
                let u_ret = o <= u_exp;
                let p_ret = has_id && p_exp.map(|pe| o <= pe).unwrap_or(false);
                let a_ret = has_id && u_ret && p_ret && a_exp.map(|ae| o <= ae).unwrap_or(false);

                if !u_ret {
                    (a_exp, p_exp, Some(u_start), Some(u_exp), false, false, false, 409, Some("payment_unknown"), "retention_expired", "could_not_check", false)
                } else if !same_req {
                    if p_ret {
                        (a_exp, p_exp, Some(u_start), Some(u_exp), a_ret, true, true, 409, Some("request_mismatch"), "request_mismatch", "settled", false)
                    } else {
                        (a_exp, p_exp, Some(u_start), Some(u_exp), false, false, true, 409, Some("payment_already_used"), "payment_already_used", "settled", false)
                    }
                } else if !has_id {
                    (None, None, Some(u_start), Some(u_exp), false, false, true, 409, Some("payment_already_used"), "payment_already_used", "settled", false)
                } else if a_ret {
                    (a_exp, p_exp, Some(u_start), Some(u_exp), true, true, true, 200, None, "stored_answer", "settled", true)
                } else if profile_mode == "agent-os-202-reconciliation" {
                    (a_exp, p_exp, Some(u_start), Some(u_exp), false, p_ret, true, 202, Some("reconciliationRequired"), "artifact_cache_expired", "settled", false)
                } else if p_ret {
                    (a_exp, p_exp, Some(u_start), Some(u_exp), false, true, true, 409, Some("already_paid"), "answer_retention_expired", "settled", false)
                } else {
                    (a_exp, p_exp, Some(u_start), Some(u_exp), false, false, true, 409, Some("payment_already_used"), "identifier_retention_expired_payment_retained", "settled", false)
                }
            };

        let want_chron = e.get("chronologyValid").and_then(|v| v.as_bool()).unwrap_or(true);
        assert_eq!(chron_valid, want_chron, "fizzl3Stage {} chronologyValid", id);
        if let Some(w) = e.get("retentionHeader").and_then(|v| v.as_str()) { assert_eq!(ret_hdr, w, "fizzl3Stage {}", id); }
        if let Some(w) = e.get("answerExpiresAtSec").and_then(|v| v.as_i64()) { assert_eq!(ans_exp, Some(w), "fizzl3Stage {}", id); }
        if let Some(w) = e.get("paymentIdExpiresAtSec").and_then(|v| v.as_i64()) { assert_eq!(id_exp, Some(w), "fizzl3Stage {}", id); }
        if let Some(w) = e.get("usedPaymentStartSec").and_then(|v| v.as_i64()) { assert_eq!(used_start, Some(w), "fizzl3Stage {}", id); }
        if let Some(w) = e.get("usedPaymentExpiresAtSec").and_then(|v| v.as_i64()) { assert_eq!(used_exp, Some(w), "fizzl3Stage {}", id); }
        if let Some(w) = e.get("answerRetained").and_then(|v| v.as_bool()) { assert_eq!(ans_ret, w, "fizzl3Stage {}", id); }
        if let Some(w) = e.get("identifierRetained").and_then(|v| v.as_bool()) { assert_eq!(id_ret, w, "fizzl3Stage {}", id); }
        if let Some(w) = e.get("usedPaymentRetained").and_then(|v| v.as_bool()) { assert_eq!(used_ret, w, "fizzl3Stage {}", id); }
        if let Some(w) = e.get("status").and_then(|v| v.as_i64()) { assert_eq!(status, w, "fizzl3Stage {}", id); }
        if let Some(raw_code) = e.get("code") {
            if raw_code.is_null() { assert!(code.is_none(), "fizzl3Stage {} code", id); }
            else { assert_eq!(code, raw_code.as_str(), "fizzl3Stage {} code", id); }
        }
        if let Some(w) = e.get("reason").and_then(|v| v.as_str()) { assert_eq!(reason, w, "fizzl3Stage {}", id); }
        if let Some(w) = e.get("settlementVerdict").and_then(|v| v.as_str()) { assert_eq!(verdict, w, "fizzl3Stage {}", id); }
        if let Some(w) = e.get("deliveryAvailable").and_then(|v| v.as_bool()) { assert_eq!(deliv_avail, w, "fizzl3Stage {}", id); }
        if let Some(w) = e.get("newChallengeIssued").and_then(|v| v.as_bool()) { assert!(!w, "fizzl3Stage {}", id); }
    }

    // 6g. Per-verdict evidence grading (29) & definition-change/isolation reset (10) in Rust
    let parse_iso_utc_key = |s: &str| -> Option<(String, u32)> {
        let b = s.as_bytes();
        if b.len() < 20
            || b[b.len() - 1] != b'Z'
            || b[4] != b'-'
            || b[7] != b'-'
            || b[10] != b'T'
            || b[13] != b':'
            || b[16] != b':'
            || ![0, 1, 2, 3, 5, 6, 8, 9, 11, 12, 14, 15, 17, 18]
                .iter()
                .all(|&i| b[i].is_ascii_digit())
        {
            return None;
        }
        let frac = if b.len() == 20 {
            0u32
        } else if b[19] == b'.' && b.len() > 21 {
            let f_str = &s[20..b.len() - 1];
            if !f_str.bytes().all(|c| c.is_ascii_digit()) {
                return None;
            }
            let mut padded = f_str.chars().take(9).collect::<String>();
            while padded.len() < 9 {
                padded.push('0');
            }
            padded.parse::<u32>().ok()?
        } else {
            return None;
        };
        Some((s[..19].to_string(), frac))
    };
    let is_valid_provenance_ref = |s: &str| -> bool {
        let t = s.trim();
        (t.starts_with("https://") && t.len() > 8 && !t.chars().any(|c| c.is_whitespace()))
            || (t.starts_with("spec/conformance/evidence/")
                && t.len() > 26
                && t[26..]
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'/' | b'-')))
    };
    let is_guarded_test_only = |v: &str| {
        matches!(
            v,
            "settlement_vanished"
                | "payment_in_use"
                | "used_on_chain"
                | "settlement_unclear"
                | "paid_provisional_with_recheck"
                | "mpp_refusal"
        )
    };
    let eval_grade = |rec: &Value| -> (bool, &'static str, Option<i64>, Option<&'static str>) {
        let mut valid = true;
        let v_name = rec.get("verdict").and_then(|v| v.as_str()).unwrap_or("").trim();
        if v_name.is_empty() { valid = false; }
        if rec.get("serviceLevelCollapseAttempted").and_then(|v| v.as_bool()) == Some(true) { valid = false; }
        let mut eff_obs_kind: Option<&'static str> = None;
        if let Some(raw_ok) = rec.get("liveObservationKind") {
            if !raw_ok.is_null() {
                match raw_ok.as_str() {
                    Some("") => {}
                    Some("paid_mainnet_replay") => eff_obs_kind = Some("paid_mainnet_replay"),
                    Some("live_probe_without_payment") => eff_obs_kind = Some("live_probe_without_payment"),
                    Some("reported_transport_coverage_uncounted") => eff_obs_kind = Some("reported_transport_coverage_uncounted"),
                    Some("none") => eff_obs_kind = Some("none"),
                    _ => valid = false,
                }
            }
        }
        let prov_opt = rec.get("provenanceRef").and_then(|v| v.as_str());
        let has_valid_prov = prov_opt.map(is_valid_provenance_ref).unwrap_or(false);
        let raw_g = rec.get("grade").and_then(|v| v.as_str()).unwrap_or("");
        let lc = rec.get("liveCount").and_then(|v| v.as_i64());
        let lc_is_nil = rec.get("liveCount").map(|v| v.is_null()).unwrap_or(true);
        if raw_g.is_empty() || raw_g == "unknown" {
            if !lc_is_nil { valid = false; }
            if eff_obs_kind == Some("reported_transport_coverage_uncounted") {
                if !has_valid_prov { valid = false; }
                if let Some(raw_ls) = rec.get("liveSinceUtc") {
                    if !raw_ls.is_null() && raw_ls.as_str() != Some("") {
                        valid = false;
                    }
                }
                let tr_ok = rec
                    .get("reportedTransports")
                    .and_then(|v| v.as_array())
                    .map(|arr| !arr.is_empty() && arr.iter().all(|x| x.as_str().map(|s| !s.trim().is_empty()).unwrap_or(false)))
                    .unwrap_or(false);
                if !tr_ok { valid = false; }
            }
            return (valid, "unknown", None, eff_obs_kind);
        }
        if raw_g != "test_only" && raw_g != "live_observed" {
            return (false, "unknown", None, eff_obs_kind);
        }
        for k in ["verdictDefinitionVersion", "serviceVersion", "profileId", "scope"] {
            if rec.get(k).and_then(|v| v.as_str()).unwrap_or("").trim().is_empty() { valid = false; }
        }
        if let Some(sc_str) = rec.get("scope").and_then(|v| v.as_str()) {
            let sc_trim = sc_str.trim();
            if !sc_trim.is_empty()
                && (sc_trim.to_ascii_lowercase().starts_with("service:")
                    || (!v_name.is_empty() && !sc_trim.contains(v_name)))
            {
                valid = false;
            }
        }
        if rec.get("profileVersion").and_then(|v| v.as_i64()).unwrap_or(0) <= 0 { valid = false; }
        let as_of_key = rec.get("asOfUtc").and_then(|v| v.as_str()).and_then(parse_iso_utc_key);
        if as_of_key.is_none() { valid = false; }
        let mut ls_key_opt: Option<(String, u32)> = None;
        if let Some(raw_ls) = rec.get("liveSinceUtc") {
            if !raw_ls.is_null() {
                match raw_ls.as_str() {
                    Some("") => {}
                    Some(ls_s) => match parse_iso_utc_key(ls_s) {
                        None => valid = false,
                        Some(ls_key) => {
                            if let Some(ref ao_key) = as_of_key {
                                if ls_key > *ao_key {
                                    valid = false;
                                }
                            }
                            ls_key_opt = Some(ls_key);
                        }
                    },
                    None => valid = false,
                }
            }
        }
        let mut has_valid_wf = false;
        if let Some(raw_wf) = rec.get("workflowStartUtc") {
            if !raw_wf.is_null() {
                match raw_wf.as_str() {
                    Some("") => {}
                    Some(wf_s) => match parse_iso_utc_key(wf_s) {
                        None => valid = false,
                        Some(wf_key) => {
                            has_valid_wf = true;
                            if let Some(ref ls_key) = ls_key_opt {
                                if *ls_key <= wf_key {
                                    valid = false;
                                }
                            }
                        }
                    },
                    None => valid = false,
                }
            }
        }
        if raw_g == "test_only" {
            if lc != Some(0) { valid = false; }
            if matches!(
                eff_obs_kind,
                Some("paid_mainnet_replay")
                    | Some("live_probe_without_payment")
                    | Some("reported_transport_coverage_uncounted")
            ) {
                valid = false;
            }
            return (valid, "test_only", lc, eff_obs_kind);
        }
        if lc.map(|c| c < 1).unwrap_or(true) { valid = false; }
        if matches!(eff_obs_kind, Some("none") | Some("reported_transport_coverage_uncounted")) {
            valid = false;
        }
        if matches!(
            rec.get("observationTimeBasis").and_then(|v| v.as_str()),
            Some("workflow_start_time") | Some("unverified")
        ) {
            valid = false;
        }
        let def_ver = rec.get("verdictDefinitionVersion").and_then(|v| v.as_str()).unwrap_or("");
        let req_prov_flag = rec.get("requireProvenanceAndLiveSince").and_then(|v| v.as_bool()) == Some(true);
        let requires_strict_prov = req_prov_flag
            || matches!(eff_obs_kind, Some("paid_mainnet_replay") | Some("live_probe_without_payment"))
            || def_ver.starts_with("v6.2-fizzl-");
        if requires_strict_prov {
            if !has_valid_prov || ls_key_opt.is_none() {
                valid = false;
            }
        } else if prov_opt.map(|s| !s.is_empty()).unwrap_or(false) && !has_valid_prov {
            valid = false;
        }
        if has_valid_wf && ls_key_opt.is_none() {
            valid = false;
        }
        if rec.get("requirePaidReplayEvidence").and_then(|v| v.as_bool()) == Some(true)
            && eff_obs_kind != Some("paid_mainnet_replay")
        {
            valid = false;
        }
        if is_guarded_test_only(v_name)
            && rec.get("independentLiveEvidenceRef").and_then(|v| v.as_str()).unwrap_or("").trim().is_empty()
        {
            valid = false;
        }
        (valid, "live_observed", lc, eff_obs_kind)
    };
    let pvg = &pack["perVerdictEvidenceGrading"];
    let vg_cases = pvg["verdictGradeCases"].as_array().unwrap();
    let dr_cases = pvg["definitionChangeResetCases"].as_array().unwrap();
    assert_eq!(vg_cases.len(), 29);
    assert_eq!(dr_cases.len(), 10);
    for sc in vg_cases {
        let id = sc["id"].as_str().unwrap();
        let (valid, eff_g, eff_c, eff_obs) = eval_grade(&sc["given"]);
        assert_eq!(valid, sc["expect"]["valid"].as_bool().unwrap(), "grade {}", id);
        assert_eq!(eff_g, sc["expect"]["effectiveGrade"].as_str().unwrap(), "grade {}", id);
        if let Some(want_obs) = sc["expect"].get("effectiveObservationKind").and_then(|v| v.as_str()) {
            assert_eq!(eff_obs, Some(want_obs), "grade {} effectiveObservationKind", id);
        }
        if let Some(want_c) = sc["expect"].get("effectiveLiveCount") {
            if want_c.is_null() { assert!(eff_c.is_none(), "grade {}", id); }
            else { assert_eq!(eff_c, want_c.as_i64(), "grade {}", id); }
        }
    }
    for sc in dr_cases {
        let id = sc["id"].as_str().unwrap();
        let g = &sc["given"];
        let e = &sc["expect"];
        let (p_val, _, _, _) = eval_grade(&g["prior"]);
        let (n_val, n_g, n_c, _) = eval_grade(&g["next"]);
        let verdict_changed = g["prior"]["verdict"] != g["next"]["verdict"];
        let def_changed = g["prior"]["verdictDefinitionVersion"] != g["next"]["verdictDefinitionVersion"]
            || g["prior"]["profileId"] != g["next"]["profileId"]
            || g["prior"]["profileVersion"] != g["next"]["profileVersion"];
        let svc_changed = g["prior"]["serviceVersion"] != g["next"]["serviceVersion"];
        let scope_changed = g["prior"]["scope"] != g["next"]["scope"];
        let obs_kind_changed = g["prior"].get("liveObservationKind").and_then(|v| v.as_str())
            != g["next"].get("liveObservationKind").and_then(|v| v.as_str());
        let reset_req = def_changed || svc_changed || scope_changed || obs_kind_changed;
        let carried = g.get("carriedPriorCount").and_then(|v| v.as_bool()).unwrap_or(false);
        let ns_opt = g.get("newLiveSightingsUnderNewDefinition");
        let new_s = ns_opt.and_then(|v| v.as_i64()).unwrap_or(0);
        let valid_new_s = match ns_opt {
            None => true,
            Some(v) => v.as_i64().map(|n| n >= 0).unwrap_or(false),
        };
        let mut valid = p_val && n_val && !verdict_changed && valid_new_s;
        let mut stale_rej = false;
        let mut reset_applied = false;
        if reset_req {
            let live_mismatch = n_g == "live_observed" && (!valid_new_s || new_s < 1 || n_c != Some(new_s));
            let test_only_mismatch = n_g == "test_only" && (n_c != Some(0) || new_s != 0);
            let unknown_mismatch = n_g == "unknown" && (n_c.is_some() || new_s != 0);
            if carried || live_mismatch || test_only_mismatch || unknown_mismatch {
                stale_rej = true;
                valid = false;
            } else if n_val
                && !verdict_changed
                && ((n_g == "test_only" && n_c == Some(0) && new_s == 0)
                    || (n_g == "unknown" && n_c.is_none() && new_s == 0)
                    || (n_g == "live_observed" && new_s >= 1 && n_c == Some(new_s)))
            {
                reset_applied = true;
            } else {
                stale_rej = true;
                valid = false;
            }
        }
        assert_eq!(valid, e["valid"].as_bool().unwrap(), "defReset {}", id);
        if let Some(w) = e.get("definitionChanged").and_then(|v| v.as_bool()) { assert_eq!(def_changed, w, "defReset {}", id); }
        if let Some(w) = e.get("serviceVersionChanged").and_then(|v| v.as_bool()) { assert_eq!(svc_changed, w, "defReset {}", id); }
        if let Some(w) = e.get("scopeChanged").and_then(|v| v.as_bool()) { assert_eq!(scope_changed, w, "defReset {}", id); }
        if let Some(w) = e.get("observationKindChanged").and_then(|v| v.as_bool()) { assert_eq!(obs_kind_changed, w, "defReset {}", id); }
        if let Some(w) = e.get("resetRequired").and_then(|v| v.as_bool()) { assert_eq!(reset_req, w, "defReset {}", id); }
        if let Some(w) = e.get("resetApplied").and_then(|v| v.as_bool()) { assert_eq!(reset_applied, w, "defReset {}", id); }
        assert_eq!(stale_rej, e["staleCountCarryoverRejected"].as_bool().unwrap(), "defReset {}", id);
    }

    // 6h. Transport parity (4 transportRules, 31 cases across HTTP, MCP, MPP, A2A + strict 4-way evidence separation) in Rust
    let tp_rules = pack["transportParityScenarios"]["transportRules"].as_object().unwrap();
    let tp_cases = pack["transportParityScenarios"]["cases"].as_array().unwrap();
    assert_eq!(tp_rules.len(), 4);
    assert_eq!(tp_cases.len(), 31);
    for sc in tp_cases {
        let id = sc["id"].as_str().unwrap();
        let g = &sc["given"];
        let e = &sc["expect"];
        let transport = g["transport"].as_str().unwrap();
        let rule = &tp_rules[transport];
        let kind = g["scenarioKind"].as_str().unwrap();
        let is_refusal = matches!(
            kind,
            "in_use_reuse"
                | "already_used_reuse"
                | "retention_expired_refusal"
                | "used_on_chain_refusal"
                | "settlement_unclear_refusal"
                | "facilitator_refusal_propagation"
        );
        let m_reason = g.get("machineReason").and_then(|v| v.as_str()).unwrap_or("");
        let plain_msg = g.get("plainMessage").and_then(|v| v.as_str()).unwrap_or("");
        let ra = g.get("retryAfterSeconds").and_then(|v| v.as_i64());
        let do_not_repay = g["doNotAutoRepay"].as_bool().unwrap();
        let new_chal = g["newChallengeIssued"].as_bool().unwrap();
        let charged = g["chargedForThisRequest"].as_bool().unwrap();
        let add_s = g["additionalSettlements"].as_i64().unwrap();
        let add_r = g["additionalHandlerRuns"].as_i64().unwrap();
        let auto_repay = g["autoRepayTriggered"].as_bool().unwrap();
        let mcp_accepts = g.get("mcpAcceptsPresent").and_then(|v| v.as_bool()).unwrap_or(false);
        let www_auth = g.get("wwwAuthenticatePresent").and_then(|v| v.as_bool()).unwrap_or(false);
        let content_type = g.get("contentType").and_then(|v| v.as_str()).unwrap_or("");
        let fac_prop = g.get("facilitatorErrorPropagated").and_then(|v| v.as_bool()).unwrap_or(false);
        let settle_ev = g["settlementEvidence"].as_str().unwrap();
        let exec_ev = g["executionEvidence"].as_str().unwrap();
        let deliv_ev = g["merchantDeliveryAssertion"].as_str().unwrap();
        let buyer_ev = g["buyerReceiptEvidence"].as_str().unwrap();
        let buyer_signed = g.get("buyerReceiptIndependentlySigned").and_then(|v| v.as_bool()).unwrap_or(false);

        let uses_http = rule["usesHttpStatus"].as_bool().unwrap();
        let hs_val = g.get("httpStatus");
        let hs_is_nil = hs_val.map(|v| v.is_null()).unwrap_or(true);
        let transport_status_valid = if !uses_http {
            hs_is_nil
        } else {
            let exp_st = rule["expectedStatusByScenario"].get(kind).and_then(|v| v.as_i64());
            let got_st = hs_val.and_then(|v| v.as_i64());
            exp_st.is_some() && got_st == exp_st
        };

        let mut transport_guard_valid = true;
        if is_refusal && mcp_accepts { transport_guard_valid = false; }
        if is_refusal && www_auth { transport_guard_valid = false; }
        if rule.get("requireProblemJsonOnRefusal").and_then(|v| v.as_bool()) == Some(true)
            && is_refusal
            && content_type != "application/problem+json"
        {
            transport_guard_valid = false;
        }

        let mut ret_hdr_valid = true;
        let ret_profile = g.get("retentionProfile").and_then(|v| v.as_str()).unwrap_or("");
        let is_fizzl_ret_kind = matches!(
            kind,
            "retention_expired_refusal"
                | "used_on_chain_refusal"
                | "settlement_unclear_refusal"
                | "facilitator_refusal_propagation"
        );
        let fizzl_ret_applies = ret_profile == "fizzl-declared-v1" || (ret_profile != "generic" && is_fizzl_ret_kind);
        let has_pay_id_opt = g.get("hasPaymentIdentifier").and_then(|v| v.as_bool());
        let has_pay_id = has_pay_id_opt.unwrap_or(true);
        let exp_id_win = if has_pay_id { 604800i64 } else { 0i64 };
        let exp_ans_win = if has_pay_id { 86400i64 } else { 0i64 };
        let has_ret_hdr = g
            .get("retentionHeader")
            .and_then(|v| v.as_str())
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
        let has_body_ret = g.get("bodyRetention").map(|v| !v.is_null()).unwrap_or(false);
        if fizzl_ret_applies {
            if has_pay_id_opt.is_none() { ret_hdr_valid = false; }
            if transport == "http" && !has_ret_hdr { ret_hdr_valid = false; }
            if is_refusal && matches!(transport, "http" | "mcp" | "mpp") && !has_body_ret {
                ret_hdr_valid = false;
            }
        }
        if let Some(raw_hdr) = g.get("retentionHeader") {
            if !raw_hdr.is_null() {
                let want = format!("used-payment=604800, payment-id={}, answer={}", exp_id_win, exp_ans_win);
                if raw_hdr.as_str().map(|s| s.trim() != want).unwrap_or(true) {
                    ret_hdr_valid = false;
                }
            }
        }
        if let Some(raw_br) = g.get("bodyRetention") {
            if !raw_br.is_null() {
                let ok_br = raw_br.get("usedPayment").and_then(|v| v.as_i64()) == Some(604800)
                    && raw_br.get("paymentId").and_then(|v| v.as_i64()) == Some(exp_id_win)
                    && raw_br.get("answer").and_then(|v| v.as_i64()) == Some(exp_ans_win);
                if !ok_br {
                    ret_hdr_valid = false;
                }
            }
        }

        let req_msg = rule["requireExplanatoryPlainMessage"].as_bool().unwrap();
        let trimmed_msg = plain_msg.trim();
        let msg_low = trimmed_msg.to_ascii_lowercase();
        let opaque_msg = trimmed_msg.len() < 16
            || matches!(
                msg_low.as_str(),
                "settlement failed" | "payment failed" | "internal server error" | "error" | "failed"
            );
        let mut msg_preserved = !req_msg || !opaque_msg;
        if req_msg && msg_preserved {
            msg_preserved = match kind {
                "in_use_reuse" => {
                    msg_low.contains("in use")
                        || msg_low.contains("in-use")
                        || msg_low.contains("in flight")
                        || msg_low.contains("in-flight")
                        || msg_low.contains("retry")
                        || msg_low.contains("wait")
                }
                "already_used_reuse" | "used_on_chain_refusal" => {
                    msg_low.contains("already used")
                        || msg_low.contains("already-used")
                        || msg_low.contains("used on chain")
                        || msg_low.contains("used on-chain")
                        || msg_low.contains("nothing was charged")
                        || msg_low.contains("nothing charged")
                        || msg_low.contains("do not re-sign")
                        || msg_low.contains("do not resign")
                        || msg_low.contains("new purchase without")
                }
                "retention_expired_refusal" => {
                    msg_low.contains("retention") || msg_low.contains("expired") || msg_low.contains("unknown")
                }
                "settlement_unclear_refusal" => {
                    msg_low.contains("unclear")
                        || msg_low.contains("unknown")
                        || msg_low.contains("not settled")
                        || msg_low.contains("do not re-sign")
                }
                "delivery_pending_bounded" => {
                    msg_low.contains("pending")
                        || msg_low.contains("in progress")
                        || msg_low.contains("deadline")
                        || msg_low.contains("poll")
                }
                _ => true,
            };
        }

        let mut ev_sep = true;
        if buyer_ev == "verified_independent" && !buyer_signed { ev_sep = false; }
        if deliv_ev == "recorded" && (settle_ev == "none" || exec_ev == "none") { ev_sep = false; }
        let mut ex_task_rec: Option<bool> = None;
        let mut bind_sep = true;
        let reason_ok = match kind {
            "in_use_reuse" => m_reason == "payment_in_use" && ra.map(|r| r > 0).unwrap_or(false) && !new_chal && !charged,
            "already_used_reuse" => m_reason == "payment_already_used" && do_not_repay && !charged && !new_chal,
            "retention_expired_refusal" => m_reason == "retention_expired" && do_not_repay && !charged && !new_chal,
            "used_on_chain_refusal" => m_reason == "used_on_chain" && do_not_repay && !charged && !new_chal,
            "settlement_unclear_refusal" => m_reason == "settlement_unclear" && do_not_repay && !charged && !new_chal,
            "facilitator_refusal_propagation" => {
                matches!(
                    m_reason,
                    "used_on_chain" | "payment_already_used" | "payment_in_use" | "settlement_unclear"
                ) && fac_prop
                    && do_not_repay
                    && !charged
                    && !new_chal
            }
            "interrupted_delivery_recovery" => {
                (m_reason.is_empty() || m_reason == "replayed_stored_artifact")
                    && add_s == 0
                    && add_r == 0
                    && !new_chal
                    && settle_ev == "verified"
            }
            "existing_task_recovery" => {
                let ex = g.get("existingTaskId").and_then(|v| v.as_str()).unwrap_or("").trim();
                let rec = g.get("recoveredTaskId").and_then(|v| v.as_str()).unwrap_or("");
                let new_t = g.get("newTaskCreated").and_then(|v| v.as_bool());
                let req_b = g.get("requestBindingVerified").and_then(|v| v.as_bool());
                let del_b = g.get("deliveryReceiptBindingVerified").and_then(|v| v.as_bool());
                let ok_t = !ex.is_empty() && rec == ex && new_t == Some(false);
                ex_task_rec = Some(ok_t);
                bind_sep = req_b.is_some() && del_b.is_some();
                (m_reason.is_empty() || m_reason == "recovered_existing_task")
                    && ok_t
                    && bind_sep
                    && req_b == Some(true)
                    && settle_ev == "verified"
                    && !new_chal
            }
            "delivery_pending_bounded" => {
                let dl = g.get("resolutionDeadlineSec").and_then(|v| v.as_i64()).unwrap_or(0);
                m_reason == "delivery_pending" && dl > 0 && !new_chal
            }
            _ => false,
        };
        let auto_prev = !auto_repay && add_s == 0 && !new_chal && !mcp_accepts && !www_auth && (kind != "already_used_reuse" || do_not_repay);
        let passed = transport_status_valid && transport_guard_valid && ret_hdr_valid && msg_preserved && reason_ok && auto_prev && ev_sep && bind_sep && add_s == 0 && add_r == 0 && ex_task_rec.unwrap_or(true);
        if let Some(w) = e.get("transportStatusValid").and_then(|v| v.as_bool()) { assert_eq!(transport_status_valid, w, "transport {}", id); }
        if let Some(w) = e.get("transportGuardValid").and_then(|v| v.as_bool()) { assert_eq!(transport_guard_valid, w, "transport {}", id); }
        if let Some(w) = e.get("retentionHeaderValid").and_then(|v| v.as_bool()) { assert_eq!(ret_hdr_valid, w, "transport {}", id); }
        if let Some(w) = e.get("messagePreserved").and_then(|v| v.as_bool()) { assert_eq!(msg_preserved, w, "transport {}", id); }
        if let Some(w) = e.get("reasonPreserved").and_then(|v| v.as_bool()) { assert_eq!(reason_ok, w, "transport {}", id); }
        if let Some(w) = e.get("autoRepayPrevented").and_then(|v| v.as_bool()) { assert_eq!(auto_prev, w, "transport {}", id); }
        if let Some(w) = e.get("existingTaskRecovered").and_then(|v| v.as_bool()) { assert_eq!(ex_task_rec, Some(w), "transport {}", id); }
        if let Some(w) = e.get("bindingsKeptSeparate").and_then(|v| v.as_bool()) { assert_eq!(bind_sep, w, "transport {}", id); }
        if let Some(w) = e.get("evidenceSeparationValid").and_then(|v| v.as_bool()) { assert_eq!(ev_sep, w, "transport {}", id); }
        assert_eq!(passed, e["passed"].as_bool().unwrap(), "transport {}", id);
    }

    // 6i. Separate offline Base Mainnet #8036086766 recheck evidence verification (3 blocks, 2 RPC nodes, tx receipt, 1s/68s, decide-by) in Rust
    let recheck_dir = spec_dir.join("evidence").join("base-recheck-2026-12-24");
    let rec_manifest: Value = serde_json::from_str(&read_utf8_lf(&recheck_dir.join("manifest.json"))).unwrap();
    assert_eq!(rec_manifest["schema"].as_str(), Some("agent-os-x402-base-recheck-observations/v1"));
    assert_eq!(rec_manifest["evidenceClassification"]["executionMode"].as_str(), Some("captured-public-evidence"));
    assert_eq!(rec_manifest["evidenceClassification"]["countsTowardIndependentRecoveryRuns"].as_bool(), Some(false));
    assert_eq!(rec_manifest["evidenceClassification"]["countedAsAgentOsResult"].as_bool(), Some(false));
    assert_eq!(rec_manifest["evidenceClassification"]["additionalLiveRecoveryCases"].as_u64(), Some(0));
    for (fname, meta) in rec_manifest["files"].as_object().unwrap() {
        let raw = read_utf8_lf(&recheck_dir.join(fname));
        assert_eq!(raw.len() as u64, meta["bytes"].as_u64().unwrap());
        let sha = sha256_hex(raw.as_bytes());
        assert_eq!(sha, meta["sha256"].as_str().unwrap());
        if fname == "observations.json" {
            assert_eq!(sha, recheck_cat["observationsSha256Lf"].as_str().unwrap());
        }
    }
    let rec_obs: Value = serde_json::from_str(&read_utf8_lf(&recheck_dir.join("observations.json"))).unwrap();
    let rec_exp = &rec_manifest["expectedValues"];
    let rec_prof_id = rec_obs["profile"].as_str().unwrap();
    assert_eq!(
        rail_policies[rec_prof_id]["policyDigest"].as_str(),
        rec_manifest["pinnedRailPolicy"]["policyDigest"].as_str()
    );
    assert_eq!(rec_obs["network"], rec_manifest["pinnedRailPolicy"]["network"]);
    assert_eq!(rec_obs["contract"], rec_manifest["pinnedRailPolicy"]["contract"]);
    assert_eq!(rec_obs["rpcConsensus"].as_bool(), Some(true));
    assert_eq!(rec_obs["rpcsVerified"].as_array().unwrap().len() as u64, rec_exp["rpcNodesAgreed"].as_u64().unwrap());
    assert_eq!(rec_obs["chainId"].as_u64(), Some(8453));
    assert_eq!(rec_obs["transactionReceipt"]["transactionHash"], rec_exp["transactionHash"]);
    assert_eq!(rec_obs["transactionReceipt"]["status"].as_str(), Some("0x1"));
    assert_eq!(rec_obs["transactionReceipt"]["blockNumber"], rec_exp["eventBlock"]);
    assert_eq!(rec_obs["transactionReceipt"]["usdcAuthorizationUsedCount"].as_u64(), Some(1));
    assert_eq!(rec_obs["transactionReceipt"]["usdcTransferCount"].as_u64(), Some(1));
    assert_eq!(rec_obs["transactionReceipt"]["transferFromMatchesAuthorizer"].as_bool(), Some(true));
    assert_eq!(rec_obs["transactionReceipt"]["transferValueMicroUsdc"].as_str(), Some("20000"));
    assert_eq!(rec_obs["transactionReceipt"]["unrelatedBuyerDetailsIncluded"].as_bool(), Some(false));
    let rec_blks = rec_obs["blockObservations"].as_array().unwrap();
    assert_eq!(rec_blks.len(), 3);
    let mut rec_ts_map = std::collections::BTreeMap::<i64, i64>::new();
    for b in rec_blks {
        let h = b["height"].as_i64().unwrap();
        let ts = b["timestamp"].as_i64().unwrap();
        assert_eq!(ts, b["reported"].as_i64().unwrap());
        assert_eq!(b["agrees"].as_bool(), Some(true));
        assert_eq!(b["authorizationStateAtBlock"].as_bool(), Some(true));
        assert_eq!(b["rpcConsensusCount"].as_u64(), Some(2));
        assert!(is_hex64(b["blockHash"].as_str().unwrap()));
        if h == rec_exp["eventBlock"].as_i64().unwrap() {
            assert_eq!(b["authorizationStateAtPriorBlock74634051"].as_bool(), Some(false));
        }
        rec_ts_map.insert(h, ts);
    }
    let ev_ts = rec_ts_map[&rec_exp["eventBlock"].as_i64().unwrap()];
    assert_eq!(rec_ts_map[&rec_exp["initialReadBlock"].as_i64().unwrap()] - ev_ts, 1);
    assert_eq!(rec_ts_map[&rec_exp["recheckBlock"].as_i64().unwrap()] - ev_ts, 68);
    assert_eq!(ev_ts + 60 + 3600, rec_exp["decisionDeadlineSec"].as_i64().unwrap());
    assert_eq!(rec_obs["qualifications"], rec_manifest["preservedQualifications"]);
    assert_eq!(rec_obs["qualifications"].as_array().unwrap().len(), 5);
    for false_flag in [
        "fizzlControlledBuyerPaymentVerified",
        "protocolFinalityEstablished",
        "buyerRequestOrSignatureOrExecutionEstablished",
        "buyerReceiptOrBodyFidelityEstablished",
        "liveRecoveryOrRefundEstablished",
        "settlementVanishedObservedLive",
        "vendorProfileIdImplied",
    ] {
        assert_eq!(rec_manifest["claimSeparation"][false_flag].as_bool(), Some(false));
    }

    // 6j. Proposed tests-only upstream V6-01..V6-06 draft pack consistency check in Rust (not submitted upstream)
    let up_draft: Value = serde_json::from_str(&read_utf8_lf(
        &spec_dir.join("upstream-pr-v6-01-06-draft").join("vectors-v6-01-06.json"),
    ))
    .unwrap();
    assert_eq!(up_draft["submittedUpstream"].as_bool(), Some(false));
    assert_eq!(up_draft["scopeBoundaries"]["testsOnlyProposal"].as_bool(), Some(true));
    assert_eq!(up_draft["scopeBoundaries"]["liveConformanceClaimed"].as_bool(), Some(false));
    assert_eq!(up_draft["scopeBoundaries"]["agentOsSpecific202ExcludedFromUpstreamCore"].as_bool(), Some(true));
    assert_eq!(up_draft["pinnedReferences"]["baseRequestBindingDigest"].as_str(), Some(base_dig.as_str()));
    assert_eq!(up_draft["pinnedReferences"]["strictConflictProfileDigest"], profiles["strictConflict"]["profileDigest"]);
    assert_eq!(up_draft["pinnedReferences"]["storedAnswerProfileDigest"], profiles["storedAnswer"]["profileDigest"]);
    assert_eq!(up_draft["cases"].as_array().unwrap().len(), 6);

    // 6k. Concordium transfer-first pre-finality 402 exception (16 cases incl. tx format, network binding & explicit-flag negative controls) in Rust
    let parse_ccd_tx_ref_network = |s: &str| -> Option<&'static str> {
        let stripped = s.strip_prefix("tx:")?.strip_suffix("#0")?;
        let (net, hash_part) = if let Some(rest) = stripped.strip_prefix("ccd:testnet:") {
            ("ccd:testnet", rest)
        } else if let Some(rest) = stripped.strip_prefix("ccd:mainnet:") {
            ("ccd:mainnet", rest)
        } else {
            return None;
        };
        if hash_part.len() == 64 && hash_part.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
            Some(net)
        } else {
            None
        }
    };
    let ccd_cases = pack["concordiumPreFinality402Exception"]["cases"].as_array().unwrap();
    assert_eq!(ccd_cases.len(), 16);
    for sc in ccd_cases {
        let id = sc["id"].as_str().unwrap();
        let g = &sc["given"];
        let e = &sc["expect"];
        let net = g.get("network").and_then(|v| v.as_str()).unwrap_or("");
        let flow = g.get("paymentFlow").and_then(|v| v.as_str()).unwrap_or("");
        let obs_st = g.get("observedStatus").and_then(|v| v.as_i64());
        let tx_net = g.get("walletSubmittedTxHash").and_then(|v| v.as_str()).and_then(parse_ccd_tx_ref_network);
        let tx_fin_opt = g.get("txFinalizedOnChain").and_then(|v| v.as_bool());
        let tx_rej_opt = g.get("txRejectedOnChain").and_then(|v| v.as_bool());
        let ident_retry_opt = g.get("retryCarriesIdenticalPayment").and_then(|v| v.as_bool());
        let fresh_sig_opt = g.get("freshSignatureCreated").and_then(|v| v.as_bool());
        let new_auth_opt = g.get("newAuthorizationCreated").and_then(|v| v.as_bool());
        let add_debits = g.get("additionalBuyerDebits").and_then(|v| v.as_i64());
        let new_terms_opt = g.get("challengeRequiresNewPaymentOrDifferentTerms").and_then(|v| v.as_bool());

        let is_ccd = net == "ccd:testnet" || net == "ccd:mainnet";
        let is_tf = flow == "transfer-first-pre-settled";
        let has_valid_tx_format = tx_net.is_some();
        let tx_net_matches = is_ccd && tx_net == Some(net);
        let fresh_viol = fresh_sig_opt != Some(false) || new_auth_opt != Some(false) || add_debits != Some(0);
        let mut findings = 0usize;
        if !is_ccd || !is_tf { findings += 1; }
        if obs_st != Some(402) { findings += 1; }
        if !has_valid_tx_format || (is_ccd && !tx_net_matches) { findings += 1; }
        if tx_fin_opt != Some(false) { findings += 1; }
        if tx_rej_opt != Some(false) { findings += 1; }
        if tx_fin_opt == Some(true) && tx_rej_opt == Some(true) { findings += 1; }
        if ident_retry_opt != Some(true) { findings += 1; }
        if fresh_viol { findings += 1; }
        if new_terms_opt != Some(false) { findings += 1; }
        let permitted = findings == 0;
        let ambig_blocked = !permitted
            && (!is_ccd
                || !is_tf
                || !has_valid_tx_format
                || !tx_net_matches
                || tx_fin_opt != Some(false)
                || tx_rej_opt != Some(false)
                || new_terms_opt != Some(false));
        assert_eq!(permitted, e["exceptionPermitted"].as_bool().unwrap(), "ccd402 {}", id);
        assert_eq!(permitted, e["allowIdenticalSubmittedRetry"].as_bool().unwrap(), "ccd402 {}", id);
        assert_eq!(ambig_blocked, e["ambiguousChallengeBlocked"].as_bool().unwrap(), "ccd402 {}", id);
        assert_eq!(fresh_viol, e["freshSigningViolation"].as_bool().unwrap(), "ccd402 {}", id);
    }

    // 6l. Separate offline Base Mainnet five-purchase live replay evidence verification (#8055134914 / run 51668237938) in Rust
    let live_dir = spec_dir.join("evidence").join("base-live-replay-2026-12-24");
    let live_manifest: Value = serde_json::from_str(&read_utf8_lf(&live_dir.join("manifest.json"))).unwrap();
    assert_eq!(live_manifest["schema"].as_str(), Some("agent-os-x402-base-live-replay-observations/v1"));
    assert_eq!(live_manifest["evidenceClassification"]["executionMode"].as_str(), Some("captured-public-evidence"));
    assert_eq!(live_manifest["evidenceClassification"]["countsTowardIndependentRecoveryRuns"].as_bool(), Some(false));
    assert_eq!(live_manifest["evidenceClassification"]["countedAsAgentOsResult"].as_bool(), Some(false));
    assert_eq!(live_manifest["evidenceClassification"]["additionalLiveRecoveryCases"].as_u64(), Some(0));
    for (fname, meta) in live_manifest["files"].as_object().unwrap() {
        let raw = read_utf8_lf(&live_dir.join(fname));
        assert_eq!(raw.len() as u64, meta["bytes"].as_u64().unwrap());
        let sha = sha256_hex(raw.as_bytes());
        assert_eq!(sha, meta["sha256"].as_str().unwrap());
        if fname == "observations.json" {
            assert_eq!(sha, live_replay_cat["observationsSha256Lf"].as_str().unwrap());
        }
        if fname == "corrections.json" {
            assert_eq!(sha, live_replay_cat["correctionsSha256Lf"].as_str().unwrap());
        }
    }
    let live_corr: Value = serde_json::from_str(&read_utf8_lf(&live_dir.join("corrections.json"))).unwrap();
    assert_eq!(live_corr["schema"].as_str(), Some("agent-os-x402-base-live-replay-corrections/v1"));
    assert_eq!(live_corr["sealedObservationsFile"].as_str(), Some("observations.json"));
    assert_eq!(
        live_corr["sealedObservationsSha256Lf"].as_str(),
        live_replay_cat["observationsSha256Lf"].as_str()
    );
    assert_eq!(live_corr["sealedObservationsPreservedUnchanged"].as_bool(), Some(true));
    let corr_probes = &live_corr["unpaidRetentionExpiredProbes"];
    assert_eq!(corr_probes["presentInPublishedPaidReplayRun51668237938"].as_bool(), Some(false));
    assert_eq!(corr_probes["mcpCallsPresentInPublishedPaidReplayRun51668237938"].as_bool(), Some(false));
    assert_eq!(corr_probes["evidenceClassification"].as_str(), Some("reported_transport_coverage_uncounted"));
    assert_eq!(corr_probes["reportedTransports"], serde_json::json!(["http", "mcp"]));
    assert!(corr_probes["measuredObservationCount"].is_null());
    assert!(corr_probes["observedAtUtc"].is_null());
    let corr_timing = &live_corr["publishedPaidReplayRunTiming"];
    let wf_cr = parse_iso_utc_key(corr_timing["workflowRunCreatedUtc"].as_str().unwrap()).unwrap();
    let job_st = parse_iso_utc_key(corr_timing["jobRunnerStartUtc"].as_str().unwrap()).unwrap();
    let scr_st = parse_iso_utc_key(corr_timing["livePaymentsScriptStartUtc"].as_str().unwrap()).unwrap();
    let oc_done = parse_iso_utc_key(corr_timing["onChainWindowCheckCompletedUtc"].as_str().unwrap()).unwrap();
    let wf_done = parse_iso_utc_key(corr_timing["workflowRunCompletedUtc"].as_str().unwrap()).unwrap();
    assert!(wf_cr < job_st && job_st < scr_st && scr_st < oc_done && oc_done <= wf_done);
    let pv_map = corr_timing["perVerdictFirstObservedUtc"].as_object().unwrap();
    assert_eq!(pv_map.len(), 4);
    for (v_name, v_ts) in pv_map {
        let parsed = parse_iso_utc_key(v_ts.as_str().unwrap()).unwrap();
        assert!(parsed > scr_st && parsed <= oc_done, "invalid per-verdict time for {}", v_name);
    }
    let live_obs_raw = read_utf8_lf(&live_dir.join("observations.json"));
    let mut found_addr_count = 0usize;
    let raw_bytes = live_obs_raw.as_bytes();
    let mut scan_idx = 0usize;
    while scan_idx + 2 <= raw_bytes.len() {
        if raw_bytes[scan_idx] == b'0' && (raw_bytes[scan_idx + 1] == b'x' || raw_bytes[scan_idx + 1] == b'X') {
            let prev_hex = scan_idx > 0 && raw_bytes[scan_idx - 1].is_ascii_hexdigit();
            let mut end = scan_idx + 2;
            while end < raw_bytes.len() && raw_bytes[end].is_ascii_hexdigit() {
                end += 1;
            }
            if !prev_hex && end - scan_idx == 42 {
                let addr = &live_obs_raw[scan_idx..end];
                assert!(
                    addr.eq_ignore_ascii_case("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"),
                    "Unredacted 20-byte address leaked: {}",
                    addr
                );
                found_addr_count += 1;
            }
            scan_idx = end;
        } else {
            scan_idx += 1;
        }
    }
    assert!(found_addr_count >= 1);

    let live_obs: Value = serde_json::from_str(&live_obs_raw).unwrap();
    let lev = &live_manifest["expectedValues"];
    let is_sha_digest = |s: &str| {
        s.starts_with("sha256:") && s.len() == 71 && s[7..].bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
    };
    assert_eq!(live_obs["network"], lev["network"]);
    assert_eq!(live_obs["chainId"], lev["chainId"]);
    assert_eq!(live_obs["contract"], lev["contract"]);
    assert_eq!(live_obs["rpcConsensus"].as_bool(), Some(true));
    assert_eq!(
        live_obs["rpcsVerifiedForReceiptsStateAndBalance"].as_array().unwrap().len() as u64,
        lev["receiptRpcNodesAgreed"].as_u64().unwrap()
    );
    assert_eq!(live_obs["redactionPolicy"]["rawPayerAddressPublished"].as_bool(), Some(false));
    assert_eq!(live_obs["redactionPolicy"]["rawPayeeAddressesPublished"].as_bool(), Some(false));
    assert_eq!(live_obs["redactionPolicy"]["rawAuthorizationNoncesPublished"].as_bool(), Some(false));
    assert!(is_sha_digest(live_obs["redactionPolicy"]["payerAddressSha256"].as_str().unwrap()));
    assert_eq!(live_obs["finalizedHeightCorroboration"]["allObservedBlocksFinalizedAtRead"].as_bool(), Some(true));
    let lw = &live_obs["windowVerification"];
    let scan_from = lev["scanFromBlock"].as_i64().unwrap();
    let scan_to = lev["scanToBlock"].as_i64().unwrap();
    let scan_to_ts = lev["scanToBlockTimestamp"].as_i64().unwrap();
    assert_eq!(lw["preRunBlock"]["height"].as_i64(), lev["preRunBlock"].as_i64());
    assert_eq!(lw["scanFromBlock"]["height"].as_i64(), Some(scan_from));
    assert_eq!(lw["scanToBlock"]["height"].as_i64(), Some(scan_to));
    assert_eq!(lw["scanToBlock"]["timestamp"].as_i64(), Some(scan_to_ts));
    assert!(scan_to <= live_obs["finalizedHeightCorroboration"]["mainnetBaseOrgFinalizedHeight"].as_i64().unwrap());
    assert!(scan_to <= live_obs["finalizedHeightCorroboration"]["publicNodeFinalizedHeight"].as_i64().unwrap());
    let bal_pre = lw["balancePreBlockMicroUsdc"].as_str().unwrap().parse::<i64>().unwrap();
    let bal_end = lw["balanceEndBlockMicroUsdc"].as_str().unwrap().parse::<i64>().unwrap();
    let bal_delta = lev["balanceDeltaMicroUsdc"].as_str().unwrap().parse::<i64>().unwrap();
    assert_eq!(bal_pre - bal_end, bal_delta);
    assert_eq!(lw["balanceDeltaRpcConsensusCount"].as_u64(), lev["receiptRpcNodesAgreed"].as_u64());
    assert_eq!(lw["outgoingUsdcTransferCount"].as_u64(), lev["outgoingUsdcTransferCount"].as_u64());
    assert_eq!(lw["outgoingUsdcAuthUsedCount"].as_u64(), lev["outgoingUsdcAuthUsedCount"].as_u64());
    assert_eq!(lw["additionalOutgoingTransfers"].as_u64(), lev["additionalOutgoingTransfers"].as_u64());
    assert_eq!(lw["totalMicroUsdc"], lev["totalMicroUsdc"]);
    assert_eq!(lw["totalUsdcDecimal"], lev["totalUsdcDecimal"]);
    assert_eq!(
        live_obs["fizzlReportedApplicationBehaviors"]["reportedByPublisherNotIndependentlyObservedOnWire"].as_bool(),
        Some(true)
    );

    let purchases = live_obs["verifiedPurchases"].as_array().unwrap();
    assert_eq!(purchases.len() as u64, lev["purchaseCount"].as_u64().unwrap());
    let mut seen_tx_live = BTreeSet::<String>::new();
    let mut seen_nonce_live = BTreeSet::<String>::new();
    let mut sum_micro_live = 0i64;
    let mut unused_rep_live = 0u64;
    let mut prev_blk_live = scan_from - 1;
    for p in purchases {
        let txh = p["transactionHash"].as_str().unwrap();
        assert!(is_hex64(txh) && seen_tx_live.insert(txh.to_string()));
        assert_eq!(p["status"].as_str(), Some("0x1"));
        let blk = p["blockNumber"].as_i64().unwrap();
        assert!(blk >= scan_from && blk <= scan_to && blk > prev_blk_live);
        prev_blk_live = blk;
        assert!(is_hex64(p["blockHash"].as_str().unwrap()));
        assert_eq!(p["totalLogCount"].as_u64(), Some(2));
        assert_eq!(p["usdcLogCount"].as_u64(), Some(2));
        assert_eq!(p["transferFromMatchesAuthorizer"].as_bool(), Some(true));
        assert_eq!(p["payerAddressSha256"], live_obs["redactionPolicy"]["payerAddressSha256"]);
        assert!(is_sha_digest(p["payeeAddressSha256"].as_str().unwrap()));
        let onh = p["originalNonceSha256"].as_str().unwrap();
        assert!(is_sha_digest(onh) && seen_nonce_live.insert(onh.to_string()));
        assert_eq!(p["authorizationStateAtPriorBlock"].as_bool(), Some(false));
        assert_eq!(p["authorizationStateAtTxBlock"].as_bool(), Some(true));
        assert_eq!(p["authorizationStateAtEndBlock"].as_bool(), Some(true));
        assert_eq!(p["rpcConsensusCount"].as_u64(), lev["receiptRpcNodesAgreed"].as_u64());
        sum_micro_live += p["transferValueMicroUsdc"].as_str().unwrap().parse::<i64>().unwrap();
        if !p["replacementAuthorization"].is_null() {
            let rep = &p["replacementAuthorization"];
            let rnh = rep["replacementNonceSha256"].as_str().unwrap();
            assert!(is_sha_digest(rnh) && seen_nonce_live.insert(rnh.to_string()));
            assert_eq!(rep["authorizationStateAtEndBlock"].as_bool(), Some(false));
            let diff = scan_to_ts - rep["validBeforeSec"].as_i64().unwrap();
            assert_eq!(diff, rep["endBlockTimestampMinusValidBeforeSec"].as_i64().unwrap());
            assert!(diff > 60);
            assert_eq!(rep["strictlyPastValidBeforeAtEndBlock"].as_bool(), Some(true));
            assert_eq!(rep["rpcConsensusCount"].as_u64(), lev["receiptRpcNodesAgreed"].as_u64());
            unused_rep_live += 1;
        }
    }
    assert_eq!(sum_micro_live, bal_delta);
    assert_eq!(unused_rep_live, lev["unusedReplacementAuthorizationsAfterExpiry"].as_u64().unwrap());
    assert_eq!(live_obs["qualifications"], live_manifest["preservedQualifications"]);
    assert_eq!(live_obs["qualifications"].as_array().unwrap().len() as u64, lev["qualificationsCount"].as_u64().unwrap());
    for true_flag in [
        "fiveBaseReceiptsVerifiedOnTwoRpcNodes",
        "fiveMatchingUsdcAuthAndTransferEventsVerified",
        "total0034UsdcOutflowAndBalanceDeltaVerified",
        "fiveConsumedOriginalAuthorizationsVerified",
        "fourUnusedReplacementAuthorizationsAfterExpiryVerified",
        "zeroAdditionalOutgoingTransfersInBlocks74782857To74784858Verified",
        "walletAddressesAndRawNoncesRedacted",
    ] {
        assert_eq!(live_manifest["claimSeparation"][true_flag].as_bool(), Some(true));
    }
    for false_flag in [
        "fizzlReportedApplicationBehaviorsIndependentlyObservedByAgentOs",
        "unpaidRetentionExpiredProbesPresentInRun51668237938",
        "agentOsLiveRecoveryRunsAdded",
        "protocolFinalityEstablished",
        "buyerReceiptOrBodyFidelityIndependentlyVerified",
        "paymentInUseOrUsedOnChainOrSettlementUnclearObservedLive",
        "settlementVanishedOrMppRefusalsObservedLive",
        "vendorProfileIdImplied",
    ] {
        assert_eq!(live_manifest["claimSeparation"][false_flag].as_bool(), Some(false));
    }

    // 6m. Proposed client-side durable recovery ledger profile (42 portable state-transition & negative-control cases) in Rust
    let is_trusted_resolver_endpoint = |s: &str| -> bool {
        let t = s.trim();
        if let Some(rest) = t.strip_prefix("https://") {
            return rest.len() >= 2
                && !rest.chars().any(|c| c.is_whitespace())
                && !matches!(rest.as_bytes()[0], b'/' | b'$' | b'.' | b'?' | b'#');
        }
        if let Some(rest) = t.strip_prefix("http://127.0.0.1").or_else(|| t.strip_prefix("http://localhost")) {
            if rest.starts_with('/') {
                return !rest.chars().any(|c| c.is_whitespace());
            }
            if let Some(after_colon) = rest.strip_prefix(':') {
                if let Some(slash_idx) = after_colon.find('/') {
                    let port = &after_colon[..slash_idx];
                    let path = &after_colon[slash_idx..];
                    return !port.is_empty()
                        && port.bytes().all(|b| b.is_ascii_digit())
                        && !path.chars().any(|c| c.is_whitespace());
                }
            }
        }
        false
    };
    let is_pos_int_str = |s: &str| -> bool {
        let t = s.trim();
        !t.is_empty()
            && (b'1'..=b'9').contains(&t.as_bytes()[0])
            && t.bytes().all(|b| b.is_ascii_digit())
    };
    let is_equiv_tx_ref = |s: &str| -> bool { is_hex64_v6(s) || parse_ccd_tx_ref_network(s).is_some() };
    let has_auth_payment_assoc = |r: &Value, pay_id: &str, req_dig: &str, auth_dig: &str| -> bool {
        if r.get("paymentIdentifier").and_then(|v| v.as_str()) != Some(pay_id)
            || r.get("requestDigest").and_then(|v| v.as_str()) != Some(req_dig)
        {
            return false;
        }
        if let Some(raw_ra) = r.get("authorizationDigest") {
            if !raw_ra.is_null() {
                return raw_ra
                    .as_str()
                    .map(|s| is_sha_digest(s) && s == auth_dig)
                    .unwrap_or(false);
            }
        }
        let Some(proof) = r.get("equivalentPaymentProof").filter(|v| v.is_object()) else {
            return false;
        };
        matches!(
            proof.get("kind").and_then(|v| v.as_str()),
            Some("signed_settlement_receipt") | Some("finalized_tx_binding")
        ) && proof.get("verifiedForCaller").and_then(|v| v.as_bool()) == Some(true)
            && proof.get("paymentIdentifier").and_then(|v| v.as_str()) == Some(pay_id)
            && proof.get("requestDigest").and_then(|v| v.as_str()) == Some(req_dig)
            && proof
                .get("txRef")
                .and_then(|v| v.as_str())
                .map(is_equiv_tx_ref)
                .unwrap_or(false)
    };
    let cl_prof = &pack["clientRecoveryLedgerProfile"];
    assert_eq!(cl_prof["executionMode"].as_str(), Some("synthetic-model"));
    let cl_cases = cl_prof["cases"].as_array().unwrap();
    assert_eq!(cl_cases.len(), 42);
    for sc in cl_cases {
        let id = sc["id"].as_str().unwrap();
        let g = &sc["given"];
        let e = &sc["expect"];

        let pre_persist = g.get("preTransmitPersisted").and_then(|v| v.as_bool()) == Some(true);
        let rec_id = g.get("recoveryIdentity").and_then(|v| v.as_str()).unwrap_or("");
        let pay_id = g.get("paymentIdentifier").and_then(|v| v.as_str()).unwrap_or("");
        let req_dig = g.get("requestDigest").and_then(|v| v.as_str()).unwrap_or("");
        let auth_dig = g.get("authorizationDigest").and_then(|v| v.as_str()).unwrap_or("");
        let amt_str = g.get("reservedAmountMicroUnits").and_then(|v| v.as_str()).unwrap_or("");
        let res_ep = g.get("resolverEndpoint").and_then(|v| v.as_str()).unwrap_or("");
        let prior_state = g.get("priorLedgerState").and_then(|v| v.as_str()).unwrap_or("");
        let prior_deliv_state = g.get("priorDeliveryState").and_then(|v| v.as_str()).unwrap_or("");
        let conf_rec = g.get("confirmedReceiptPresent").and_then(|v| v.as_bool()) == Some(true);
        let caller_ent = g.get("callerEntitled").and_then(|v| v.as_bool());
        let res_resp = g.get("resolverResponse").filter(|v| v.is_object());

        let pre_complete = pre_persist
            && !rec_id.trim().is_empty()
            && is_valid_payment_id_v6(pay_id)
            && is_sha_digest(req_dig)
            && is_sha_digest(auth_dig)
            && is_pos_int_str(amt_str)
            && is_trusted_resolver_endpoint(res_ep);

        let mut tx_permitted = true;
        let mut receipt_first = false;
        let mut downgrade_prev = false;
        let mut opaque_404 = false;
        let mut verdict = "could_not_check";
        let mut deliv_state = "unknown";
        let mut budget_action = "keep_locked";
        let mut budget_released = false;
        let mut spend_count = 0i64;
        let mut auth_source = "none";

        if !pre_complete {
            tx_permitted = false;
            deliv_state = "none";
            budget_action = "reject_unpersisted";
        } else if caller_ent == Some(false) {
            if let Some(r) = res_resp {
                let st = r.get("httpStatus").and_then(|v| v.as_i64());
                let cd = r.get("code").and_then(|v| v.as_str());
                opaque_404 = st == Some(404) && matches!(cd, None | Some("") | Some("recovery_not_found"));
            }
            deliv_state = "none";
            budget_action = "keep_locked";
        } else if prior_state == "proven_not_settled" {
            receipt_first = true;
            downgrade_prev =
                res_resp.is_some() || g.get("eip3009Fixture").map(|v| !v.is_null()).unwrap_or(false);
            verdict = "proven_not_settled";
            deliv_state = "none";
            budget_action = "keep_released_once";
            budget_released = false;
            spend_count = 0;
            auth_source = "persisted_non_settlement_proof";
        } else if prior_state == "settled" || conf_rec {
            receipt_first = true;
            let mut later_uncertain = false;
            let mut verified_deliv_200 = false;
            if let Some(r) = res_resp {
                let te = r.get("transportError").and_then(|v| v.as_str()).unwrap_or("");
                let st = r.get("httpStatus").and_then(|v| v.as_i64());
                let cd = r.get("code").and_then(|v| v.as_str()).unwrap_or("");
                let rsn = r.get("reason").and_then(|v| v.as_str()).unwrap_or("");
                if !te.is_empty()
                    || matches!(st, Some(404) | Some(410) | Some(503) | Some(502) | Some(500))
                    || cd == "payment_unknown"
                    || rsn == "retention_expired"
                {
                    later_uncertain = true;
                }
                let q_ep = r.get("queriedEndpoint").and_then(|v| v.as_str()).unwrap_or("");
                let authed = r.get("authenticatedForCaller").and_then(|v| v.as_bool()) == Some(true);
                if te.is_empty()
                    && q_ep.trim() == res_ep.trim()
                    && authed
                    && has_auth_payment_assoc(r, pay_id, req_dig, auth_dig)
                    && st == Some(200)
                    && matches!(cd, "" | "stored_answer")
                    && matches!(rsn, "" | "stored_answer" | "replayed_stored_artifact")
                {
                    verified_deliv_200 = true;
                }
            }
            downgrade_prev = later_uncertain;
            verdict = "settled";
            deliv_state = if prior_deliv_state == "delivered" || verified_deliv_200 {
                "delivered"
            } else {
                "delivery_unavailable"
            };
            budget_action = "keep_accounted_spend_once";
            spend_count = 1;
            auth_source = "persisted_receipt";
        } else {
            let mut res_verdict: Option<&'static str> = None;
            let mut res_deliv = "unknown";
            if let Some(r) = res_resp {
                let q_ep = r.get("queriedEndpoint").and_then(|v| v.as_str()).unwrap_or("");
                let te = r.get("transportError").and_then(|v| v.as_str()).unwrap_or("");
                let authed = r.get("authenticatedForCaller").and_then(|v| v.as_bool()) == Some(true);
                let st = r.get("httpStatus").and_then(|v| v.as_i64());
                let cd = r.get("code").and_then(|v| v.as_str()).unwrap_or("");
                let rsn = r.get("reason").and_then(|v| v.as_str()).unwrap_or("");
                let ep_match = q_ep.trim() == res_ep.trim();
                let bind_match = has_auth_payment_assoc(r, pay_id, req_dig, auth_dig);

                if !ep_match || !te.is_empty() || !authed {
                    res_verdict = Some("could_not_check");
                } else if matches!(st, Some(404) | Some(410) | Some(402) | Some(500) | Some(502) | Some(503)) {
                    res_verdict = Some("could_not_check");
                } else if st == Some(409)
                    && (matches!(cd, "payment_unknown" | "payment_in_use" | "operation_in_flight")
                        || matches!(rsn, "retention_expired" | "settlement_unclear" | "used_on_chain"))
                {
                    res_verdict = Some("could_not_check");
                } else if !bind_match {
                    res_verdict = Some("could_not_check");
                } else if st == Some(200)
                    && matches!(cd, "" | "stored_answer")
                    && matches!(rsn, "" | "stored_answer" | "replayed_stored_artifact")
                {
                    res_verdict = Some("settled");
                    res_deliv = "delivered";
                } else if st == Some(409) && matches!(cd, "already_paid" | "payment_already_used") {
                    res_verdict = Some("settled");
                    res_deliv = "delivery_unavailable";
                } else if st == Some(202) && cd == "reconciliationRequired" {
                    res_verdict = Some("settled");
                    res_deliv = "reconciliation_required";
                } else {
                    res_verdict = Some("could_not_check");
                }
            }

            let mut chain_verdict: Option<&'static str> = None;
            if let Some(fx) = g.get("eip3009Fixture").filter(|v| v.is_object()) {
                let bound = g.get("boundAuthorization").filter(|v| v.is_object());
                let cc = &fx["chainClock"];
                let cr = &fx["chainRead"];
                let same_finalized_block_bound = cc.get("blockTag").and_then(|v| v.as_str()) == Some("finalized")
                    && cr.get("blockTag").and_then(|v| v.as_str()) == Some("finalized")
                    && match (
                        cc.get("observedBlockHeight").and_then(|v| v.as_i64()),
                        cr.get("observedBlockHeight").and_then(|v| v.as_i64()),
                    ) {
                        (Some(ch), Some(rh)) => ch > 0 && ch == rh,
                        _ => false,
                    }
                    && match (
                        cc.get("blockHash").and_then(|v| v.as_str()),
                        cr.get("blockHash").and_then(|v| v.as_str()),
                    ) {
                        (Some(ch), Some(rh)) => is_hex64_v6(ch) && is_hex64_v6(rh) && ch.eq_ignore_ascii_case(rh),
                        _ => false,
                    };
                if bound.map(|b| verify_reservation_authorization_association_v6(b, &fx["authorization"])).unwrap_or(false)
                    && same_finalized_block_bound
                {
                    let dec = evaluate_eip3009_v6(fx);
                    if dec.settlement_state == "confirmed_settled" {
                        chain_verdict = Some("settled");
                    } else if dec.eligible_for_release
                        && matches!(dec.settlement_state, "confirmed_unused_expired" | "confirmed_canceled")
                    {
                        chain_verdict = Some("proven_not_settled");
                    } else {
                        chain_verdict = Some("could_not_check");
                    }
                } else {
                    chain_verdict = Some("could_not_check");
                }
            }

            if res_verdict == Some("settled") && chain_verdict == Some("proven_not_settled") {
                verdict = "could_not_check";
                deliv_state = "unknown";
                budget_action = "keep_locked";
                budget_released = false;
                spend_count = 0;
                auth_source = "none";
            } else if chain_verdict == Some("proven_not_settled") {
                verdict = "proven_not_settled";
                deliv_state = "none";
                budget_action = "release_reservation";
                budget_released = true;
                spend_count = 0;
                auth_source = "eip3009_chain";
            } else if chain_verdict == Some("settled") || res_verdict == Some("settled") {
                verdict = "settled";
                deliv_state = if res_verdict == Some("settled") { res_deliv } else { "delivery_unavailable" };
                budget_action = "convert_to_spend_once";
                budget_released = false;
                spend_count = 1;
                auth_source = if chain_verdict == Some("settled") && res_verdict == Some("settled") {
                    "resolver_and_eip3009_chain"
                } else if chain_verdict == Some("settled") {
                    "eip3009_chain"
                } else {
                    "authenticated_resolver"
                };
            }
        }

        if let Some(w) = e.get("transmissionPermitted").and_then(|v| v.as_bool()) { assert_eq!(tx_permitted, w, "clientLedger {}", id); }
        if let Some(w) = e.get("receiptFirstApplied").and_then(|v| v.as_bool()) { assert_eq!(receipt_first, w, "clientLedger {}", id); }
        if let Some(w) = e.get("downgradePrevented").and_then(|v| v.as_bool()) { assert_eq!(downgrade_prev, w, "clientLedger {}", id); }
        if let Some(w) = e.get("opaque404Preserved").and_then(|v| v.as_bool()) { assert_eq!(opaque_404, w, "clientLedger {}", id); }
        if let Some(w) = e.get("settlementVerdict").and_then(|v| v.as_str()) { assert_eq!(verdict, w, "clientLedger {}", id); }
        if let Some(w) = e.get("deliveryState").and_then(|v| v.as_str()) { assert_eq!(deliv_state, w, "clientLedger {}", id); }
        if let Some(w) = e.get("budgetAction").and_then(|v| v.as_str()) { assert_eq!(budget_action, w, "clientLedger {}", id); }
        if let Some(w) = e.get("budgetHeadroomReleased").and_then(|v| v.as_bool()) { assert_eq!(budget_released, w, "clientLedger {}", id); }
        if let Some(w) = e.get("accountedSpendCount").and_then(|v| v.as_i64()) { assert_eq!(spend_count, w, "clientLedger {}", id); }
        if let Some(w) = e.get("authoritativeSource").and_then(|v| v.as_str()) { assert_eq!(auth_source, w, "clientLedger {}", id); }
        if let Some(w) = e.get("autoRepayAllowed").and_then(|v| v.as_bool()) { assert!(!w, "clientLedger {}", id); }
        if let Some(w) = e.get("freshAuthorizationAllowed").and_then(|v| v.as_bool()) { assert!(!w, "clientLedger {}", id); }
        if let Some(w) = e.get("duplicateExecutionAllowed").and_then(|v| v.as_bool()) { assert!(!w, "clientLedger {}", id); }
    }

    // 6n. Proposed EIP-3009 chain-query identity binding & attribution profile (#8062518297, 13 additive portable cases + 4 redacted Base pairs) in Rust
    let cqb_pack: Value = serde_json::from_str(&read_utf8_lf(
        &spec_dir.join("x402-delivery-recovery-4774-v6-chain-query-binding.json"),
    ))
    .unwrap();
    assert_eq!(cqb_pack["schema"].as_str(), Some("agent-os.x402.delivery-recovery.chain-query-binding.v6"));
    assert_eq!(cqb_pack["executionMode"].as_str(), Some("synthetic-model"));
    assert_eq!(cqb_pack["countsTowardIndependentRecoveryRuns"].as_bool(), Some(false));
    assert_eq!(cqb_pack["requiresExplicitChainQueryIdentity"].as_bool(), Some(true));
    assert_eq!(cqb_pack["noNewLiveTransactions"].as_bool(), Some(true));
    assert_eq!(cqb_pack["rawNonceRedactionPreserved"].as_bool(), Some(true));
    let cqb_cases = cqb_pack["cases"].as_array().unwrap();
    assert_eq!(cqb_cases.len(), 13);

    // Cross-verify the 4 redacted Base Mainnet original/replacement pairs against base-live-replay-2026-12-24/observations.json
    let ref_base = &cqb_pack["referencedBaseOriginalReplacementPairs"];
    let live_obs_raw_cqb = read_utf8_lf(
        &spec_dir.join("evidence").join("base-live-replay-2026-12-24").join("observations.json"),
    );
    let live_obs_cqb: Value = serde_json::from_str(&live_obs_raw_cqb).unwrap();
    assert_eq!(sha256_hex(live_obs_raw_cqb.as_bytes()), ref_base["evidenceSha256"].as_str().unwrap());
    assert_eq!(ref_base["network"], live_obs_cqb["network"]);
    assert_eq!(ref_base["contract"], live_obs_cqb["contract"]);
    assert_eq!(ref_base["endBlockHeight"], live_obs_cqb["windowVerification"]["scanToBlock"]["height"]);
    assert_eq!(ref_base["endBlockHash"], live_obs_cqb["windowVerification"]["scanToBlock"]["blockHash"]);
    assert_eq!(ref_base["endBlockTimestamp"], live_obs_cqb["windowVerification"]["scanToBlock"]["timestamp"]);
    assert_eq!(ref_base["rawPayerAddressPublished"].as_bool(), Some(false));
    assert_eq!(ref_base["rawPayeeAddressesPublished"].as_bool(), Some(false));
    assert_eq!(ref_base["rawAuthorizationNoncesPublished"].as_bool(), Some(false));
    assert_eq!(ref_base["payerAddressSha256"], live_obs_cqb["redactionPolicy"]["payerAddressSha256"]);
    assert_eq!(ref_base["additionalLiveRecoveryCases"].as_i64(), Some(0));
    let ref_pairs = ref_base["pairs"].as_array().unwrap();
    assert_eq!(ref_pairs.len(), 4);
    let obs_purchases = live_obs_cqb["verifiedPurchases"].as_array().unwrap();
    let mut seen_pair_nonces: std::collections::HashSet<String> = std::collections::HashSet::new();
    for pair in ref_pairs {
        let pid = pair["purchaseId"].as_str().unwrap();
        let obs = obs_purchases.iter().find(|p| p["id"].as_str() == Some(pid)).unwrap();
        let rep = &obs["replacementAuthorization"];
        assert!(rep.is_object(), "pair {} must have replacementAuthorization", pid);
        assert_eq!(pair["transactionHash"], obs["transactionHash"]);
        assert_eq!(pair["receiptBlockNumber"], obs["blockNumber"]);
        assert_eq!(pair["receiptBlockHash"], obs["blockHash"]);
        assert_eq!(pair["receiptBlockTimestamp"], obs["blockTimestamp"]);
        let orig_sha = pair["originalNonceSha256"].as_str().unwrap();
        let repl_sha = pair["replacementNonceSha256"].as_str().unwrap();
        assert!(is_sha_digest(orig_sha) && is_sha_digest(repl_sha) && orig_sha != repl_sha);
        assert!(seen_pair_nonces.insert(orig_sha.to_string()));
        assert!(seen_pair_nonces.insert(repl_sha.to_string()));
        assert_eq!(orig_sha, obs["originalNonceSha256"].as_str().unwrap());
        assert_eq!(pair["originalAuthorizationStateAtEndBlock"].as_bool(), Some(true));
        assert_eq!(obs["authorizationStateAtEndBlock"].as_bool(), Some(true));
        assert_eq!(repl_sha, rep["replacementNonceSha256"].as_str().unwrap());
        assert_eq!(pair["replacementValidBeforeSec"], rep["validBeforeSec"]);
        assert_eq!(pair["replacementAuthorizationStateAtEndBlock"].as_bool(), Some(false));
        assert_eq!(rep["authorizationStateAtEndBlock"].as_bool(), Some(false));
        let delta = pair["replacementEndBlockMinusValidBeforeSec"].as_i64().unwrap();
        assert_eq!(delta, rep["endBlockTimestampMinusValidBeforeSec"].as_i64().unwrap());
        assert_eq!(
            ref_base["endBlockTimestamp"].as_i64().unwrap() - pair["replacementValidBeforeSec"].as_i64().unwrap(),
            delta
        );
        assert!(delta > 60);
    }

    let is_evm_addr_cqb = |s: &str| {
        s.len() == 42 && s.starts_with("0x") && s[2..].bytes().all(|b| b.is_ascii_hexdigit())
    };
    for sc in cqb_cases {
        let id = sc["id"].as_str().unwrap();
        let g = &sc["given"];
        let e = &sc["expect"];
        let prior_state = g.get("priorLedgerState").and_then(|v| v.as_str()).unwrap_or("");
        let prior_deliv_state = g.get("priorDeliveryState").and_then(|v| v.as_str()).unwrap_or("");
        let conf_rec = g.get("confirmedReceiptPresent").and_then(|v| v.as_bool()) == Some(true);
        let res_ep = g.get("resolverEndpoint").and_then(|v| v.as_str()).unwrap_or("");
        let pay_id = g.get("paymentIdentifier").and_then(|v| v.as_str()).unwrap_or("");
        let req_dig = g.get("requestDigest").and_then(|v| v.as_str()).unwrap_or("");
        let auth_dig = g.get("authorizationDigest").and_then(|v| v.as_str()).unwrap_or("");
        let res_resp = g.get("resolverResponse").filter(|v| v.is_object());
        let prior_attr = g.get("priorChainEvidenceAttribution").filter(|v| v.is_object()).cloned();

        let mut receipt_first = false;
        let mut downgrade_prev = false;
        let mut verdict = "could_not_check";
        let mut deliv_state = "unknown";
        let mut budget_action = "keep_locked";
        let mut budget_released = false;
        let mut spend_count = 0i64;
        let mut auth_source = "none";
        let mut attr: Option<Value> = None;

        if prior_state == "proven_not_settled" {
            receipt_first = true;
            downgrade_prev = res_resp.is_some();
            verdict = "proven_not_settled";
            deliv_state = "none";
            budget_action = "keep_released_once";
            budget_released = false;
            spend_count = 0;
            auth_source = "persisted_non_settlement_proof";
            attr = prior_attr;
        } else if prior_state == "settled" || conf_rec {
            receipt_first = true;
            downgrade_prev = res_resp.is_some();
            verdict = "settled";
            deliv_state = if prior_deliv_state.is_empty() { "delivery_unavailable" } else { prior_deliv_state };
            budget_action = "keep_accounted_spend_once";
            budget_released = false;
            spend_count = 1;
            auth_source = "persisted_receipt";
            attr = prior_attr;
        } else {
            let mut res_verdict: Option<&'static str> = None;
            let mut res_deliv = "unknown";
            if let Some(r) = res_resp {
                let q_ep = r.get("queriedEndpoint").and_then(|v| v.as_str()).unwrap_or("");
                let te = r.get("transportError").and_then(|v| v.as_str()).unwrap_or("");
                let authed = r.get("authenticatedForCaller").and_then(|v| v.as_bool()) == Some(true);
                let st = r.get("httpStatus").and_then(|v| v.as_i64());
                let cd = r.get("code").and_then(|v| v.as_str()).unwrap_or("");
                let rsn = r.get("reason").and_then(|v| v.as_str()).unwrap_or("");
                if q_ep.trim() != res_ep.trim()
                    || !te.is_empty()
                    || !authed
                    || matches!(st, Some(404) | Some(410) | Some(402) | Some(500) | Some(502) | Some(503))
                    || (st == Some(409) && (cd == "payment_unknown" || rsn == "retention_expired"))
                    || !has_auth_payment_assoc(r, pay_id, req_dig, auth_dig)
                {
                    res_verdict = Some("could_not_check");
                } else if st == Some(200) {
                    res_verdict = Some("settled");
                    res_deliv = "delivered";
                } else {
                    res_verdict = Some("could_not_check");
                }
            }

            let mut chain_verdict: Option<&'static str> = None;
            let mut verified_attr: Option<Value> = None;
            if let Some(fx) = g.get("eip3009Fixture").filter(|v| v.is_object()) {
                let dec_direct = evaluate_eip3009_v6(fx);
                let exp_dec = &fx["expectedDecision"];
                assert_eq!(dec_direct.reservation_action, exp_dec["reservationAction"].as_str().unwrap(), "cqb {}", id);
                assert_eq!(dec_direct.eligible_for_release, exp_dec["eligibleForRelease"].as_bool().unwrap(), "cqb {}", id);
                assert_eq!(dec_direct.settlement_state, exp_dec["settlementState"].as_str().unwrap(), "cqb {}", id);

                let bound = g.get("boundAuthorization").filter(|v| v.is_object());
                let cc = &fx["chainClock"];
                let cr = &fx["chainRead"];
                let explicit_query_opt = bound.and_then(|b| {
                    if cr.get("ambiguousQueryIdentity").and_then(|v| v.as_bool()) == Some(true) {
                        return None;
                    }
                    let q_net = cr.get("queriedNetwork").and_then(|v| v.as_str()).map(|s| s.trim()).filter(|s| !s.is_empty())?;
                    let q_tok = cr.get("queriedToken").and_then(|v| v.as_str()).map(|s| s.trim()).filter(|s| is_evm_addr_cqb(s))?;
                    let q_auth = cr.get("queriedAuthorizer").and_then(|v| v.as_str()).map(|s| s.trim()).filter(|s| is_evm_addr_cqb(s))?;
                    let q_nonce = cr.get("queriedNonce").and_then(|v| v.as_str()).map(|s| s.trim()).filter(|s| is_hex64_v6(s))?;
                    if q_net.eq_ignore_ascii_case(b["network"].as_str()?.trim())
                        && q_tok.eq_ignore_ascii_case(b["token"].as_str()?.trim())
                        && q_auth.eq_ignore_ascii_case(b["from"].as_str()?.trim())
                        && q_nonce.eq_ignore_ascii_case(b["nonce"].as_str()?.trim())
                    {
                        Some((q_net, q_tok, q_auth, q_nonce))
                    } else {
                        None
                    }
                });
                let same_fin_block = cc.get("blockTag").and_then(|v| v.as_str()) == Some("finalized")
                    && cr.get("blockTag").and_then(|v| v.as_str()) == Some("finalized")
                    && match (
                        cc.get("observedBlockHeight").and_then(|v| v.as_i64()),
                        cr.get("observedBlockHeight").and_then(|v| v.as_i64()),
                        cc.get("blockTimeSec").and_then(|v| v.as_i64()),
                    ) {
                        (Some(ch), Some(rh), Some(bt)) => ch > 0 && ch == rh && bt > 0,
                        _ => false,
                    }
                    && match (
                        cc.get("blockHash").and_then(|v| v.as_str()),
                        cr.get("blockHash").and_then(|v| v.as_str()),
                    ) {
                        (Some(ch), Some(rh)) => is_hex64_v6(ch) && is_hex64_v6(rh) && ch.eq_ignore_ascii_case(rh),
                        _ => false,
                    };

                if let (Some(b), Some((q_net, q_tok, q_auth, q_nonce))) = (bound, explicit_query_opt) {
                    if verify_reservation_authorization_association_v6(b, &fx["authorization"]) && same_fin_block {
                        let built_attr = serde_json::json!({
                            "queriedNetwork": q_net,
                            "queriedToken": q_tok,
                            "queriedAuthorizer": q_auth,
                            "queriedNonce": q_nonce,
                            "blockTag": "finalized",
                            "observedBlockHeight": cc["observedBlockHeight"].as_i64().unwrap(),
                            "blockHash": cc["blockHash"].as_str().unwrap(),
                            "blockTimeSec": cc["blockTimeSec"].as_i64().unwrap(),
                        });
                        if dec_direct.settlement_state == "confirmed_settled" {
                            chain_verdict = Some("settled");
                            verified_attr = Some(built_attr);
                        } else if dec_direct.eligible_for_release
                            && matches!(dec_direct.settlement_state, "confirmed_unused_expired" | "confirmed_canceled")
                        {
                            chain_verdict = Some("proven_not_settled");
                            verified_attr = Some(built_attr);
                        } else {
                            chain_verdict = Some("could_not_check");
                        }
                    } else {
                        chain_verdict = Some("could_not_check");
                    }
                } else {
                    chain_verdict = Some("could_not_check");
                }
            }

            if res_verdict == Some("settled") && chain_verdict == Some("proven_not_settled") {
                verdict = "could_not_check";
                deliv_state = "unknown";
                budget_action = "keep_locked";
                budget_released = false;
                spend_count = 0;
                auth_source = "none";
                attr = None;
            } else if chain_verdict == Some("proven_not_settled") {
                verdict = "proven_not_settled";
                deliv_state = "none";
                budget_action = "release_reservation";
                budget_released = true;
                spend_count = 0;
                auth_source = "eip3009_chain";
                attr = verified_attr;
            } else if chain_verdict == Some("settled") || res_verdict == Some("settled") {
                verdict = "settled";
                deliv_state = if res_verdict == Some("settled") { res_deliv } else { "delivery_unavailable" };
                budget_action = "convert_to_spend_once";
                budget_released = false;
                spend_count = 1;
                if chain_verdict == Some("settled") {
                    auth_source = "eip3009_chain";
                    attr = verified_attr;
                } else {
                    auth_source = "authenticated_resolver";
                }
            }
        }

        if let Some(w) = e.get("receiptFirstApplied").and_then(|v| v.as_bool()) { assert_eq!(receipt_first, w, "cqb {}", id); }
        if let Some(w) = e.get("downgradePrevented").and_then(|v| v.as_bool()) { assert_eq!(downgrade_prev, w, "cqb {}", id); }
        if let Some(w) = e.get("settlementVerdict").and_then(|v| v.as_str()) { assert_eq!(verdict, w, "cqb {}", id); }
        if let Some(w) = e.get("deliveryState").and_then(|v| v.as_str()) { assert_eq!(deliv_state, w, "cqb {}", id); }
        if let Some(w) = e.get("budgetAction").and_then(|v| v.as_str()) { assert_eq!(budget_action, w, "cqb {}", id); }
        if let Some(w) = e.get("budgetHeadroomReleased").and_then(|v| v.as_bool()) { assert_eq!(budget_released, w, "cqb {}", id); }
        if let Some(w) = e.get("accountedSpendCount").and_then(|v| v.as_i64()) { assert_eq!(spend_count, w, "cqb {}", id); }
        if let Some(w) = e.get("authoritativeSource").and_then(|v| v.as_str()) { assert_eq!(auth_source, w, "cqb {}", id); }
        if let Some(want_attr) = e.get("chainEvidenceAttribution") {
            if want_attr.is_null() {
                assert!(attr.is_none(), "cqb {} expected null chainEvidenceAttribution, got {:?}", id, attr);
            } else {
                assert_eq!(attr.as_ref(), Some(want_attr), "cqb {} chainEvidenceAttribution mismatch", id);
            }
        }
    }

    // 6o. Proposed duplicate_settlement / already_executed & pre-payment 413 body-limit controls + third-party reported Sui mapping (#8063467509) in Rust
    let sui_pack: Value = serde_json::from_str(&read_utf8_lf(
        &spec_dir.join("x402-delivery-recovery-4774-v6-sui-evidence-controls.json"),
    ))
    .unwrap();
    assert_eq!(sui_pack["schema"].as_str(), Some("agent-os.x402.delivery-recovery.sui-controls.v6"));
    assert_eq!(sui_pack["evidenceClassification"]["executionMode"].as_str(), Some("synthetic-model"));
    assert_eq!(sui_pack["evidenceClassification"]["thirdPartyReportedEvidence"].as_bool(), Some(true));
    assert_eq!(sui_pack["evidenceClassification"]["independentlyVerifiedOnSuiByAgentOs"].as_bool(), Some(false));
    assert_eq!(sui_pack["evidenceClassification"]["countsTowardIndependentRecoveryRuns"].as_bool(), Some(false));
    assert_eq!(sui_pack["evidenceClassification"]["additionalLiveRecoveryCases"].as_i64(), Some(0));
    assert_eq!(sui_pack["evidenceClassification"]["noNewBlockchainIntegration"].as_bool(), Some(true));
    assert_eq!(sui_pack["evidenceClassification"]["noNewLivePayments"].as_bool(), Some(true));
    assert_eq!(sui_pack["outOfScopeDeclarations"]["streamedResponseRecovery"].as_str(), Some("out_of_scope"));
    assert_eq!(
        sui_pack["thirdPartyReportedSuiTestnetMapping"]["independentlyVerifiedOnSuiByAgentOs"].as_bool(),
        Some(false)
    );
    assert_eq!(
        sui_pack["thirdPartyReportedSuiTestnetMapping"]["mappings"].as_array().unwrap().len(),
        7
    );
    let dup_controls = sui_pack["duplicateSettlementAndBodyLimitControls"].as_array().unwrap();
    assert_eq!(dup_controls.len(), 8);
    for sc in dup_controls {
        let id = sc["id"].as_str().unwrap();
        let g = &sc["given"];
        let e = &sc["expect"];
        let body_bytes = g.get("requestBodyBytes").and_then(|v| v.as_i64()).unwrap_or(0);
        let max_bytes = g
            .get("maxRequestBodyBytes")
            .and_then(|v| v.as_i64())
            .filter(|&v| v > 0)
            .unwrap_or(256 * 1024);
        let fac_err = g.get("facilitatorError").and_then(|v| v.as_str()).unwrap_or("none");
        let has_valid_id = g.get("hasValidPaymentIdentifier").and_then(|v| v.as_bool()) == Some(true);
        let caller_ent = g.get("callerEntitled").and_then(|v| v.as_bool()) == Some(true);
        let same_bind = g.get("sameRequestBinding").and_then(|v| v.as_bool()) == Some(true);
        let saved_bound = g.get("merchantSavedAnswerBound").and_then(|v| v.as_bool()) == Some(true);

        let (got_status, got_code, got_ent, got_auth, got_opaque, got_verdict) = if body_bytes > max_bytes {
            (413i64, "request_body_too_large", false, false, false, "could_not_check")
        } else if !has_valid_id || !caller_ent {
            (404i64, "recovery_not_found", false, false, true, "could_not_check")
        } else if !same_bind {
            (409i64, "request_mismatch", false, false, false, "could_not_check")
        } else if !saved_bound {
            if fac_err == "already_executed" {
                (402i64, "already_executed", false, false, false, "could_not_check")
            } else if !fac_err.is_empty() && fac_err != "none" {
                (409i64, fac_err, false, false, false, "could_not_check")
            } else {
                (409i64, "payment_unknown", false, false, false, "could_not_check")
            }
        } else {
            (200i64, "stored_answer", true, true, false, "settled")
        };

        assert_eq!(got_status, e["httpStatus"].as_i64().unwrap(), "suiCtrl {}", id);
        assert_eq!(got_code, e["code"].as_str().unwrap(), "suiCtrl {}", id);
        assert_eq!(got_ent, e["entitlementEstablished"].as_bool().unwrap(), "suiCtrl {}", id);
        assert_eq!(got_auth, e["savedAnswerAuthorized"].as_bool().unwrap(), "suiCtrl {}", id);
        assert_eq!(got_opaque, e["opaque404Preserved"].as_bool().unwrap(), "suiCtrl {}", id);
        assert_eq!(got_verdict, e["settlementVerdict"].as_str().unwrap(), "suiCtrl {}", id);
        assert_eq!(e["settlementAttemptsAllowed"].as_i64(), Some(0), "suiCtrl {}", id);
        assert_eq!(e["handlerExecutionsAllowed"].as_i64(), Some(0), "suiCtrl {}", id);
        assert_eq!(e["autoRepayAllowed"].as_bool(), Some(false), "suiCtrl {}", id);
    }
    let cl_dup_controls = sui_pack["clientLedgerDuplicateSettlementControls"].as_array().unwrap();
    assert_eq!(cl_dup_controls.len(), 2);
    for sc in cl_dup_controls {
        let id = sc["id"].as_str().unwrap();
        let rr = &sc["given"]["resolverResponse"];
        let st = rr["httpStatus"].as_i64().unwrap();
        let cd = rr["code"].as_str().unwrap_or("");
        let rsn = rr["reason"].as_str().unwrap_or("");
        let retains_unc = st == 402
            || (st == 409
                && (matches!(cd, "duplicate_settlement" | "already_executed")
                    || matches!(rsn, "duplicate_settlement" | "already_executed")));
        assert!(retains_unc, "suiClientCtrl {} must retain uncertainty", id);
        assert_eq!(sc["expect"]["settlementVerdict"].as_str(), Some("could_not_check"), "suiClientCtrl {}", id);
    }

    // 7. Separate offline FZDL v2 historical fixture structural, CBOR, Merkle leaf, continuity & commitment verification
    let fzdl_dir = spec_dir.join("evidence").join("fzdl-v2-2026-12-22");
    let manifest: Value = serde_json::from_str(&read_utf8_lf(&fzdl_dir.join("manifest.json"))).unwrap();
    assert_eq!(manifest["evidenceClassification"]["executionMode"].as_str(), Some("captured-public-evidence"));
    assert_eq!(manifest["evidenceClassification"]["countsTowardIndependentRecoveryRuns"].as_bool(), Some(false));
    for (fname, meta) in manifest["files"].as_object().unwrap() {
        let raw = read_utf8_lf(&fzdl_dir.join(fname));
        assert_eq!(raw.len() as u64, meta["bytes"].as_u64().unwrap());
        assert_eq!(sha256_hex(raw.as_bytes()), meta["sha256"].as_str().unwrap());
    }

    let proof: Value = serde_json::from_str(&read_utf8_lf(&fzdl_dir.join("record.json"))).unwrap();
    let pq_doc: Value = serde_json::from_str(&read_utf8_lf(&fzdl_dir.join("pq.json"))).unwrap();
    let chain_doc: Value = serde_json::from_str(&read_utf8_lf(&fzdl_dir.join("concordium-read.json"))).unwrap();
    let base_doc: Value = serde_json::from_str(&read_utf8_lf(&fzdl_dir.join("base-read.json"))).unwrap();
    let hist_fzti: Value = serde_json::from_str(&read_utf8_lf(
        &spec_dir.join("..").join("v1.2").join("vectors").join("fizzl-fzti-v4-2026-12-19.json"),
    ))
    .unwrap();

    // Wire-order JSON reconstruction for FZDL v2 record (preserving exact field order vs sorted BTreeMap negative control)
    let rec = &proof["record"];
    let jev = &rec["jev"];
    let wire_record_json = format!(
        "{{\"v\":{},\"day\":{},\"at\":{},\"network\":{},\"tx\":{},\"seller_tx\":{},\"fingerprint\":{},\"resource_sha256\":{},\"status\":{},\"body_sha256\":{},\"jev\":{{\"verdict\":{},\"p\":{},\"by\":{},\"q\":{}}}}}",
        rec["v"],
        serde_json::to_string(rec["day"].as_str().unwrap()).unwrap(),
        serde_json::to_string(rec["at"].as_str().unwrap()).unwrap(),
        serde_json::to_string(rec["network"].as_str().unwrap()).unwrap(),
        serde_json::to_string(&rec["tx"]).unwrap(),
        serde_json::to_string(rec["seller_tx"].as_str().unwrap()).unwrap(),
        serde_json::to_string(rec["fingerprint"].as_str().unwrap()).unwrap(),
        serde_json::to_string(rec["resource_sha256"].as_str().unwrap()).unwrap(),
        rec["status"],
        serde_json::to_string(rec["body_sha256"].as_str().unwrap()).unwrap(),
        serde_json::to_string(jev["verdict"].as_str().unwrap()).unwrap(),
        jev["p"],
        serde_json::to_string(jev["by"].as_str().unwrap()).unwrap(),
        serde_json::to_string(jev["q"].as_str().unwrap()).unwrap(),
    );
    let key_str = proof["key"].as_str().unwrap();
    let mut leaf_preimage = vec![0x00u8];
    leaf_preimage.extend_from_slice(format!("[{},{}]", serde_json::to_string(key_str).unwrap(), wire_record_json).as_bytes());
    let computed_leaf = sha256_hex(&leaf_preimage);

    let exp_anchors = &manifest["expectedAnchors"];
    assert_eq!(computed_leaf, exp_anchors["leafAndRootSha256"].as_str().unwrap());
    assert_eq!(proof["leaf"].as_str(), Some(computed_leaf.as_str()));
    assert_eq!(proof["root"].as_str(), Some(computed_leaf.as_str()));
    assert_eq!(proof["path"].as_array().unwrap().len(), 0);
    assert_eq!(proof["count"].as_u64(), Some(1));

    // Negative control: lexicographically sorted keys (serde_json default BTreeMap) MUST yield a different leaf!
    let mut sorted_preimage = vec![0x00u8];
    sorted_preimage.extend_from_slice(
        format!("[{},{}]", serde_json::to_string(key_str).unwrap(), serde_json::to_string(rec).unwrap()).as_bytes(),
    );
    assert_ne!(sha256_hex(&sorted_preimage), computed_leaf);

    // CBOR RegisterData decoding & continuity with Dec 19 FZTI v4
    let decoded_cur = decode_cbor_text_register_data(chain_doc["current"]["registeredHex"].as_str().unwrap());
    assert_eq!(decoded_cur["root"].as_str(), Some(computed_leaf.as_str()));
    assert_eq!(decoded_cur["pq"].as_str(), exp_anchors["onChainPqCommitmentSha256"].as_str());
    assert_eq!(decoded_cur["day"].as_str(), exp_anchors["day"].as_str());
    assert_eq!(chain_doc["current"]["finalized"].as_bool(), Some(true));
    assert_eq!(chain_doc["previous"]["tx"], hist_fzti["registerData"]["tx"]);
    assert_eq!(chain_doc["previous"]["registeredHex"], hist_fzti["registerData"]["dataHex"]);
    assert_eq!(chain_doc["current"]["sender"], manifest["historicalContinuityPin"]["expectedSender"]);
    assert_eq!(chain_doc["current"]["sender"], chain_doc["previous"]["sender"]);

    // Key fingerprint continuity & on-chain pq = SHA-256(root || sig) commitment
    let pk_bytes = base64url_nopad_decode(pq_doc["pq_cosignature"]["publicKeyBase64Url"].as_str().unwrap()).unwrap();
    let sig_bytes = base64url_nopad_decode(pq_doc["pq_cosignature"]["signatureBase64Url"].as_str().unwrap()).unwrap();
    assert_eq!(pk_bytes.len(), 1952);
    assert_eq!(sig_bytes.len(), 3309);
    assert_eq!(
        sha256_hex(&pk_bytes),
        manifest["historicalContinuityPin"]["expectedPublicKeySha256"].as_str().unwrap()
    );
    let mut pq_pre = hex::decode(&computed_leaf).unwrap();
    pq_pre.extend_from_slice(&sig_bytes);
    let pq_commit = sha256_hex(&pq_pre);
    assert_eq!(pq_commit, exp_anchors["onChainPqCommitmentSha256"].as_str().unwrap());
    let mut tampered = pq_pre.clone();
    tampered[32] ^= 0x01;
    assert_ne!(sha256_hex(&tampered), pq_commit);

    // Supplemental Base snapshot corroboration & strict claim separation
    assert_eq!(base_doc["transactionHash"], exp_anchors["supplementalBaseTx"]);
    assert_eq!(base_doc["chainId"], exp_anchors["supplementalBaseChainId"]);
    assert_eq!(base_doc["status"].as_str(), Some("0x1"));
    assert!(base_doc["height"].as_u64().unwrap() <= base_doc["finalizedHeightAtRead"].as_u64().unwrap());

    let cs = &manifest["claimSeparation"];
    assert_eq!(cs["deliveryRecordAndInclusionVerified"].as_bool(), Some(true));
    for false_flag in [
        "paymentSettlementEstablished",
        "buyerReceiptOrBodyFidelityEstablished",
        "buyerEntitlementGranted",
        "handlerExecutionCountEstablished",
        "recoveryOrRefundEstablished",
        "linkedToAgentOsFizzlTestnetRun",
    ] {
        assert_eq!(cs[false_flag].as_bool(), Some(false), "claimSeparation.{} must be false", false_flag);
    }

    // 8. Additive §1.3 A–D optional follow-up comparison profiles (67 cases + 6 negative controls) & Base Dec 25 round offline evidence (9 blocks, 5 receipts, 0.034 USDC, 2s->67s)
    verify_followup_profiles_v6(&spec_dir);
    verify_base_dec25_evidence_v6(&spec_dir);
}

fn is_evm_addr_followup(s: &str) -> bool {
    s.len() == 42 && s.starts_with("0x") && s[2..].bytes().all(|b| b.is_ascii_hexdigit())
}

fn trim_non_empty_v6<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key)
        .and_then(|x| x.as_str())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
}

fn eval_dual_nonce_v6(g: &Value) -> Value {
    let obs = g.get("observedHeader").unwrap_or(&Value::Null);
    let raw_sent = trim_non_empty_v6(obs, "observedNonceSent");
    let raw_read = trim_non_empty_v6(obs, "observedNonceRead");
    let sent_val = raw_sent.map(|s| Value::String(s.to_string())).unwrap_or(Value::Null);
    let read_val = raw_read.map(|s| Value::String(s.to_string())).unwrap_or(Value::Null);

    let fail_inc = |reason: &str, q_valid: bool, nonce_diff: bool| -> Value {
        serde_json::json!({
            "queryIdentityValid": q_valid,
            "observedNonceSent": &sent_val,
            "observedNonceRead": &read_val,
            "synthesizedFromExpected": false,
            "nonceDifferenceRecorded": nonce_diff,
            "freshSignatureAnsweredWithOriginalEvidence": false,
            "verdictAttributedTo": Value::Null,
            "canProveOriginalUnused": false,
            "effectiveVerdict": "could_not_check",
            "reason": reason,
            "chainEvidenceAttribution": Value::Null,
        })
    };

    let bound = match g.get("boundOriginalAuthorization").filter(|v| v.is_object()) {
        Some(b) => b,
        None => return fail_inc("intended_authorization_unidentifiable", false, false),
    };
    let (b_net, b_tok, b_auth, b_nonce, b_vb) = match (
        trim_non_empty_v6(bound, "network"),
        trim_non_empty_v6(bound, "token").filter(|s| is_evm_addr_followup(s)),
        trim_non_empty_v6(bound, "authorizer").filter(|s| is_evm_addr_followup(s)),
        trim_non_empty_v6(bound, "nonce").filter(|s| is_hex64_v6(s)),
        bound.get("validBeforeSec").and_then(|v| v.as_i64()).filter(|&n| n > 0),
    ) {
        (Some(n), Some(t), Some(a), Some(no), Some(vb)) => (n, t, a, no, vb),
        _ => return fail_inc("intended_authorization_unidentifiable", false, false),
    };

    if obs.get("ambiguousQueryIdentity").and_then(|v| v.as_bool()) == Some(true) {
        return fail_inc("ambiguous_query_identity", false, false);
    }
    let r_read = match raw_read.filter(|s| is_hex64_v6(s)) {
        Some(s) => s,
        None => return fail_inc("missing_observed_nonce_read", false, false),
    };
    let r_sent = match raw_sent.filter(|s| is_hex64_v6(s)) {
        Some(s) => s,
        None => return fail_inc("missing_observed_nonce_sent", false, false),
    };

    let nonce_diff = !r_sent.eq_ignore_ascii_case(r_read);
    let q_net = match trim_non_empty_v6(obs, "queriedNetwork").filter(|s| s.eq_ignore_ascii_case(b_net)) {
        Some(s) => s,
        None => return fail_inc("wrong_queried_network", false, nonce_diff),
    };
    let q_tok = match trim_non_empty_v6(obs, "queriedToken").filter(|s| is_evm_addr_followup(s) && s.eq_ignore_ascii_case(b_tok)) {
        Some(s) => s,
        None => return fail_inc("wrong_queried_token", false, nonce_diff),
    };
    let q_auth = match trim_non_empty_v6(obs, "queriedAuthorizer").filter(|s| is_evm_addr_followup(s) && s.eq_ignore_ascii_case(b_auth)) {
        Some(s) => s,
        None => return fail_inc("wrong_queried_authorizer", false, nonce_diff),
    };
    if !r_read.eq_ignore_ascii_case(b_nonce) {
        return fail_inc("queried_nonce_mismatch_replacement_read_cannot_prove_original_unused", false, nonce_diff);
    }
    if trim_non_empty_v6(obs, "blockTag") != Some("finalized") {
        return fail_inc("non_finalized_block_tag", false, nonce_diff);
    }
    let (b_height, b_hash, b_time) = match (
        obs.get("observedBlockHeight").and_then(|v| v.as_i64()).filter(|&n| n > 0),
        trim_non_empty_v6(obs, "blockHash").filter(|s| is_hex64_v6(s)),
        obs.get("blockTimeSec").and_then(|v| v.as_i64()).filter(|&n| n > 0),
    ) {
        (Some(h), Some(bh), Some(bt)) => (h, bh, bt),
        _ => return fail_inc("incomplete_finalized_block_attribution", false, nonce_diff),
    };

    let attr = serde_json::json!({
        "queriedNetwork": q_net,
        "queriedToken": q_tok,
        "queriedAuthorizer": q_auth,
        "queriedNonce": r_read,
        "observedNonceSent": r_sent,
        "blockTag": "finalized",
        "observedBlockHeight": b_height,
        "blockHash": b_hash,
        "blockTimeSec": b_time,
    });
    let auth_state = obs.get("authorizationState").and_then(|v| v.as_bool());
    let claimed = g.get("chainVerdictClaimed").and_then(|v| v.as_str()).unwrap_or("");

    if auth_state == Some(false) && b_time > b_vb && claimed == "proven_not_settled" {
        let reason = if nonce_diff {
            "fresh_signature_answered_with_original_unused_expired_evidence"
        } else {
            "original_unused_expired_finalized"
        };
        return serde_json::json!({
            "queryIdentityValid": true,
            "observedNonceSent": r_sent,
            "observedNonceRead": r_read,
            "synthesizedFromExpected": false,
            "nonceDifferenceRecorded": nonce_diff,
            "freshSignatureAnsweredWithOriginalEvidence": nonce_diff,
            "verdictAttributedTo": b_nonce,
            "canProveOriginalUnused": true,
            "effectiveVerdict": "proven_not_settled",
            "reason": reason,
            "chainEvidenceAttribution": attr,
        });
    }
    if auth_state == Some(true) && claimed == "settled" {
        let reason = if nonce_diff {
            "fresh_signature_answered_with_original_settled_evidence"
        } else {
            "original_settled_finalized"
        };
        return serde_json::json!({
            "queryIdentityValid": true,
            "observedNonceSent": r_sent,
            "observedNonceRead": r_read,
            "synthesizedFromExpected": false,
            "nonceDifferenceRecorded": nonce_diff,
            "freshSignatureAnsweredWithOriginalEvidence": nonce_diff,
            "verdictAttributedTo": b_nonce,
            "canProveOriginalUnused": false,
            "effectiveVerdict": "settled",
            "reason": reason,
            "chainEvidenceAttribution": attr,
        });
    }
    fail_inc("inconclusive_chain_state_distinguished_from_proof", true, nonce_diff)
}

fn eval_transfer_amount_vs_auth_v6(g: &Value) -> Value {
    let exp = &g["expectedPurchase"];
    let auth_rec = g.get("authenticatedMerchantReceiptPresent").and_then(|v| v.as_bool()) == Some(true);
    let exp_amt: i64 = exp["expectedAmountMicroUnits"].as_str().unwrap().parse().unwrap();
    let exp_net = exp["network"].as_str().unwrap().trim();
    let exp_tok = exp["token"].as_str().unwrap().trim();
    let exp_pay_to = exp["expectedPayTo"].as_str().unwrap().trim();
    let exp_payer = trim_non_empty_v6(exp, "expectedPayer");
    let exp_nonce = trim_non_empty_v6(exp, "expectedAuthorizationNonce");

    let rejected = |reason: &str| -> Value {
        serde_json::json!({
            "settlementMatchVerdict": "rejected",
            "localBindingLabel": "unbound",
            "localReasonLabel": reason,
            "labelScope": "local-comparison-label-not-mandatory-wire-field",
            "chainAmountOnlyEstablishesEntitlement": false,
            "establishesEntitlementToThisPurchase": auth_rec,
            "entitlementEstablishedViaAuthenticatedReceipt": auth_rec,
            "matchedTxHash": Value::Null,
        })
    };

    let transfers = g["observedTransfers"].as_array().unwrap();
    let to_matched: Vec<&Value> = transfers
        .iter()
        .filter(|t| {
            t.get("finalized").and_then(|v| v.as_bool()) == Some(true)
                && t["network"].as_str().unwrap().trim().eq_ignore_ascii_case(exp_net)
                && t["token"].as_str().unwrap().trim().eq_ignore_ascii_case(exp_tok)
                && t["to"].as_str().unwrap().trim().eq_ignore_ascii_case(exp_pay_to)
        })
        .collect();
    if to_matched.is_empty() {
        return rejected("no_finalized_transfer_to_recipient");
    }

    let payer_matched: Vec<&Value> = match exp_payer {
        Some(p) => to_matched
            .into_iter()
            .filter(|t| t["from"].as_str().unwrap().trim().eq_ignore_ascii_case(p))
            .collect(),
        None => to_matched,
    };
    if payer_matched.is_empty() {
        return rejected("wrong_payer");
    }

    let mut exact: Vec<&Value> = Vec::new();
    let mut has_under = false;
    let mut has_over = false;
    for t in payer_matched {
        let amt: i64 = t["amountMicroUnits"].as_str().unwrap().parse().unwrap();
        if amt == exp_amt {
            exact.push(t);
        } else if amt < exp_amt {
            has_under = true;
        } else {
            has_over = true;
        }
    }
    if exact.is_empty() {
        return rejected(if has_under {
            "underpayment_exact_amount_required"
        } else if has_over {
            "overpayment_exact_amount_required"
        } else {
            "amount_mismatch"
        });
    }

    if let Some(nonce) = exp_nonce {
        if !is_hex64_v6(nonce) {
            return rejected("invalid_expected_authorization_nonce");
        }
        let mut auth_bound: Vec<&Value> = Vec::new();
        for t in exact {
            let tx_h = t["txHash"].as_str().unwrap().trim();
            let from = t["from"].as_str().unwrap().trim();
            let cnt = t["authorizationUsedEvents"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|ev| {
                    ev["txHash"].as_str().unwrap().trim().eq_ignore_ascii_case(tx_h)
                        && ev["authorizer"].as_str().unwrap().trim().eq_ignore_ascii_case(from)
                        && ev["nonce"].as_str().unwrap().trim().eq_ignore_ascii_case(nonce)
                })
                .count();
            if cnt > 1 {
                return rejected("ambiguous_duplicate_authorization_used_event");
            }
            if cnt == 1 {
                auth_bound.push(t);
            }
        }
        if auth_bound.is_empty() {
            return rejected("missing_matching_authorization_used_event");
        }
        if auth_bound.len() > 1 {
            return rejected("ambiguous_multiple_authorization_matches");
        }
        return serde_json::json!({
            "settlementMatchVerdict": "settled",
            "localBindingLabel": "bound-by: authorization",
            "localReasonLabel": Value::Null,
            "labelScope": "local-comparison-label-not-mandatory-wire-field",
            "chainAmountOnlyEstablishesEntitlement": false,
            "establishesEntitlementToThisPurchase": true,
            "entitlementEstablishedViaAuthenticatedReceipt": auth_rec,
            "matchedTxHash": auth_bound[0]["txHash"],
        });
    }

    if exact.len() > 1 {
        return serde_json::json!({
            "settlementMatchVerdict": "ambiguous_multiple_equal_transfers",
            "localBindingLabel": "bound-by: amount-only",
            "localReasonLabel": "authorization_unattributed",
            "labelScope": "local-comparison-label-not-mandatory-wire-field",
            "chainAmountOnlyEstablishesEntitlement": false,
            "establishesEntitlementToThisPurchase": auth_rec,
            "entitlementEstablishedViaAuthenticatedReceipt": auth_rec,
            "matchedTxHash": Value::Null,
        });
    }
    serde_json::json!({
        "settlementMatchVerdict": "settled_amount_only_unattributed",
        "localBindingLabel": "bound-by: amount-only",
        "localReasonLabel": "authorization_unattributed",
        "labelScope": "local-comparison-label-not-mandatory-wire-field",
        "chainAmountOnlyEstablishesEntitlement": false,
        "establishesEntitlementToThisPurchase": auth_rec,
        "entitlementEstablishedViaAuthenticatedReceipt": auth_rec,
        "matchedTxHash": exact[0]["txHash"],
    })
}

fn is_sanitized_provider_id_v6(id: &str) -> bool {
    let t = id.trim();
    if t.is_empty() {
        return false;
    }
    let low = t.to_ascii_lowercase();
    !["://", "?", "@", "apikey", "api_key", "key=", "token="]
        .iter()
        .any(|bad| low.contains(bad))
}

fn eval_multi_provider_quorum_v6(g: &Value) -> Value {
    const REDACTED_INVALID_PROVIDER_ID: &str = "[redacted_invalid_provider_id]";
    let exp_net = g["expectedNetwork"].as_str().unwrap().trim();
    let req_quorum = g["requiredQuorum"].as_i64().unwrap() as usize;
    let prior_conf = g.get("priorConfirmedReceiptPresent").and_then(|v| v.as_bool()) == Some(true);
    let raw_obs = g["observations"].as_array().unwrap();

    let mut all_sanitized = true;
    let mut recorded: Vec<Value> = Vec::with_capacity(raw_obs.len());
    for o in raw_obs {
        let pid = o.get("providerId").and_then(|v| v.as_str()).unwrap_or("");
        let sanitized_pid = if is_sanitized_provider_id_v6(pid) {
            pid.trim()
        } else {
            all_sanitized = false;
            REDACTED_INVALID_PROVIDER_ID
        };
        recorded.push(serde_json::json!({
            "providerId": sanitized_pid,
            "status": o["status"],
            "reportedNetwork": o["reportedNetwork"],
            "blockTag": o["blockTag"],
            "blockHeight": o["blockHeight"],
            "observedVerdict": o["observedVerdict"],
        }));
    }

    let build = |verdict: &str,
                 agreed: Value,
                 reason: &str,
                 res_act: &str,
                 eff_st: &str,
                 down_prev: bool,
                 diff_prog: bool,
                 sanitized: bool,
                 usable_cnt: usize,
                 fail_cnt: usize,
                 wrong_net_cnt: usize|
     -> Value {
        serde_json::json!({
            "verdict": verdict,
            "agreedObservedVerdict": agreed,
            "reason": reason,
            "reservationAction": res_act,
            "effectiveSettlementState": eff_st,
            "downgradePrevented": down_prev,
            "differentHeightProgressDetected": diff_prog,
            "providerIdsSanitized": sanitized,
            "independenceProven": false,
            "hostnameOnlyNotProofOfIndependentBackend": true,
            "usableCompletedCount": usable_cnt as i64,
            "failureCount": fail_cnt as i64,
            "wrongNetworkCount": wrong_net_cnt as i64,
            "recordedProviders": &recorded,
        })
    };

    let hold_act = if prior_conf { "preserve_confirmed_receipt" } else { "retain" };
    let hold_st = if prior_conf { "settled" } else { "could_not_check" };
    if !all_sanitized {
        return build("unavailable", Value::Null, "unsanitized_provider_identifier_rejected", hold_act, hold_st, prior_conf, false, false, 0, raw_obs.len(), 0);
    }

    struct UsableObs<'a> {
        provider_norm: String,
        block_tag: &'a str,
        block_height: i64,
        block_hash: &'a str,
        verdict: &'a str,
        transfer_digest: &'a str,
    }
    let mut usable: Vec<UsableObs> = Vec::new();
    let mut fail_cnt = 0usize;
    let mut wrong_net_cnt = 0usize;
    for o in raw_obs {
        if o.get("status").and_then(|v| v.as_str()) != Some("completed") {
            fail_cnt += 1;
            continue;
        }
        let r_net = trim_non_empty_v6(o, "reportedNetwork");
        if r_net.map(|s| !s.eq_ignore_ascii_case(exp_net)).unwrap_or(true) {
            wrong_net_cnt += 1;
            continue;
        }
        let pid = o.get("providerId").and_then(|v| v.as_str()).unwrap_or("");
        let b_tag = trim_non_empty_v6(o, "blockTag");
        let b_h = o.get("blockHeight").and_then(|v| v.as_i64()).filter(|&n| n > 0);
        let b_hash = trim_non_empty_v6(o, "blockHash").filter(|s| is_hex64_v6(s));
        let ov = trim_non_empty_v6(o, "observedVerdict");
        let td = o.get("transferDigest").and_then(|v| v.as_str()).unwrap_or("");
        if let (Some(bt), Some(bh), Some(hash), Some(v)) = (b_tag.filter(|&t| t == "finalized" || t == "latest"), b_h, b_hash, ov) {
            usable.push(UsableObs {
                provider_norm: pid.trim().to_ascii_lowercase(),
                block_tag: bt,
                block_height: bh,
                block_hash: hash,
                verdict: v,
                transfer_digest: td,
            });
        } else {
            fail_cnt += 1;
        }
    }

    let distinct_usable_count: usize = usable
        .iter()
        .map(|u| u.provider_norm.as_str())
        .collect::<BTreeSet<_>>()
        .len();

    let mut same_position_conflict = false;
    let mut terminal_conflict = false;
    let mut diff_prog = false;
    for i in 0..usable.len() {
        for j in (i + 1)..usable.len() {
            let a = &usable[i];
            let b = &usable[j];
            if a.block_tag == b.block_tag && a.block_height == b.block_height {
                if !a.block_hash.eq_ignore_ascii_case(b.block_hash) || a.verdict != b.verdict || a.transfer_digest != b.transfer_digest {
                    same_position_conflict = true;
                }
            } else if a.block_tag == b.block_tag && a.block_height != b.block_height {
                let (low, high) = if a.block_height < b.block_height { (a, b) } else { (b, a) };
                if low.verdict == "pending" && high.verdict != "pending" {
                    diff_prog = true;
                } else if low.verdict != high.verdict {
                    terminal_conflict = true;
                }
            } else if a.verdict != "pending" && b.verdict != "pending" && a.verdict != b.verdict {
                terminal_conflict = true;
            } else if a.verdict == "pending" || b.verdict == "pending" {
                diff_prog = true;
            }
        }
    }

    if same_position_conflict || terminal_conflict {
        let contradiction_reason = if same_position_conflict {
            "same_position_provider_disagreement"
        } else {
            "conflicting_terminal_observations"
        };
        return build("contradictory", Value::Null, contradiction_reason, hold_act, hold_st, prior_conf, diff_prog, true, distinct_usable_count, fail_cnt, wrong_net_cnt);
    }
    if distinct_usable_count < req_quorum {
        let reason = if usable.len() >= req_quorum {
            "insufficient_distinct_providers_for_quorum"
        } else if wrong_net_cnt > 0 && fail_cnt == 0 {
            "wrong_network_insufficient_quorum"
        } else if fail_cnt > 0 {
            "provider_timeout_or_rate_limited"
        } else {
            "insufficient_usable_observations"
        };
        return build("unavailable", Value::Null, reason, hold_act, hold_st, prior_conf, diff_prog, true, distinct_usable_count, fail_cnt, wrong_net_cnt);
    }

    let mut groups: std::collections::BTreeMap<String, (&UsableObs, BTreeSet<&str>)> = std::collections::BTreeMap::new();
    for u in &usable {
        let key = format!("{}|{}|{}|{}|{}", u.block_tag, u.block_height, u.block_hash.to_ascii_lowercase(), u.verdict, u.transfer_digest);
        let entry = groups.entry(key).or_insert_with(|| (u, BTreeSet::new()));
        entry.1.insert(u.provider_norm.as_str());
    }
    let quorum_group_authority_rank = |s: &UsableObs| -> u8 {
        let has_transfer_digest = !s.transfer_digest.trim().is_empty();
        if s.block_tag == "finalized" && s.verdict == "settled" && has_transfer_digest {
            4
        } else if s.block_tag == "finalized" && s.verdict != "pending" {
            3
        } else if s.block_tag == "latest" && s.verdict != "pending" {
            2
        } else if s.block_tag == "finalized" {
            1
        } else {
            0
        }
    };
    let mut best: Option<(&str, &UsableObs, usize)> = None;
    for (key, (sample, distinct_set)) in &groups {
        let cnt = distinct_set.len();
        if cnt < req_quorum {
            continue;
        }
        let better = match best {
            None => true,
            Some((best_key, best_sample, best_cnt)) => {
                let cand_rank = quorum_group_authority_rank(*sample);
                let best_rank = quorum_group_authority_rank(best_sample);
                if cand_rank != best_rank {
                    cand_rank > best_rank
                } else if sample.block_height != best_sample.block_height {
                    sample.block_height > best_sample.block_height
                } else if cnt != best_cnt {
                    cnt > best_cnt
                } else {
                    key.as_str() < best_key
                }
            }
        };
        if better {
            best = Some((key.as_str(), *sample, cnt));
        }
    }
    if let Some((_, sample, _)) = best {
        let agreed = sample.verdict;
        let agreed_block_tag = sample.block_tag;
        let has_transfer_digest = !sample.transfer_digest.trim().is_empty();
        if agreed == "pending" {
            return build("pending", Value::String("pending".to_string()), "finality_pending_at_quorum", hold_act, hold_st, prior_conf, diff_prog, true, distinct_usable_count, fail_cnt, wrong_net_cnt);
        }
        let can_apply_finalized_settlement = agreed_block_tag == "finalized" && agreed == "settled" && has_transfer_digest;
        let eff_st = if prior_conf || can_apply_finalized_settlement {
            "settled"
        } else {
            "could_not_check"
        };
        let res_act = if prior_conf {
            "preserve_confirmed_receipt"
        } else if can_apply_finalized_settlement {
            "release_or_apply_agreed"
        } else {
            "retain"
        };
        let reason = if can_apply_finalized_settlement {
            "quorum_agreed_like_for_like"
        } else if agreed_block_tag != "finalized" {
            "quorum_agreed_non_finalized_retains_reservation"
        } else if agreed == "rejected" {
            "quorum_agreed_rejected_retains_reservation"
        } else {
            "quorum_agreed_requires_bound_finalized_proof_to_release"
        };
        return build("agreed", Value::String(agreed.to_string()), reason, res_act, eff_st, prior_conf && !can_apply_finalized_settlement, diff_prog, true, distinct_usable_count, fail_cnt, wrong_net_cnt);
    }

    let reason = if diff_prog {
        "different_block_heights_progress_awaiting_quorum"
    } else {
        "insufficient_like_for_like_quorum"
    };
    build("pending", Value::Null, reason, hold_act, hold_st, prior_conf, diff_prog, true, distinct_usable_count, fail_cnt, wrong_net_cnt)
}

fn eval_release_policy_comparison_v6(g: &Value) -> Value {
    let pol_id = g["policyId"].as_str().unwrap();
    let ev_kind = g["evidenceKind"].as_str().unwrap();
    let b_tag = trim_non_empty_v6(g, "blockTag");
    let same_blk = g.get("sameBlockTimestampBound").and_then(|v| v.as_bool()) == Some(true);
    let auth_st = g.get("authorizationState").and_then(|v| v.as_bool());
    let vb = g.get("validBeforeSec").and_then(|v| v.as_i64()).filter(|&n| n > 0);
    let obs_t = g.get("observedBlockTimeSec").and_then(|v| v.as_i64()).filter(|&n| n > 0);
    let cov_comp = g.get("coverageComplete").and_then(|v| v.as_bool()) == Some(true);
    let contra = g.get("contradictoryEvidencePresent").and_then(|v| v.as_bool()) == Some(true);
    let prior_settle = g.get("priorProvenSettlement").and_then(|v| v.as_bool()) == Some(true);

    let mk = |branch: &str, bucket: &str, id_av: bool, svc_rel: bool, aos_rel: bool, st: &str, deliv: bool, perm: &str, fin: bool, non_set: bool, bud: &str| {
        serde_json::json!({
            "releaseBranch": branch,
            "denominatorBucket": bucket,
            "identifierAvailable": id_av,
            "serviceIdentifierReleased": svc_rel,
            "agentOsFinalizedBudgetReleaseAllowed": aos_rel,
            "paymentSettlementState": st,
            "deliveryAvailable": deliv,
            "permissionForNewPurchase": perm,
            "provesChainFinality": fin,
            "provesNonSettlement": non_set,
            "budgetAction": bud,
        })
    };

    if ev_kind == "provisional_confirm_with_recheck" {
        return if prior_settle {
            mk("provisional_confirm_not_release_evidence", "provisional_confirm", false, false, false, "settled", false, "not_needed_already_settled", false, false, "convert_to_spend_once")
        } else {
            mk("provisional_confirm_not_release_evidence", "provisional_confirm", false, false, false, "could_not_check", false, "blocked_uncertainty", false, false, "keep_locked")
        };
    }
    if ev_kind == "identifier_forgotten_7d_expired_unknown" {
        return if prior_settle {
            mk("expired_unknown_forgotten", "expired_unknown", true, true, false, "settled", false, "not_needed_already_settled", false, false, "convert_to_spend_once")
        } else {
            mk("expired_unknown_forgotten", "expired_unknown", true, true, false, "could_not_check", false, "blocked_unknown_after_forgetting", false, false, "keep_locked")
        };
    }
    if ev_kind == "known_paid_answer_expired" {
        return mk("known_paid_answer_expired", "known_paid_answer_expired", false, false, false, "settled", false, "not_needed_already_settled", false, false, "convert_to_spend_once");
    }

    let (vb_sec, obs_sec) = match (vb, obs_t) {
        (Some(v), Some(o)) if !contra && cov_comp && same_blk && auth_st == Some(false) && !prior_settle => (v, o),
        _ => {
            return if prior_settle {
                mk("held_inside_window", "held", false, false, false, "settled", false, "not_needed_already_settled", false, false, "convert_to_spend_once")
            } else {
                mk("held_inside_window", "held", false, false, false, "could_not_check", false, "blocked_uncertainty", false, false, "keep_locked")
            };
        }
    };

    let elapsed = obs_sec - vb_sec;
    if pol_id == "agent-os-finalized-v6" {
        if b_tag != Some("finalized") {
            return mk("held_not_finalized", "held", false, false, false, "could_not_check", false, "blocked_uncertainty", false, false, "keep_locked");
        }
        if elapsed <= 0 {
            return mk("held_inside_window", "held", false, false, false, "could_not_check", false, "blocked_uncertainty", false, false, "keep_locked");
        }
        return mk("released_finalized_past_expiry", "expired", true, true, true, "proven_not_settled", false, "requires_explicit_informed_consent", true, true, "release_reservation");
    }

    if b_tag != Some("latest") || elapsed <= 0 {
        return mk("held_inside_window", "held", false, false, false, "could_not_check", false, "blocked_uncertainty", false, false, "keep_locked");
    }
    if elapsed <= 60 {
        return mk("held_margin_not_met", "held", false, false, false, "could_not_check", false, "blocked_uncertainty", false, false, "keep_locked");
    }
    mk("released_latest_margin_60s", "expired", true, true, false, "could_not_check", false, "requires_explicit_informed_consent", false, false, "keep_locked")
}

fn contains_exact_alnum_token_v6(haystack_lower: &str, token_lower: &str) -> bool {
    let h = haystack_lower.as_bytes();
    let t = token_lower.as_bytes();
    if t.is_empty() || t.len() > h.len() {
        return false;
    }
    for i in 0..=(h.len() - t.len()) {
        if &h[i..i + t.len()] == t {
            let left_ok = i == 0 || !h[i - 1].is_ascii_alphanumeric();
            let end = i + t.len();
            let right_ok = end == h.len() || !h[end].is_ascii_alphanumeric();
            if left_ok && right_ok {
                return true;
            }
        }
    }
    false
}

fn eval_buyer_consent_v6(g: &Value) -> Value {
    let kind = g["recoveryOutcomeKind"].as_str().unwrap();
    let new_op = g["newOperationIdentifierUsed"].as_bool().unwrap();
    let auto_repay = g["autoSignOrAutoRepayAttempted"].as_bool().unwrap();
    let consent = g["buyerConsentState"].as_str().unwrap();
    let proof_st = g["firstAuthorizationProofState"].as_str().unwrap();
    let nonce_trim = g.get("checkedNonce").and_then(|v| v.as_str()).unwrap_or("").trim();
    let vb_opt = g.get("checkedValidBeforeSec").and_then(|v| v.as_i64()).filter(|&n| n > 0);
    let raw_note = trim_non_empty_v6(g, "buyerFacingNote");
    let note_low = raw_note.map(|s| s.to_ascii_lowercase()).unwrap_or_default();

    let forbidden = [
        "signing again is safe",
        "safe to sign again",
        "safe to pay again",
        "not a second one",
        "guaranteed no double charge",
    ];
    let blanket = raw_note.is_some() && forbidden.iter().any(|p| note_low.contains(p));
    let mut violations: Vec<&str> = Vec::new();
    if blanket {
        violations.push("blanket_signing_again_is_safe_statement_forbidden");
    }

    let mut note_valid = true;
    if kind == "repurchase_attempt" {
        if raw_note.is_none() {
            note_valid = false;
            violations.push("missing_buyer_facing_explanation_note");
        } else if blanket {
            note_valid = false;
        } else if matches!(proof_st, "proven_not_settled" | "service_margin_released_unfinalized") {
            let nonce_low = nonce_trim.to_ascii_lowercase();
            if !is_hex64_v6(nonce_trim) || !contains_exact_alnum_token_v6(&note_low, &nonce_low) {
                violations.push("note_missing_checked_nonce");
            }
            let vb_ok = vb_opt
                .map(|n| contains_exact_alnum_token_v6(&note_low, &n.to_string()))
                .unwrap_or(false);
            if !vb_ok {
                violations.push("note_missing_checked_valid_before");
            }
            if !(note_low.contains("ran out unused")
                || note_low.contains("cannot settle")
                || note_low.contains("can't go through")
                || note_low.contains("cancelled")
                || note_low.contains("canceled"))
            {
                violations.push("note_missing_non_settlement_statement");
            }
            if !(note_low.contains("says nothing about any other payment")
                || note_low.contains("does not speak to any other payment"))
            {
                violations.push("note_missing_other_payment_scope_disclaimer");
            }
            note_valid = violations.is_empty();
        } else if proof_st == "expired_unknown" {
            if note_low.contains("cannot settle")
                || note_low.contains("can't go through")
                || note_low.contains("ran out unused")
            {
                violations.push("expired_unknown_note_must_not_claim_non_settlement");
            }
            if !(note_low.contains("look it up") || note_low.contains("check") || note_low.contains("verify")) {
                violations.push("expired_unknown_note_must_instruct_lookup_before_resigning");
            }
            if !(note_low.contains("unknown") || note_low.contains("never found out")) {
                violations.push("expired_unknown_note_must_state_outcome_unknown");
            }
            note_valid = violations.is_empty();
        } else {
            note_valid = false;
            violations.push("note_cannot_license_repurchase_in_current_proof_state");
        }
    } else if blanket {
        note_valid = false;
    }

    let mk = |cls: &str, allowed: bool, new_pay: bool, nv: bool| {
        serde_json::json!({
            "classification": cls,
            "allowed": allowed,
            "newPaymentPermitted": new_pay,
            "noteValid": nv,
            "blanketSafetyClaimDetected": blanket,
            "noteViolations": &violations,
        })
    };

    if auto_repay {
        return mk("silent_second_charge_blocked", false, false, note_valid);
    }
    if kind == "recovered_original_answer" {
        return mk("recovered_original_answer", true, false, note_valid);
    }
    if proof_st == "settled" {
        return mk("already_settled_repurchase_blocked", false, false, note_valid);
    }
    if consent == "refused" {
        return mk("refused_consent_holds", false, false, note_valid);
    }
    if consent != "granted" {
        return mk("missing_consent_holds", false, false, note_valid);
    }
    if !new_op {
        return mk("reused_identifier_for_repurchase_blocked", false, false, note_valid);
    }
    if !note_valid {
        return mk("invalid_or_unscoped_buyer_note_blocked", false, false, false);
    }
    mk("informed_repurchase_new_operation", true, true, true)
}

fn eval_retrieval_poll_v6(g: &Value) -> Value {
    let req_kind = g["requestKind"].as_str().unwrap();
    let poll_decl = g["pollEndpointExplicitlyDeclared"].as_bool().unwrap();
    let caller = &g["callerAuth"];
    let stored = &g["storedOrder"];
    let inc = &g["incomingRequest"];
    let fresh_branch = g["freshSignatureBranch"].as_str().unwrap();
    let retry_dig_ignored = !inc["retrySuppliedDigest"].is_null();
    let stored_ans_avail = stored["storedAnswerAvailable"].as_bool().unwrap();

    let mk = |status: i64,
              code: &str,
              poll_bypass: bool,
              mismatch_cat: &str,
              anchor: &str,
              bf_poss: bool,
              bf_code: Value,
              bf_dig: Value,
              perm_undec: bool,
              undec_reason: Value| {
        serde_json::json!({
            "httpStatus": status,
            "code": code,
            "canonicalizationAlgorithm": "agent-os-x402-request-binding-v6",
            "metadataSerialization": "sorted-keys-compact-json-utf8",
            "rawBodyEncoding": "utf-8-exact-octet-sha256",
            "digestCheckBypassedForExplicitPoll": poll_bypass,
            "retrySuppliedDigestIgnored": retry_dig_ignored,
            "mismatchCategory": mismatch_cat,
            "judgmentAnchor": anchor,
            "backfillPossible": bf_poss,
            "backfillCode": bf_code,
            "backfilledDigest": bf_dig,
            "permanentlyUndecidable": perm_undec,
            "undecidableReason": undec_reason,
            "termsChanged": false,
            "settlementAttempts": 0,
            "handlerExecutions": 0,
        })
    };

    let auth_match = trim_non_empty_v6(caller, "buyerId")
        .zip(stored.get("buyerId").and_then(|v| v.as_str()))
        .map(|(a, b)| a == b)
        .unwrap_or(false)
        && trim_non_empty_v6(caller, "tenantScope")
            .zip(stored.get("tenantScope").and_then(|v| v.as_str()))
            .map(|(a, b)| a == b)
            .unwrap_or(false)
        && trim_non_empty_v6(caller, "merchantScope")
            .zip(stored.get("merchantScope").and_then(|v| v.as_str()))
            .map(|(a, b)| a == b)
            .unwrap_or(false)
        && trim_non_empty_v6(caller, "orderId")
            .zip(stored.get("orderId").and_then(|v| v.as_str()))
            .map(|(a, b)| a == b)
            .unwrap_or(false);
    if !auth_match {
        return mk(404, "recovery_not_found", false, "not_applicable", "authorization_entitlement", false, Value::Null, Value::Null, false, Value::Null);
    }

    let inc_body = inc["rawBodyUtf8"].as_str().unwrap();
    if req_kind == "explicit_status_poll_empty_object" && poll_decl && inc_body.trim() == "{}" {
        return if stored_ans_avail {
            mk(200, "stored_answer", true, "not_applicable", "explicit_poll_bypass", false, Value::Null, Value::Null, false, Value::Null)
        } else {
            mk(202, "reconciliationRequired", true, "not_applicable", "explicit_poll_bypass", false, Value::Null, Value::Null, false, Value::Null)
        };
    }

    let mut eff_dig = trim_non_empty_v6(stored, "storedRequestDigest").map(|s| s.to_string());
    let mut bf_poss = false;
    let mut bf_code = Value::Null;
    let mut bf_dig = Value::Null;
    let orig_meta = stored.get("storedOriginalMetadata").filter(|v| v.is_object());

    if eff_dig.is_none() {
        let orig_bytes = stored.get("storedOriginalRequestBytesUtf8").and_then(|v| v.as_str());
        if orig_bytes.is_none() || orig_meta.is_none() {
            return mk(409, "request_not_stored", false, "undecidable_legacy", "legacy_evidence_missing", false, Value::String("request_not_stored".to_string()), Value::Null, true, Value::String("original_request_bytes_never_stored".to_string()));
        }
        if stored.get("storedDigestAlgorithm").and_then(|v| v.as_str()) != Some("agent-os-x402-request-binding-v6") {
            return mk(409, "request_not_stored", false, "undecidable_legacy", "legacy_evidence_missing", false, Value::String("request_not_stored".to_string()), Value::Null, true, Value::String("digest_algorithm_unknown".to_string()));
        }
        let mut cloned = orig_meta.unwrap().clone();
        cloned["rawBodyUtf8"] = Value::String(orig_bytes.unwrap().to_string());
        let (_, dig) = compute_request_binding_v6(&cloned);
        bf_poss = true;
        bf_code = Value::String("request_digest_backfillable".to_string());
        bf_dig = Value::String(dig.clone());
        eff_dig = Some(dig);
    }

    let inc_meta = match inc.get("metadata").filter(|v| v.is_object()) {
        Some(m) => m,
        None => return mk(409, "request_terms_mismatch", false, "changed_body_or_terms", "canonical_request_digest", bf_poss, bf_code, bf_dig, false, Value::Null),
    };
    let mut inc_cloned = inc_meta.clone();
    inc_cloned["rawBodyUtf8"] = Value::String(inc_body.to_string());
    let (_, inc_dig) = compute_request_binding_v6(&inc_cloned);
    if Some(inc_dig.as_str()) != eff_dig.as_deref() {
        let price_changed = orig_meta.map(|om| inc_meta["amount"] != om["amount"]).unwrap_or(false);
        let cat = if price_changed { "changed_price_or_stale_quote" } else { "changed_body_or_terms" };
        return mk(409, "request_terms_mismatch", false, cat, "canonical_request_digest", bf_poss, bf_code, bf_dig, false, Value::Null);
    }

    let inc_auth = trim_non_empty_v6(inc, "incomingAuthorizationDigest");
    let orig_auth = stored["originalAuthorizationDigest"].as_str().unwrap();
    if let Some(ia) = inc_auth {
        if ia != orig_auth {
            return if fresh_branch == "strict-conflict" {
                mk(409, "payment_identifier_conflict", false, "none_terms_identical", "rail_authorization_state_and_profile_branch", bf_poss, bf_code, bf_dig, false, Value::Null)
            } else if stored_ans_avail {
                mk(200, "stored_answer", false, "none_terms_identical", "rail_authorization_state_and_profile_branch", bf_poss, bf_code, bf_dig, false, Value::Null)
            } else {
                mk(202, "reconciliationRequired", false, "none_terms_identical", "rail_authorization_state_and_profile_branch", bf_poss, bf_code, bf_dig, false, Value::Null)
            };
        }
    }

    if stored_ans_avail {
        mk(200, "stored_answer", false, "none_terms_identical", "canonical_request_digest", bf_poss, bf_code, bf_dig, false, Value::Null)
    } else {
        mk(202, "reconciliationRequired", false, "none_terms_identical", "canonical_request_digest", bf_poss, bf_code, bf_dig, false, Value::Null)
    }
}

fn verify_followup_profiles_v6(spec_dir: &PathBuf) {
    let fp: Value = serde_json::from_str(&read_utf8_lf(
        &spec_dir.join("x402-delivery-recovery-4774-v6-followup-profiles.json"),
    ))
    .unwrap();
    assert_eq!(fp["schema"].as_str(), Some("agent-os.x402.delivery-recovery.followup-profiles.v6"));
    assert_eq!(fp["evidenceClassification"]["executionMode"].as_str(), Some("synthetic-model"));
    assert_eq!(fp["evidenceClassification"]["countsTowardIndependentRecoveryRuns"].as_bool(), Some(false));
    assert_eq!(fp["evidenceClassification"]["additionalLiveRecoveryCases"].as_i64(), Some(0));
    assert_eq!(fp["evidenceClassification"]["optionalProposalPendingFoundationAgreement"].as_bool(), Some(true));
    assert_eq!(fp["evidenceClassification"]["introducesMandatoryWireFieldsOrStatusCodes"].as_bool(), Some(false));
    assert_eq!(fp["evidenceClassification"]["migratesRealOrders"].as_bool(), Some(false));
    assert_eq!(fp["canonicalizationDeclaration"]["algorithmId"].as_str(), Some("agent-os-x402-request-binding-v6"));
    assert_eq!(fp["canonicalizationDeclaration"]["retrySuppliedDigestAuthoritative"].as_bool(), Some(false));

    let a1 = fp["dualNonceAttributionCases"].as_array().unwrap();
    let a2 = fp["transferAmountVsAuthCases"].as_array().unwrap();
    let b = fp["multiProviderQuorumCases"].as_array().unwrap();
    let c1 = fp["releasePolicyComparisonCases"].as_array().unwrap();
    let c2 = fp["buyerConsentAndNoteCases"].as_array().unwrap();
    let d = fp["retrievalPollAndLegacyDigestCases"].as_array().unwrap();
    assert_eq!((a1.len(), a2.len(), b.len(), c1.len(), c2.len(), d.len()), (13, 10, 19, 10, 11, 16));

    for sc in a1 {
        assert_eq!(eval_dual_nonce_v6(&sc["given"]), sc["expect"], "followup-A1 {}", sc["id"]);
    }
    for sc in a2 {
        assert_eq!(eval_transfer_amount_vs_auth_v6(&sc["given"]), sc["expect"], "followup-A2 {}", sc["id"]);
    }
    for sc in b {
        assert_eq!(eval_multi_provider_quorum_v6(&sc["given"]), sc["expect"], "followup-B {}", sc["id"]);
    }
    for sc in c1 {
        assert_eq!(eval_release_policy_comparison_v6(&sc["given"]), sc["expect"], "followup-C1 {}", sc["id"]);
    }
    for sc in c2 {
        assert_eq!(eval_buyer_consent_v6(&sc["given"]), sc["expect"], "followup-C2 {}", sc["id"]);
    }
    for sc in d {
        assert_eq!(eval_retrieval_poll_v6(&sc["given"]), sc["expect"], "followup-D {}", sc["id"]);
    }

    fn find_case<'a>(arr: &'a [Value], id: &str) -> &'a Value {
        arr.iter()
            .find(|c| c["id"].as_str() == Some(id))
            .unwrap_or_else(|| panic!("missing followup case {}", id))
    }

    // Targeted negative controls proving wrong decisions are rejected (including Step 2 Findings A-E)
    assert_ne!(eval_dual_nonce_v6(&find_case(a1, "dual-nonce-replacement-b-read-cannot-prove-a-unused")["given"])["effectiveVerdict"].as_str(), Some("proven_not_settled"));
    assert_ne!(eval_transfer_amount_vs_auth_v6(&find_case(a2, "amount-match-single-exact-transfer-without-nonce-never-establishes-entitlement")["given"])["establishesEntitlementToThisPurchase"].as_bool(), Some(true));
    assert_ne!(eval_multi_provider_quorum_v6(&find_case(b, "quorum-three-providers-two-agree-one-conflicts-holds")["given"])["verdict"].as_str(), Some("agreed"));

    let rep = eval_multi_provider_quorum_v6(&find_case(b, "quorum-repeated-same-provider-cannot-satisfy-quorum-two")["given"]);
    assert_eq!(rep["verdict"].as_str(), Some("unavailable"));
    assert_eq!(rep["usableCompletedCount"].as_i64(), Some(1));
    assert_eq!(rep["reservationAction"].as_str(), Some("retain"));

    let rep_conf = eval_multi_provider_quorum_v6(&find_case(b, "quorum-repeated-same-provider-conflict-still-contradictory")["given"]);
    assert_eq!(rep_conf["verdict"].as_str(), Some("contradictory"));
    assert_eq!(rep_conf["usableCompletedCount"].as_i64(), Some(1));

    let lat_exp = eval_multi_provider_quorum_v6(&find_case(b, "quorum-two-providers-agree-latest-not-used-expired-retains")["given"]);
    assert_eq!(lat_exp["reservationAction"].as_str(), Some("retain"));
    assert_eq!(lat_exp["effectiveSettlementState"].as_str(), Some("could_not_check"));

    let fin_rej = eval_multi_provider_quorum_v6(&find_case(b, "quorum-two-providers-agree-finalized-rejected-retains")["given"]);
    assert_eq!(fin_rej["reservationAction"].as_str(), Some("retain"));
    assert_eq!(fin_rej["effectiveSettlementState"].as_str(), Some("could_not_check"));

    let fin_exp = eval_multi_provider_quorum_v6(&find_case(b, "quorum-two-providers-agree-finalized-not-used-expired-without-bound-proof-retains")["given"]);
    assert_eq!(fin_exp["reservationAction"].as_str(), Some("retain"));
    assert_eq!(fin_exp["effectiveSettlementState"].as_str(), Some("could_not_check"));

    let unsan_str = eval_multi_provider_quorum_v6(&find_case(b, "quorum-unsanitized-provider-url-with-apikey-rejected")["given"]).to_string();
    assert!(!unsan_str.contains("secret"), "unsanitized provider URL leaked into Rust output");
    assert!(!unsan_str.contains("://"), "unsanitized provider scheme leaked into Rust output");

    // Step 2 Follow-up permanent permutation tests in Rust (all 7 review groups + dual-conflict order invariance)
    {
        fn permute_values_v6(rows: &[Value]) -> Vec<Vec<Value>> {
            if rows.is_empty() {
                return vec![Vec::new()];
            }
            let mut out = Vec::new();
            for i in 0..rows.len() {
                let mut rest = Vec::with_capacity(rows.len() - 1);
                rest.extend_from_slice(&rows[..i]);
                rest.extend_from_slice(&rows[i + 1..]);
                for mut p in permute_values_v6(&rest) {
                    let mut row = Vec::with_capacity(rows.len());
                    row.push(rows[i].clone());
                    row.append(&mut p);
                    out.push(row);
                }
            }
            out
        }
        let base_q = &find_case(b, "quorum-two-providers-agree-settled-finalized")["given"];
        let final_obs = base_q["observations"].as_array().unwrap().clone();
        let latest_obs: Vec<Value> = final_obs
            .iter()
            .enumerate()
            .map(|(i, o)| {
                let mut m = o.clone();
                m["providerId"] = Value::String(format!("rpc-other-{}", i));
                m["blockTag"] = Value::String("latest".to_string());
                m
            })
            .collect();
        let older_obs: Vec<Value> = latest_obs
            .iter()
            .map(|o| {
                let mut m = o.clone();
                let bh = m["blockHeight"].as_i64().unwrap();
                m["blockTag"] = Value::String("finalized".to_string());
                m["blockHeight"] = serde_json::json!(bh - 1);
                m["blockHash"] = Value::String(format!("0x{}", "1".repeat(64)));
                m["observedVerdict"] = Value::String("pending".to_string());
                m["transferDigest"] = Value::Null;
                m
            })
            .collect();
        let mut conflict_obs = final_obs[1].clone();
        conflict_obs["providerId"] = Value::String("rpc-conflict".to_string());
        conflict_obs["transferDigest"] = Value::String("sha256:other-transfer".to_string());

        let mut term_conflict_obs = latest_obs[0].clone();
        term_conflict_obs["providerId"] = Value::String("rpc-term-conflict".to_string());
        term_conflict_obs["observedVerdict"] = Value::String("rejected".to_string());
        term_conflict_obs["transferDigest"] = Value::Null;

        let decision_fields = |res: &Value| -> Value {
            serde_json::json!({
                "verdict": res["verdict"],
                "agreedObservedVerdict": res["agreedObservedVerdict"],
                "reason": res["reason"],
                "reservationAction": res["reservationAction"],
                "effectiveSettlementState": res["effectiveSettlementState"],
                "downgradePrevented": res["downgradePrevented"],
                "differentHeightProgressDetected": res["differentHeightProgressDetected"],
                "providerIdsSanitized": res["providerIdsSanitized"],
                "usableCompletedCount": res["usableCompletedCount"],
                "failureCount": res["failureCount"],
                "wrongNetworkCount": res["wrongNetworkCount"],
            })
        };
        let assert_perms = |label: &str, rows: &[Value], prior: bool, exp_count: usize, want: Value| {
            let perms = permute_values_v6(rows);
            assert_eq!(perms.len(), exp_count, "{} permutation count", label);
            for obs in perms {
                let mut g = base_q.clone();
                g["priorConfirmedReceiptPresent"] = Value::Bool(prior);
                g["observations"] = Value::Array(obs);
                let got = decision_fields(&eval_multi_provider_quorum_v6(&g));
                assert_eq!(got, want, "quorum-perm {}", label);
            }
        };

        let mut both_final_latest = final_obs.clone();
        both_final_latest.extend(latest_obs.iter().cloned());
        let mut both_final_older = final_obs.clone();
        both_final_older.extend(older_obs.iter().cloned());
        let mut with_conflict = final_obs.clone();
        with_conflict.push(conflict_obs.clone());
        let mut with_dual_conflict = with_conflict.clone();
        with_dual_conflict.push(term_conflict_obs);

        assert_perms("finalized-alone", &final_obs, false, 2, serde_json::json!({
            "verdict": "agreed", "agreedObservedVerdict": "settled", "reason": "quorum_agreed_like_for_like",
            "reservationAction": "release_or_apply_agreed", "effectiveSettlementState": "settled",
            "downgradePrevented": false, "differentHeightProgressDetected": false, "providerIdsSanitized": true,
            "usableCompletedCount": 2, "failureCount": 0, "wrongNetworkCount": 0,
        }));
        assert_perms("latest-alone", &latest_obs, false, 2, serde_json::json!({
            "verdict": "agreed", "agreedObservedVerdict": "settled", "reason": "quorum_agreed_non_finalized_retains_reservation",
            "reservationAction": "retain", "effectiveSettlementState": "could_not_check",
            "downgradePrevented": false, "differentHeightProgressDetected": false, "providerIdsSanitized": true,
            "usableCompletedCount": 2, "failureCount": 0, "wrongNetworkCount": 0,
        }));
        assert_perms("compatible-finalized-and-latest", &both_final_latest, false, 24, serde_json::json!({
            "verdict": "agreed", "agreedObservedVerdict": "settled", "reason": "quorum_agreed_like_for_like",
            "reservationAction": "release_or_apply_agreed", "effectiveSettlementState": "settled",
            "downgradePrevented": false, "differentHeightProgressDetected": false, "providerIdsSanitized": true,
            "usableCompletedCount": 4, "failureCount": 0, "wrongNetworkCount": 0,
        }));
        assert_perms("earlier-pending-and-later-finalized", &both_final_older, false, 24, serde_json::json!({
            "verdict": "agreed", "agreedObservedVerdict": "settled", "reason": "quorum_agreed_like_for_like",
            "reservationAction": "release_or_apply_agreed", "effectiveSettlementState": "settled",
            "downgradePrevented": false, "differentHeightProgressDetected": true, "providerIdsSanitized": true,
            "usableCompletedCount": 4, "failureCount": 0, "wrongNetworkCount": 0,
        }));
        assert_perms("prior-confirmed-with-both-groups", &both_final_latest, true, 24, serde_json::json!({
            "verdict": "agreed", "agreedObservedVerdict": "settled", "reason": "quorum_agreed_like_for_like",
            "reservationAction": "preserve_confirmed_receipt", "effectiveSettlementState": "settled",
            "downgradePrevented": false, "differentHeightProgressDetected": false, "providerIdsSanitized": true,
            "usableCompletedCount": 4, "failureCount": 0, "wrongNetworkCount": 0,
        }));
        assert_perms("one-per-group-cannot-pool", &[final_obs[0].clone(), latest_obs[1].clone()], false, 2, serde_json::json!({
            "verdict": "pending", "agreedObservedVerdict": Value::Null, "reason": "insufficient_like_for_like_quorum",
            "reservationAction": "retain", "effectiveSettlementState": "could_not_check",
            "downgradePrevented": false, "differentHeightProgressDetected": false, "providerIdsSanitized": true,
            "usableCompletedCount": 2, "failureCount": 0, "wrongNetworkCount": 0,
        }));
        assert_perms("same-position-conflict-precedence", &with_conflict, false, 6, serde_json::json!({
            "verdict": "contradictory", "agreedObservedVerdict": Value::Null, "reason": "same_position_provider_disagreement",
            "reservationAction": "retain", "effectiveSettlementState": "could_not_check",
            "downgradePrevented": false, "differentHeightProgressDetected": false, "providerIdsSanitized": true,
            "usableCompletedCount": 3, "failureCount": 0, "wrongNetworkCount": 0,
        }));
        assert_perms("dual-conflict-reason-order-independent", &with_dual_conflict, false, 24, serde_json::json!({
            "verdict": "contradictory", "agreedObservedVerdict": Value::Null, "reason": "same_position_provider_disagreement",
            "reservationAction": "retain", "effectiveSettlementState": "could_not_check",
            "downgradePrevented": false, "differentHeightProgressDetected": false, "providerIdsSanitized": true,
            "usableCompletedCount": 4, "failureCount": 0, "wrongNetworkCount": 0,
        }));
    }

    assert_ne!(eval_release_policy_comparison_v6(&find_case(c1, "release-fizzl-latest-at-plus-61s-margin-met-not-finality")["given"])["provesChainFinality"].as_bool(), Some(true));
    assert_ne!(eval_release_policy_comparison_v6(&find_case(c1, "release-expired-unknown-after-7d-never-proves-non-settlement")["given"])["denominatorBucket"].as_str(), Some("expired"));
    let exp_prior = eval_release_policy_comparison_v6(&find_case(c1, "release-expired-unknown-preserves-prior-proven-settlement")["given"]);
    assert_eq!(exp_prior["paymentSettlementState"].as_str(), Some("settled"));
    assert_eq!(exp_prior["budgetAction"].as_str(), Some("convert_to_spend_once"));
    assert_eq!(exp_prior["agentOsFinalizedBudgetReleaseAllowed"].as_bool(), Some(false));

    assert_ne!(eval_buyer_consent_v6(&find_case(c2, "consent-blanket-signing-again-is-safe-rejected")["given"])["allowed"].as_bool(), Some(true));
    assert_ne!(eval_buyer_consent_v6(&find_case(c2, "consent-silent-second-charge-auto-repay-blocked")["given"])["allowed"].as_bool(), Some(true));
    let long_exp = eval_buyer_consent_v6(&find_case(c2, "consent-altered-longer-expiry-timestamp-rejected")["given"]);
    assert_eq!(long_exp["noteValid"].as_bool(), Some(false));
    assert_eq!(long_exp["newPaymentPermitted"].as_bool(), Some(false));
    let long_nonce = eval_buyer_consent_v6(&find_case(c2, "consent-altered-longer-nonce-rejected")["given"]);
    assert_eq!(long_nonce["noteValid"].as_bool(), Some(false));
    assert_eq!(long_nonce["newPaymentPermitted"].as_bool(), Some(false));

    assert_ne!(eval_retrieval_poll_v6(&find_case(d, "non-poll-empty-purchase-body-never-treated-as-recovery")["given"])["httpStatus"].as_i64(), Some(200));
    assert_ne!(eval_retrieval_poll_v6(&find_case(d, "terms-fresh-signature-identical-terms-strict-conflict-not-terms-mismatch")["given"])["code"].as_str(), Some("request_terms_mismatch"));
    assert_ne!(eval_retrieval_poll_v6(&find_case(d, "legacy-digest-request-not-stored-permanently-undecidable")["given"])["backfillPossible"].as_bool(), Some(true));
    let blank_scope = eval_retrieval_poll_v6(&find_case(d, "poll-explicit-empty-object-blank-scope-opaque-404")["given"]);
    assert_eq!(blank_scope["httpStatus"].as_i64(), Some(404));
    assert_eq!(blank_scope["code"].as_str(), Some("recovery_not_found"));
    let unavail = eval_retrieval_poll_v6(&find_case(d, "terms-fresh-signature-identical-terms-stored-answer-unavailable-202")["given"]);
    assert_eq!(unavail["httpStatus"].as_i64(), Some(202));
    assert_eq!(unavail["code"].as_str(), Some("reconciliationRequired"));
    assert_eq!(unavail["settlementAttempts"].as_i64(), Some(0));
    assert_eq!(unavail["handlerExecutions"].as_i64(), Some(0));
}

fn verify_base_dec25_evidence_v6(spec_dir: &PathBuf) {
    let dec25_dir = spec_dir.join("evidence").join("base-dec25-round-2026-12-25");
    let manifest: Value = serde_json::from_str(&read_utf8_lf(&dec25_dir.join("manifest.json"))).unwrap();
    assert_eq!(manifest["schema"].as_str(), Some("agent-os-x402-base-dec25-round-observations/v1"));
    assert_eq!(manifest["evidenceClassification"]["executionMode"].as_str(), Some("captured-public-evidence"));
    assert_eq!(manifest["evidenceClassification"]["countsTowardIndependentRecoveryRuns"].as_bool(), Some(false));
    assert_eq!(manifest["evidenceClassification"]["countedAsAgentOsResult"].as_bool(), Some(false));
    assert_eq!(manifest["evidenceClassification"]["additionalLiveRecoveryCases"].as_i64(), Some(0));

    for (fname, meta) in manifest["files"].as_object().unwrap() {
        let raw = read_utf8_lf(&dec25_dir.join(fname));
        assert_eq!(raw.len() as u64, meta["bytes"].as_u64().unwrap());
        assert_eq!(sha256_hex(raw.as_bytes()), meta["sha256"].as_str().unwrap());
    }

    let obs_raw = read_utf8_lf(&dec25_dir.join("observations.json"));
    let obs: Value = serde_json::from_str(&obs_raw).unwrap();
    let exp = &manifest["expectedValues"];
    assert_eq!(obs["network"], exp["network"]);
    assert_eq!(obs["chainId"], exp["chainId"]);
    assert_eq!(obs["contract"], exp["contract"]);
    assert_eq!(obs["rpcConsensus"].as_bool(), Some(true));
    assert_eq!(obs["rpcLimitations"]["hostnameDifferenceProvesBackendIndependence"].as_bool(), Some(false));
    assert_eq!(obs["redactionPolicy"]["rawPayerAddressPublished"].as_bool(), Some(false));
    assert_eq!(obs["redactionPolicy"]["rawPayeeAddressesPublished"].as_bool(), Some(false));
    assert_eq!(obs["redactionPolicy"]["rawAuthorizationNoncesPublished"].as_bool(), Some(false));

    // Strict redaction scan: only official USDC 20-byte address and allowlisted public 32-byte tx/block hashes
    let mut allowed32: BTreeSet<String> = BTreeSet::new();
    for v in [
        &obs["finalizedHeightCorroboration"]["mainnetBaseOrgFinalizedHash"],
        &obs["finalizedHeightCorroboration"]["publicNodeFinalizedHash"],
        &obs["windowVerification"]["preRunBlock"]["blockHash"],
        &obs["windowVerification"]["scanFromBlock"]["blockHash"],
        &obs["windowVerification"]["scanToBlock"]["blockHash"],
        &obs["provisionalRecheckPair"]["eventBlock"]["blockHash"],
        &obs["provisionalRecheckPair"]["initialObservation"]["blockHash"],
        &obs["provisionalRecheckPair"]["linkedRecheck"]["blockHash"],
        &obs["provisionalRecheckPair"]["transactionHash"],
    ] {
        allowed32.insert(v.as_str().unwrap().to_ascii_lowercase());
    }
    let purchases = obs["verifiedPurchases"].as_array().unwrap();
    for p in purchases {
        allowed32.insert(p["transactionHash"].as_str().unwrap().to_ascii_lowercase());
        allowed32.insert(p["blockHash"].as_str().unwrap().to_ascii_lowercase());
    }
    let bytes = obs_raw.as_bytes();
    let usdc_lower = exp["contract"].as_str().unwrap().to_ascii_lowercase();
    let mut i = 0usize;
    while i + 2 < bytes.len() {
        if bytes[i] == b'0' && bytes[i + 1] == b'x' {
            let mut j = i + 2;
            while j < bytes.len() && bytes[j].is_ascii_hexdigit() {
                j += 1;
            }
            let hex_len = j - (i + 2);
            let token = &obs_raw[i..j];
            if hex_len == 40 {
                assert_eq!(token.to_ascii_lowercase(), usdc_lower, "Unredacted 20-byte address leak: {}", token);
            } else if hex_len == 64 {
                assert!(allowed32.contains(&token.to_ascii_lowercase()), "Unexpected 32-byte hex (potential raw nonce leak): {}", token);
            }
            i = j;
        } else {
            i += 1;
        }
    }

    let pre_bal: i64 = obs["windowVerification"]["balancePreBlockMicroUsdc"].as_str().unwrap().parse().unwrap();
    let end_bal: i64 = obs["windowVerification"]["balanceEndBlockMicroUsdc"].as_str().unwrap().parse().unwrap();
    let delta_bal: i64 = exp["balanceDeltaMicroUsdc"].as_str().unwrap().parse().unwrap();
    assert_eq!(pre_bal - end_bal, delta_bal);
    let ls = &obs["windowVerification"]["logScanScope"];
    assert_eq!(ls["blocksCovered"].as_i64(), Some(exp["scanToBlock"].as_i64().unwrap() - exp["scanFromBlock"].as_i64().unwrap() + 1));
    assert_eq!(ls["outgoingUsdcTransferCount"], exp["outgoingUsdcTransferCount"]);
    assert_eq!(ls["outgoingUsdcAuthUsedCount"], exp["outgoingUsdcAuthUsedCount"]);
    assert_eq!(ls["outgoingUsdcAuthCanceledCount"].as_i64(), Some(0));
    assert_eq!(ls["additionalOutgoingTransfers"].as_i64(), Some(0));

    let mut blocks_seen: BTreeSet<i64> = BTreeSet::new();
    for h in [
        obs["windowVerification"]["preRunBlock"]["height"].as_i64().unwrap(),
        obs["windowVerification"]["scanFromBlock"]["height"].as_i64().unwrap(),
        obs["windowVerification"]["scanToBlock"]["height"].as_i64().unwrap(),
        obs["provisionalRecheckPair"]["eventBlock"]["height"].as_i64().unwrap(),
        obs["provisionalRecheckPair"]["initialObservation"]["blockHeight"].as_i64().unwrap(),
        obs["provisionalRecheckPair"]["linkedRecheck"]["blockHeight"].as_i64().unwrap(),
    ] {
        blocks_seen.insert(h);
    }
    let mut sum_micro = 0i64;
    let mut unused_rep = 0i64;
    for p in purchases {
        blocks_seen.insert(p["blockNumber"].as_i64().unwrap());
        assert_eq!(p["status"].as_str(), Some("0x1"));
        assert_eq!(p["calldataSelector"].as_str(), Some("0xe3ee160e"));
        assert_eq!(p["originalValidBeforeSource"].as_str(), Some("on-chain-calldata-verified"));
        assert_eq!(p["authorizationStateAtPriorBlock"].as_bool(), Some(false));
        assert_eq!(p["authorizationStateAtTxBlock"].as_bool(), Some(true));
        assert_eq!(p["authorizationStateAtEndBlock"].as_bool(), Some(true));
        sum_micro += p["transferValueMicroUsdc"].as_str().unwrap().parse::<i64>().unwrap();
        if let Some(rep) = p["replacementAuthorization"].as_object() {
            assert_eq!(rep["authorizationStateAtEndBlock"].as_bool(), Some(false));
            assert!(rep["signedValidBeforeSec"].is_null());
            assert_eq!(rep["replacementValidBeforeVerification"].as_str(), Some("publisher-reported"));
            assert_eq!(rep["sameIdentifierAssociationVerification"].as_str(), Some("publisher-reported"));
            unused_rep += 1;
        }
    }
    assert_eq!(blocks_seen.len() as i64, exp["blocksVerified"].as_i64().unwrap());
    assert_eq!(purchases.len() as i64, exp["purchaseCount"].as_i64().unwrap());
    assert_eq!(sum_micro, exp["totalMicroUsdc"].as_str().unwrap().parse::<i64>().unwrap());
    assert_eq!(unused_rep, exp["unusedReplacementAuthorizationsAtEndBlock"].as_i64().unwrap());

    let pair = &obs["provisionalRecheckPair"];
    let ev_ts = pair["eventBlock"]["timestamp"].as_i64().unwrap();
    let i_ts = pair["initialObservation"]["blockTimestamp"].as_i64().unwrap();
    let r_ts = pair["linkedRecheck"]["blockTimestamp"].as_i64().unwrap();
    assert_eq!(i_ts - ev_ts, exp["provisionalInitialOffsetSec"].as_i64().unwrap());
    assert_eq!(pair["initialObservation"]["recomputedOffsetSeconds"].as_i64(), Some(2));
    assert_eq!(pair["initialObservation"]["strictMargin60Satisfied"].as_bool(), Some(false));
    assert_eq!(pair["initialObservation"]["provesChainFinality"].as_bool(), Some(false));
    assert_eq!(r_ts - ev_ts, exp["provisionalRecheckOffsetSec"].as_i64().unwrap());
    assert_eq!(pair["linkedRecheck"]["recomputedOffsetSeconds"].as_i64(), Some(67));
    assert_eq!(pair["linkedRecheck"]["strictMargin60Satisfied"].as_bool(), Some(true));
    assert_eq!(pair["linkedRecheck"]["provesChainFinality"].as_bool(), Some(false));

    let denom = &obs["distinctDenominators"];
    assert_eq!(denom["publisherReportedTotalChecks"], exp["publisherReportedTotalChecks"]);
    assert_eq!(denom["independentlyVerifiedPurchases"], exp["purchaseCount"]);
    assert_eq!(denom["publisherReportedSecondSignatureReplayedAnswers"], exp["publisherReportedSecondSignatureReplayedAnswers"]);
    assert_eq!(denom["independentlyVerifiedUnusedReplacementAuthReads"], exp["unusedReplacementAuthorizationsAtEndBlock"]);
    assert_eq!(denom["provisionalRecheckObservationPairs"], exp["provisionalRecheckObservationPairs"]);
    assert_eq!(denom["publisherReportedWrongNonceRefusedLive"].as_i64(), Some(0));
    assert_eq!(denom["agentOsIndependentLiveRecoveryRunsAdded"].as_i64(), Some(0));
    assert_eq!(obs["qualifications"].as_array().unwrap().len() as i64, exp["qualificationsCount"].as_i64().unwrap());

    for false_flag in [
        "rpcBackendIndependenceProvenByHostnames",
        "replacementSignedValidBeforeIndependentlyVerifiedOnChain",
        "replacementSameIdentifierAssociationIndependentlyVerifiedOnChain",
        "publisherReportedWireHeadersAndApplicationBehaviorsObservedByAgentOs",
        "protocolFinalityEstablishedBy67sMargin",
        "agentOsLiveRecoveryRunsAdded",
    ] {
        assert_eq!(manifest["claimSeparation"][false_flag].as_bool(), Some(false), "dec25 claimSeparation.{}", false_flag);
    }
}
