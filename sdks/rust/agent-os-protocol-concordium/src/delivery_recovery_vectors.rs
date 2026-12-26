// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;

#[derive(Debug, Clone)]
enum JcsVal {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<JcsVal>),
    Obj(Vec<(String, JcsVal)>),
}

fn is_ijson_noncharacter(ch: char) -> bool {
    let cp = ch as u32;
    (0xFDD0..=0xFDEF).contains(&cp) || (cp & 0xFFFE) == 0xFFFE
}

/// Pure-Rust RFC 4648 standard Base64 encoder for RFC 9530 Content-Digest (`sha-256=:<base64>:`).
fn base64_std_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(((input.len() + 2) / 3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

struct StrictIJson<'a> {
    src: &'a [u8],
    pos: usize,
}

impl<'a> StrictIJson<'a> {
    fn skip_ws(&mut self) {
        while self.pos < self.src.len() {
            match self.src[self.pos] {
                b' ' | b'\t' | b'\n' | b'\r' => self.pos += 1,
                _ => break,
            }
        }
    }

    fn parse_hex4(&mut self) -> Result<u16, String> {
        if self.pos + 4 > self.src.len() {
            return Err("INVALID_JSON_SYNTAX: truncated \\uXXXX".to_string());
        }
        let slice = &self.src[self.pos..self.pos + 4];
        if !slice.iter().all(|b| b.is_ascii_hexdigit()) {
            return Err("INVALID_JSON_SYNTAX: \\uXXXX requires four ASCII hex digits".to_string());
        }
        let s = std::str::from_utf8(slice)
            .map_err(|_| "INVALID_JSON_SYNTAX: non-utf8 hex".to_string())?;
        let v = u16::from_str_radix(s, 16)
            .map_err(|_| "INVALID_JSON_SYNTAX: invalid \\uXXXX".to_string())?;
        self.pos += 4;
        Ok(v)
    }

    fn parse_string(&mut self) -> Result<String, String> {
        if self.pos >= self.src.len() || self.src[self.pos] != b'"' {
            return Err("INVALID_JSON_SYNTAX: expected '\"'".to_string());
        }
        self.pos += 1;
        let mut out = String::new();
        while self.pos < self.src.len() {
            let b = self.src[self.pos];
            if b == b'"' {
                self.pos += 1;
                return Ok(out);
            }
            if b < 0x20 {
                return Err("INVALID_JSON_SYNTAX: unescaped control character".to_string());
            }
            if b == b'\\' {
                self.pos += 1;
                if self.pos >= self.src.len() {
                    return Err("INVALID_JSON_SYNTAX: truncated escape".to_string());
                }
                let esc = self.src[self.pos];
                self.pos += 1;
                match esc {
                    b'"' => out.push('"'),
                    b'\\' => out.push('\\'),
                    b'/' => out.push('/'),
                    b'b' => out.push('\u{0008}'),
                    b'f' => out.push('\u{000C}'),
                    b'n' => out.push('\n'),
                    b'r' => out.push('\r'),
                    b't' => out.push('\t'),
                    b'u' => {
                        let u1 = self.parse_hex4()?;
                        let ch = if (0xD800..=0xDBFF).contains(&u1) {
                            if self.pos + 2 > self.src.len()
                                || self.src[self.pos] != b'\\'
                                || self.src[self.pos + 1] != b'u'
                            {
                                return Err(
                                    "INVALID_IJSON_SURROGATE: unpaired high surrogate".to_string()
                                );
                            }
                            self.pos += 2;
                            let u2 = self.parse_hex4()?;
                            if !(0xDC00..=0xDFFF).contains(&u2) {
                                return Err(
                                    "INVALID_IJSON_SURROGATE: invalid low surrogate".to_string()
                                );
                            }
                            let cp = 0x10000
                                + (((u1 as u32 - 0xD800) << 10) | (u2 as u32 - 0xDC00));
                            char::from_u32(cp)
                                .ok_or_else(|| "INVALID_IJSON_SURROGATE".to_string())?
                        } else if (0xDC00..=0xDFFF).contains(&u1) {
                            return Err(
                                "INVALID_IJSON_SURROGATE: unpaired low surrogate".to_string()
                            );
                        } else {
                            char::from_u32(u1 as u32)
                                .ok_or_else(|| "INVALID_IJSON_SURROGATE".to_string())?
                        };
                        if is_ijson_noncharacter(ch) {
                            return Err(format!(
                                "INVALID_IJSON_NONCHARACTER: U+{:X} forbidden by RFC 7493",
                                ch as u32
                            ));
                        }
                        out.push(ch);
                    }
                    _ => return Err("INVALID_JSON_SYNTAX: invalid escape".to_string()),
                }
                continue;
            }
            let rest = std::str::from_utf8(&self.src[self.pos..])
                .map_err(|_| "INVALID_JSON_SYNTAX: invalid UTF-8".to_string())?;
            let ch = rest.chars().next().unwrap();
            if is_ijson_noncharacter(ch) {
                return Err(format!(
                    "INVALID_IJSON_NONCHARACTER: U+{:X} forbidden by RFC 7493",
                    ch as u32
                ));
            }
            out.push(ch);
            self.pos += ch.len_utf8();
        }
        Err("INVALID_JSON_SYNTAX: unterminated string".to_string())
    }

    fn parse_number(&mut self) -> Result<f64, String> {
        let start = self.pos;
        if self.src[self.pos] == b'-' {
            self.pos += 1;
        }
        if self.pos >= self.src.len() {
            return Err("INVALID_JSON_SYNTAX: incomplete number".to_string());
        }
        if self.src[self.pos] == b'0' {
            self.pos += 1;
        } else if (b'1'..=b'9').contains(&self.src[self.pos]) {
            self.pos += 1;
            while self.pos < self.src.len() && self.src[self.pos].is_ascii_digit() {
                self.pos += 1;
            }
        } else {
            return Err("INVALID_JSON_SYNTAX: invalid number".to_string());
        }
        if self.pos < self.src.len() && self.src[self.pos] == b'.' {
            self.pos += 1;
            if self.pos >= self.src.len() || !self.src[self.pos].is_ascii_digit() {
                return Err("INVALID_JSON_SYNTAX: missing fraction".to_string());
            }
            while self.pos < self.src.len() && self.src[self.pos].is_ascii_digit() {
                self.pos += 1;
            }
        }
        if self.pos < self.src.len() && matches!(self.src[self.pos], b'e' | b'E') {
            self.pos += 1;
            if self.pos < self.src.len() && matches!(self.src[self.pos], b'+' | b'-') {
                self.pos += 1;
            }
            if self.pos >= self.src.len() || !self.src[self.pos].is_ascii_digit() {
                return Err("INVALID_JSON_SYNTAX: missing exponent".to_string());
            }
            while self.pos < self.src.len() && self.src[self.pos].is_ascii_digit() {
                self.pos += 1;
            }
        }
        let s = std::str::from_utf8(&self.src[start..self.pos])
            .map_err(|_| "INVALID_JSON_SYNTAX".to_string())?;
        let n: f64 = s
            .parse()
            .map_err(|_| "INVALID_IJSON_NUMBER: parse failure".to_string())?;
        if !n.is_finite() {
            return Err("INVALID_IJSON_NUMBER: non-finite number".to_string());
        }
        Ok(if n == 0.0 { 0.0 } else { n })
    }

    fn parse_value(&mut self, depth: usize) -> Result<JcsVal, String> {
        if depth > 64 {
            return Err("INVALID_IJSON_DEPTH".to_string());
        }
        self.skip_ws();
        if self.pos >= self.src.len() {
            return Err("INVALID_JSON_SYNTAX: unexpected EOF".to_string());
        }
        match self.src[self.pos] {
            b'{' => {
                self.pos += 1;
                self.skip_ws();
                let mut entries = Vec::new();
                let mut seen = BTreeSet::new();
                if self.pos < self.src.len() && self.src[self.pos] == b'}' {
                    self.pos += 1;
                    return Ok(JcsVal::Obj(entries));
                }
                loop {
                    self.skip_ws();
                    let k = self.parse_string()?;
                    if !seen.insert(k.clone()) {
                        return Err(format!("DUPLICATE_JSON_KEY: {}", k));
                    }
                    self.skip_ws();
                    if self.pos >= self.src.len() || self.src[self.pos] != b':' {
                        return Err("INVALID_JSON_SYNTAX: expected ':'".to_string());
                    }
                    self.pos += 1;
                    let v = self.parse_value(depth + 1)?;
                    entries.push((k, v));
                    self.skip_ws();
                    if self.pos >= self.src.len() {
                        return Err("INVALID_JSON_SYNTAX: unterminated object".to_string());
                    }
                    if self.src[self.pos] == b'}' {
                        self.pos += 1;
                        return Ok(JcsVal::Obj(entries));
                    }
                    if self.src[self.pos] != b',' {
                        return Err("INVALID_JSON_SYNTAX: expected ',' or '}'".to_string());
                    }
                    self.pos += 1;
                }
            }
            b'[' => {
                self.pos += 1;
                self.skip_ws();
                let mut items = Vec::new();
                if self.pos < self.src.len() && self.src[self.pos] == b']' {
                    self.pos += 1;
                    return Ok(JcsVal::Arr(items));
                }
                loop {
                    items.push(self.parse_value(depth + 1)?);
                    self.skip_ws();
                    if self.pos >= self.src.len() {
                        return Err("INVALID_JSON_SYNTAX: unterminated array".to_string());
                    }
                    if self.src[self.pos] == b']' {
                        self.pos += 1;
                        return Ok(JcsVal::Arr(items));
                    }
                    if self.src[self.pos] != b',' {
                        return Err("INVALID_JSON_SYNTAX: expected ',' or ']'".to_string());
                    }
                    self.pos += 1;
                }
            }
            b'"' => Ok(JcsVal::Str(self.parse_string()?)),
            b't' if self.src[self.pos..].starts_with(b"true") => {
                self.pos += 4;
                Ok(JcsVal::Bool(true))
            }
            b'f' if self.src[self.pos..].starts_with(b"false") => {
                self.pos += 5;
                Ok(JcsVal::Bool(false))
            }
            b'n' if self.src[self.pos..].starts_with(b"null") => {
                self.pos += 4;
                Ok(JcsVal::Null)
            }
            b'-' | b'0'..=b'9' => Ok(JcsVal::Num(self.parse_number()?)),
            _ => Err("INVALID_JSON_SYNTAX: unexpected token".to_string()),
        }
    }
}

/// Exact RFC 8785 §3.2.2.3 (ECMAScript Number::toString) formatter for finite f64.
fn format_ecma_number(f: f64) -> String {
    if f == 0.0 {
        return "0".to_string();
    }
    let neg = f < 0.0;
    let abs = f.abs();
    // Rust `{:e}` uses Dragonbox/Ryu shortest round-trip decimal scientific representation.
    let sci = format!("{:e}", abs);
    let (mant, exp_str) = sci.split_once('e').unwrap();
    let exp: i32 = exp_str.parse().unwrap();
    let digits_owned = mant.replace('.', "");
    let digits = digits_owned.trim_end_matches('0');
    if digits.is_empty() {
        return "0".to_string();
    }
    let k = digits.len() as i32;
    let n = exp + 1;

    let out = if k <= n && n <= 21 {
        format!("{}{}", digits, "0".repeat((n - k) as usize))
    } else if n > 0 && n <= 21 {
        let split = n as usize;
        format!("{}.{}", &digits[..split], &digits[split..])
    } else if n > -6 && n <= 0 {
        format!("0.{}{}", "0".repeat((-n) as usize), digits)
    } else {
        let e = n - 1;
        let sign = if e >= 0 { "+" } else { "-" };
        let abs_e = e.abs();
        if k == 1 {
            format!("{}e{}{}", digits, sign, abs_e)
        } else {
            format!("{}.{}e{}{}", &digits[..1], &digits[1..], sign, abs_e)
        }
    };
    if neg {
        format!("-{}", out)
    } else {
        out
    }
}

fn canonicalize_jcs(val: &JcsVal) -> String {
    match val {
        JcsVal::Null => "null".to_string(),
        JcsVal::Bool(true) => "true".to_string(),
        JcsVal::Bool(false) => "false".to_string(),
        JcsVal::Num(n) => format_ecma_number(*n),
        JcsVal::Str(s) => serde_json::to_string(s).unwrap(),
        JcsVal::Arr(items) => {
            let inner: Vec<String> = items.iter().map(canonicalize_jcs).collect();
            format!("[{}]", inner.join(","))
        }
        JcsVal::Obj(entries) => {
            let mut sorted = entries.clone();
            sorted.sort_by(|(a, _), (b, _)| {
                let ua: Vec<u16> = a.encode_utf16().collect();
                let ub: Vec<u16> = b.encode_utf16().collect();
                ua.cmp(&ub)
            });
            let inner: Vec<String> = sorted
                .iter()
                .map(|(k, v)| {
                    format!(
                        "{}:{}",
                        serde_json::to_string(k).unwrap(),
                        canonicalize_jcs(v)
                    )
                })
                .collect();
            format!("{{{}}}", inner.join(","))
        }
    }
}

fn compute_jcs_digest(raw: &str) -> Result<(String, String, bool), String> {
    if raw.trim().is_empty() {
        let mut h = Sha256::new();
        h.update(b"{}");
        return Ok((
            "{}".to_string(),
            format!("sha256:{}", hex::encode(h.finalize())),
            true,
        ));
    }
    let mut p = StrictIJson {
        src: raw.as_bytes(),
        pos: 0,
    };
    let root = p.parse_value(0)?;
    p.skip_ws();
    if p.pos != p.src.len() {
        return Err("INVALID_JSON_SYNTAX: trailing content".to_string());
    }
    let is_empty = match &root {
        JcsVal::Obj(entries) => entries.is_empty(),
        _ => return Err("INVALID_JSON_SYNTAX: root must be object".to_string()),
    };
    let canon = canonicalize_jcs(&root);
    let mut h = Sha256::new();
    h.update(canon.as_bytes());
    Ok((
        canon,
        format!("sha256:{}", hex::encode(h.finalize())),
        is_empty,
    ))
}

fn partition_error(paid: &[String], outcomes: &BTreeMap<String, Vec<String>>) -> &'static str {
    const BUCKETS: [&str; 4] = ["delivered", "refunded", "pending", "unknown"];
    if outcomes.len() != BUCKETS.len() {
        return "invalid-buckets";
    }
    let mut payments = BTreeSet::new();
    for id in paid {
        if id.trim().is_empty() {
            return "invalid-paid-id";
        }
        if !payments.insert(id.clone()) {
            return "duplicate-paid";
        }
    }
    for id in paid {
        if let Some((prefix, suffix)) = id.rsplit_once('#') {
            if !suffix.is_empty()
                && suffix.bytes().all(|b| b.is_ascii_digit())
                && payments.contains(&format!("{}#tx", prefix))
            {
                return "mixed-evidence";
            }
        }
    }
    let mut seen: BTreeMap<String, &str> = BTreeMap::new();
    for bucket in BUCKETS {
        let ids = match outcomes.get(bucket) {
            Some(v) => v,
            None => return "invalid-buckets",
        };
        for id in ids {
            if !payments.contains(id) {
                return "unpaid";
            }
            if let Some(prev) = seen.get(id) {
                return if *prev == bucket {
                    "duplicate-row"
                } else {
                    "overlap"
                };
            }
            seen.insert(id.clone(), bucket);
        }
    }
    if seen.len() == payments.len() {
        "ok"
    } else {
        "missing"
    }
}

// Verify only the pinned synthetic ledger's signed order, never an evaluator's flag.
const ORDER_WITNESS_KEY: &str = "3a36465d300663f6dfe0445f59edc0fb7d40e06abe2ed25bac9b0e797f0255c4";

fn witness_timing(w: &Value, order: &str, criteria: &str, digest: &str) -> &'static str {
    if w.is_null() {
        return "criteria_timing_unproven";
    }
    let raw_key: [u8; 32] = hex::decode(ORDER_WITNESS_KEY).unwrap().try_into().unwrap();
    let key = VerifyingKey::from_bytes(&raw_key).unwrap();
    let message = w["message"].as_str().unwrap();
    let sig: [u8; 64] = hex::decode(w["signatureHex"].as_str().unwrap())
        .unwrap()
        .try_into()
        .unwrap();
    key.verify(message.as_bytes(), &Signature::from_bytes(&sig))
        .unwrap();
    let (domain, purchase, hash, artifact, first, paid, delivered): (
        String,
        String,
        String,
        String,
        u64,
        u64,
        u64,
    ) = serde_json::from_str(message).unwrap();
    assert_eq!(domain, "x402-4774-offline-order/v1");
    assert_eq!(purchase, order);
    assert_eq!(artifact, digest);
    assert!(first > 0 && paid > 0 && paid < delivered);
    if hash != criteria {
        "criteria_hash_mismatch"
    } else if first >= paid {
        "criteria_timing_unproven"
    } else {
        "verified_pre_payment"
    }
}

fn verify_agentkoin_evidence(pack: &Value, seen: &mut BTreeSet<String>) -> usize {
    let b = &pack["bundle"];
    let p = &b["payment"];
    let c = &b["commitment"];
    let d = &b["delivery"];
    let order = ["network", "escrow", "jobId", "asset", "amountAtomic"]
        .map(|field| p[field].as_str().unwrap())
        .join("/");
    for (text, hash, header) in [
        (
            &c["criteriaUtf8"],
            &c["criteriaHash"],
            &c["criteriaContentDigest"],
        ),
        (&d["bytesUtf8"], &d["sha256Hex"], &d["contentDigest"]),
    ] {
        let digest = Sha256::digest(text.as_str().unwrap().as_bytes());
        assert_eq!(
            format!("0x{}", hex::encode(&digest)),
            hash.as_str().unwrap()
        );
        assert_eq!(
            format!("sha-256=:{}:", base64_std_encode(&digest)),
            header.as_str().unwrap()
        );
    }
    assert_eq!(p["status"], "confirmed_settled");
    assert_eq!(b["evaluation"]["verdict"], "REJECT");
    let rows = pack["vectors"].as_array().unwrap();
    assert_eq!(rows.len(), 4);
    for row in rows {
        let id = row["id"].as_str().unwrap();
        assert!(seen.insert(id.to_string()));
        assert_eq!(row["executionStatus"], "proposed-adapter");
        let expected = match id {
            "agentkoin-offline-unwitnessed" | "agentkoin-offline-first-seen-after-delivery" => {
                "criteria_timing_unproven"
            }
            "agentkoin-offline-pre-payment" => "verified_pre_payment",
            "agentkoin-offline-modified-criteria" => "criteria_hash_mismatch",
            _ => panic!("unexpected AgentKoin case {id}"),
        };
        assert_eq!(
            row["orderWitness"].is_null(),
            id == "agentkoin-offline-unwitnessed"
        );
        let hash = match row["criteriaOverride"].as_str() {
            Some(text) => format!("0x{}", hex::encode(Sha256::digest(text.as_bytes()))),
            None => c["criteriaHash"].as_str().unwrap().to_owned(),
        };
        let timing = witness_timing(
            &row["orderWitness"],
            &order,
            &hash,
            d["sha256Hex"].as_str().unwrap(),
        );
        assert_eq!(timing, expected);
        assert_eq!(row["expected"]["timing"], timing);
    }
    rows.len()
}

#[test]
fn verifies_shared_x402_pr4774_delivery_recovery_vectors() {
    let fixture_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("..")
        .join("spec")
        .join("conformance")
        .join("x402-delivery-recovery-4774-vectors.json");
    let raw = std::fs::read_to_string(&fixture_path)
        .unwrap_or_else(|e| panic!("failed to read {:?}: {}", fixture_path, e));
    let pack: Value = serde_json::from_str(&raw).expect("valid fixture JSON");
    assert_eq!(
        pack["schema"].as_str(),
        Some("agent-os-x402-delivery-recovery-4774-vectors/v4")
    );
    assert!(
        pack["protocolSpecification"]["evaluationOrder"]
            .as_array()
            .unwrap()
            .len()
            >= 5
    );
    let error_table = pack["protocolSpecification"]["errorCodeTable"]
        .as_array()
        .unwrap();
    assert!(error_table.len() >= 8);
    assert!(
        error_table.iter().any(|row| {
            row["canonicalError"].as_str() == Some("legacy_recovery_reference_mismatch")
                && row["compatibilityOnly"].as_bool() == Some(true)
                && row["legacyRuntimeCode"].as_str() == Some("RECOVERY_REFERENCE_MISMATCH")
                && row["legacyRuntimeHttpStatus"].as_u64() == Some(403)
                && row["proposedHttpStatus"].as_u64() == Some(409)
                && row["proposedBindingField"].as_str() == Some("settlementReference")
        }),
        "missing dedicated legacy_recovery_reference_mismatch compatibility entry in errorCodeTable"
    );
    let in_flight = error_table.iter()
        .find(|r| r["canonicalError"].as_str() == Some("operation_in_flight"))
        .expect("missing operation_in_flight rule");
    assert_eq!(in_flight["proposedHttpStatus"].as_u64(), Some(409));
    assert_eq!(in_flight["retryAfterPolicy"].as_str(), Some("must-include"));
    assert!(
        error_table.iter().any(|row| {
            row["canonicalError"].as_str() == Some("payment_unresolved")
                && row["proposedHttpStatus"].as_u64() == Some(503)
                && row["retryAfterPolicy"].as_str() == Some("must-omit")
        }),
        "missing payment_unresolved must-omit Retry-After policy"
    );
    assert!(
        error_table.iter().any(|row| {
            row["canonicalError"].as_str() == Some("artifact_recovery_required")
                && row["proposedHttpStatus"].as_u64() == Some(202)
                && row["retryAfterPolicy"].as_str() == Some("must-omit")
        }),
        "missing artifact_recovery_required must-omit Retry-After policy"
    );
    let lb = &pack["protocolSpecification"]["layerBoundary"];
    assert_eq!(
        lb["settlementRecovery3848"]["transitionToDeliveryRecoveryRequiresConfirmedSettlement"].as_bool(),
        Some(true)
    );
    assert_eq!(
        lb["deliveryRecovery4774"]["requiresIndependentlyEstablishedPayment"].as_bool(),
        Some(true)
    );
    assert_eq!(
        lb["escrowAndIndependentEvaluation"]["criteriaHashMustBeCommittedBeforePayment"].as_bool(),
        Some(true)
    );
    assert_eq!(
        lb["escrowAndIndependentEvaluation"]["outsideDeliveryRecoveryExtension"].as_bool(),
        Some(true)
    );

    let mut seen_ids = BTreeSet::new();
    let valid = pack["canonicalRequestDigests"]["valid"].as_array().unwrap();
    let invalid = pack["canonicalRequestDigests"]["invalidRawBodies"]
        .as_array()
        .unwrap();
    assert!(valid.len() >= 8);
    assert!(invalid.len() >= 11);

    for vec in valid {
        let id = vec["id"].as_str().unwrap();
        assert!(seen_ids.insert(id.to_string()), "duplicate vector id {}", id);
        let expected_canon = vec["expectedCanonicalJson"].as_str().unwrap();
        let expected_digest = vec["expectedDigest"].as_str().unwrap();
        let expected_empty = vec["isEmptyPoll"].as_bool().unwrap();
        for inp in vec["rawInputs"].as_array().unwrap() {
            let (canon, digest, is_empty) = compute_jcs_digest(inp.as_str().unwrap())
                .unwrap_or_else(|e| panic!("{}: unexpected error: {}", id, e));
            assert_eq!(is_empty, expected_empty, "{}: isEmptyPoll mismatch", id);
            assert_eq!(canon, expected_canon, "{}: canonical JSON mismatch", id);
            assert_eq!(digest, expected_digest, "{}: SHA-256 digest mismatch", id);
        }
        if let Some(distinct_raw) = vec.get("distinctFromRawInput").and_then(|v| v.as_str()) {
            let (_, d2, _) = compute_jcs_digest(distinct_raw).unwrap();
            assert_eq!(d2, vec["distinctExpectedDigest"].as_str().unwrap());
            assert_ne!(d2, expected_digest);
        }
    }

    for bad in invalid {
        let id = bad["id"].as_str().unwrap();
        assert!(seen_ids.insert(id.to_string()), "duplicate vector id {}", id);
        let raw_body = bad["rawBody"].as_str().unwrap();
        let expected_kind = bad["expectedErrorKind"].as_str().unwrap();
        let err = compute_jcs_digest(raw_body)
            .expect_err(&format!("{}: expected error {}", id, expected_kind));
        assert!(
            err.contains(expected_kind),
            "{}: error {:?} does not contain {:?}",
            id,
            err,
            expected_kind
        );
    }

    // Verify proposed scheme credential preimage digests AND Ed25519 signatures separately in Rust.
    // Distinguishes digest recomputation from full cryptographic signature verification.
    let binding_vecs = pack["recoveryBindingAndConflict"]["vectors"].as_array().unwrap();
    let mut digest_recomputed = 0usize;
    let mut signatures_verified = 0usize;
    let mut proposed_adapter_count = 0usize;
    let mut found_cred_vec = false;
    let mut found_settlement_vec = false;
    for bv in binding_vecs {
        let id = bv["id"].as_str().unwrap();
        assert!(seen_ids.insert(id.to_string()), "duplicate vector id {}", id);
        if bv["executionStatus"].as_str() != Some("proposed-adapter") {
            continue;
        }
        proposed_adapter_count += 1;
        if id == "signed-payment-credential-digest-mismatch-409" {
            found_cred_vec = true;
        } else if id == "settlement-reference-mismatch-409" {
            found_settlement_vec = true;
        }
        let adapter = &bv["schemeAdapter"];
        let domain = adapter["domainSeparator"].as_str().unwrap();
        let pub_bytes = hex::decode(adapter["publicTestKeyHex"].as_str().unwrap()).unwrap();
        let pub_arr: [u8; 32] = pub_bytes.try_into().expect("32-byte Ed25519 public key");
        let verifying_key = VerifyingKey::from_bytes(&pub_arr).expect("valid Ed25519 public key");

        let stored_auth = bv["stored"]["signedAuthorization"].as_object().unwrap();
        let req_auth = bv["recoveryRequest"]["signedAuthorization"].as_object().unwrap();
        for excl in adapter["excludedFieldsFromPreimage"].as_array().unwrap() {
            let f = excl.as_str().unwrap();
            assert!(!stored_auth.contains_key(f), "stored signedAuthorization must exclude {}", f);
            assert!(!req_auth.contains_key(f), "recoveryRequest signedAuthorization must exclude {}", f);
        }
        assert_eq!(stored_auth.len(), req_auth.len());
        let diff_fields: Vec<&String> = stored_auth
            .iter()
            .filter(|(k, v)| req_auth.get(*k) != Some(*v))
            .map(|(k, _)| k)
            .collect();
        if id == "settlement-reference-mismatch-409" {
            assert!(diff_fields.is_empty(), "settlement-reference-mismatch-409 must keep signedAuthorization unchanged");
            let s_ref = bv["stored"]["settlementReference"].as_str().unwrap();
            let r_ref = bv["recoveryRequest"]["suppliedSettlementReference"].as_str().unwrap();
            assert_ne!(s_ref, r_ref);
            assert_eq!(bv["expected"]["httpStatus"].as_u64(), Some(409));
            assert_eq!(bv["expected"]["bindingField"].as_str(), Some("settlementReference"));
        } else {
            let changed_field = adapter["changedSignedField"].as_str().unwrap();
            assert_eq!(diff_fields.len(), 1, "expected exactly 1 changed signed field");
            assert_eq!(diff_fields[0].as_str(), changed_field);
        }

        let mut verify_side = |label: &str, side: &Value| -> String {
            let raw_auth = serde_json::to_string(&side["signedAuthorization"]).unwrap();
            let (canon, _, _) = compute_jcs_digest(&raw_auth).unwrap();
            let mut preimage = Vec::with_capacity(domain.len() + canon.len());
            preimage.extend_from_slice(domain.as_bytes());
            preimage.extend_from_slice(canon.as_bytes());
            let mut hasher = Sha256::new();
            hasher.update(&preimage);
            let got_digest = format!("sha256:{}", hex::encode(hasher.finalize()));
            assert_eq!(got_digest, side["credentialDigest"].as_str().unwrap(), "{}: credentialDigest mismatch", label);
            assert_eq!(side["digestAlgorithm"].as_str(), Some("sha256"));
            digest_recomputed += 1;
            let sig_bytes = hex::decode(side["signatureHex"].as_str().unwrap()).unwrap();
            let sig_arr: [u8; 64] = sig_bytes.try_into().expect("64-byte Ed25519 signature");
            let sig = Signature::from_bytes(&sig_arr);
            verifying_key
                .verify(&preimage, &sig)
                .unwrap_or_else(|e| panic!("{}: Ed25519 verify failed: {}", label, e));
            let mut tampered = preimage.clone();
            *tampered.last_mut().unwrap() ^= 0xff;
            assert!(verifying_key.verify(&tampered, &sig).is_err(), "{}: tampered preimage must fail Ed25519 verify", label);
            signatures_verified += 1;
            got_digest
        };
        let d_stored = verify_side("stored", &bv["stored"]);
        let d_req = verify_side("recoveryRequest", &bv["recoveryRequest"]);
        if id == "settlement-reference-mismatch-409" {
            assert_eq!(d_stored, d_req);
        } else {
            assert_ne!(d_stored, d_req);
        }
    }
    assert!(found_cred_vec && found_settlement_vec);
    assert_eq!(proposed_adapter_count, 2);
    assert_eq!(digest_recomputed, 4);
    assert_eq!(signatures_verified, 4);

    // Inventory all groups, including the TS-only rows outside the binding group.
    let mut ts_only = binding_vecs
        .iter()
        .filter(|v| v["executionStatus"].as_str() == Some("executable-ts"))
        .count();
    assert_eq!(binding_vecs.len(), ts_only + proposed_adapter_count);
    for group in [
        &pack["clientObservations"]["wireRefusal"],
        &pack["recoveryPrivacyAndEntitlement"]["vectors"],
        &pack["deliveryLeaseAndArtifactRace"]["vectors"],
        &pack["refundTwoPhaseAndIdempotency"]["vectors"],
        &pack["postDeliveryArtifactRepair"]["vectors"],
    ] {
        let rows = group.as_array().expect("TypeScript-only coverage group");
        assert!(!rows.is_empty());
        for row in rows {
            let id = row["id"].as_str().unwrap();
            assert!(seen_ids.insert(id.to_string()), "duplicate vector id {}", id);
            assert_eq!(row["executionStatus"].as_str(), Some("executable-ts"));
            ts_only += 1;
        }
    }

    // Validate #3848 <-> #4774 boundary vectors (proposed-adapter; never unconditional 409->503->202)
    let b3848 = &pack["settlementRecoveryBoundary3848"];
    assert_eq!(
        b3848["referenceEvidence"]["unconditional409To503To202Allowed"].as_bool(),
        Some(false)
    );
    assert_eq!(
        b3848["referenceEvidence"]["transitionTo202RequiresConfirmedSettlement"].as_bool(),
        Some(true)
    );
    assert_eq!(
        b3848["referenceEvidence"]["verify402Commit"].as_str(),
        Some("4c527c6")
    );
    assert_eq!(
        b3848["referenceEvidence"]["observedInFlightToUnresolvedSeconds"].as_u64(),
        Some(606)
    );
    let b3848_vecs = b3848["vectors"].as_array().unwrap();
    assert_eq!(b3848["referenceEvidence"]["recoverySpecVersion"], "0.11");
    assert!(b3848_vecs.len() >= 22);
    for bv in b3848_vecs {
        let id = bv["id"].as_str().unwrap();
        assert!(seen_ids.insert(id.to_string()), "duplicate vector id {}", id);
        assert_eq!(bv["executionStatus"].as_str(), Some("proposed-adapter"));
        proposed_adapter_count += 1;
    }

    // Check both CCD commitments independently. TypeScript exercises the transitions.
    let ccd = &pack["concordiumRecovery"];
    let network = "ccd:4221332d34e1694168c2a0c0b3fd0f27";
    let digest = |s: &Value| format!("sha256:{}", hex::encode(Sha256::digest(s.as_str().unwrap().as_bytes())));
    assert_eq!(ccd["network"], network);
    assert_eq!(ccd["asset"], "CCD");
    assert_eq!(ccd["source"], "settlementRecoveryBoundary3848.vectors");
    assert_eq!(ccd["executionStatus"], "proposed-adapter");
    assert_eq!(ccd["requestDigest"], digest(&ccd["requestUtf8"]));
    let profiles = ccd["profiles"].as_array().unwrap();
    assert_eq!(profiles.len(), 2);
    assert_eq!(b3848_vecs.len(), 22);
    for (index, mode) in ["direct", "sponsored"].iter().enumerate() {
        let profile = &profiles[index];
        assert_eq!(profile["mode"], *mode);
        let fee_payer = profile["feePayer"].as_str().unwrap();
        assert!(!fee_payer.is_empty());
        assert_eq!(ccd["payer"] == fee_payer, index == 0);
        let tx = profile["txHash"].as_str().unwrap();
        assert_eq!(tx.len(), 64);
        assert_eq!(hex::encode(hex::decode(tx).unwrap()), tx);
        assert_eq!(profile["paidId"], format!("tx:{network}:{tx}#0"));
        assert_eq!(profile["responseDigest"], digest(&profile["bytesUtf8"]));
        for row in b3848_vecs {
            let id = row["id"].as_str().unwrap();
            assert!(seen_ids.insert(format!("ccd-{mode}/{id}")));
            proposed_adapter_count += 1;
        }
    }
    let controls = ccd["controls"].as_array().unwrap();
    assert_eq!(controls.len(), 12);
    for row in controls {
        assert!(seen_ids.insert(row["id"].as_str().unwrap().to_string()));
        assert_eq!(row["executionStatus"], "proposed-adapter");
        proposed_adapter_count += 1;
    }
    let planned_ccd = &pack["plannedInteroperabilityRuns"]["concordium"];
    assert_eq!(planned_ccd["executionStatus"], "planned");
    assert_eq!(planned_ccd["network"], network);
    assert_eq!(planned_ccd["fixtureRevision"], pack["schema"]);
    assert!(planned_ccd["adapterVersion"].is_null());
    assert!(planned_ccd["actualResults"].as_array().unwrap().is_empty());
    let planned_ccd_rows = planned_ccd["expectedRows"].as_array().unwrap();
    assert_eq!(planned_ccd_rows.len(), 7);
    for row in planned_ccd_rows {
        let source = row["sourceCase"].as_str().unwrap();
        assert!(source.starts_with("ccd-") && seen_ids.contains(source));
        assert!(seen_ids.insert(row["id"].as_str().unwrap().to_string()));
    }
    let fizzl = &pack["fizzlEvidence"];
    assert_eq!(fizzl["credit"], "Fizzl (fizzl.eu)");
    let evidence = fizzl["vectors"].as_array().unwrap();
    assert_eq!(evidence.len(), 3);
    for row in evidence {
        assert!(seen_ids.insert(row["id"].as_str().unwrap().to_string()));
        assert_eq!(row["executionStatus"], "executable-ts");
        ts_only += 1;
    }

    assert_eq!(pack["portableDeliveryEvidence"]["witnessPublicKeyHex"], ORDER_WITNESS_KEY);
    proposed_adapter_count += verify_agentkoin_evidence(&pack["agentkoinEvidence"], &mut seen_ids);

    // Execute portable RFC 9530 Content-Digest + pre-payment criteriaHash vectors in Rust
    let pde_vecs = pack["portableDeliveryEvidence"]["vectors"].as_array().unwrap();
    assert!(pde_vecs.len() >= 3);
    // Bind both dependent cases to the recomputed commitment, independent of row order.
    let parity = pde_vecs.iter()
        .find(|v| v["id"].as_str() == Some("rfc9530-content-digest-and-deliverable-hash-parity"))
        .expect("missing original pre-payment criteria");
    let criteria = parity["prePaymentCriteriaRawInputs"].as_array().unwrap();
    assert!(criteria.len() >= 2);
    let (_, pre_payment_hash, _) = compute_jcs_digest(criteria[0].as_str().unwrap()).unwrap();
    let mut portable_evidence_executed = 0usize;
    for pv in pde_vecs {
        let id = pv["id"].as_str().unwrap();
        assert!(seen_ids.insert(id.to_string()), "duplicate vector id {}", id);
        match id {
            "rfc9530-content-digest-and-deliverable-hash-parity" => {
                assert_eq!(pv["executionStatus"].as_str(), Some("executable-all"));
                let del_bytes = pv["deliverableUtf8"].as_str().unwrap().as_bytes();
                let mut h = Sha256::new();
                h.update(del_bytes);
                let digest_bytes = h.finalize();
                let digest_slice: &[u8] = digest_bytes.as_ref();
                let got_hex = format!("sha256:{}", hex::encode(digest_slice));
                let got_cd = format!("sha-256=:{}:", base64_std_encode(digest_slice));
                assert_eq!(got_hex, pv["expected"]["deliverableHash"].as_str().unwrap());
                assert_eq!(got_cd, pv["expected"]["rfc9530ContentDigest"].as_str().unwrap());
                digest_recomputed += 1;
                let exp_canon = pv["expected"]["criteriaCanonicalJson"].as_str().unwrap();
                let exp_crit_hash = pv["expected"]["criteriaHash"].as_str().unwrap();
                for raw_crit in pv["prePaymentCriteriaRawInputs"].as_array().unwrap() {
                    let (canon, digest, _) = compute_jcs_digest(raw_crit.as_str().unwrap()).unwrap();
                    assert_eq!(canon, exp_canon);
                    assert_eq!(digest, exp_crit_hash);
                    digest_recomputed += 1;
                }
                portable_evidence_executed += 1;
            }
            "prepayment-criteria-hash-mutation-rejected" => {
                assert_eq!(pv["executionStatus"].as_str(), Some("executable-all"));
                let committed = pv["committedCriteriaHash"].as_str().unwrap();
                let (_, mut_digest, _) = compute_jcs_digest(pv["mutatedCriteriaRaw"].as_str().unwrap()).unwrap();
                assert_eq!(mut_digest, pv["expected"]["mutatedCriteriaHash"].as_str().unwrap());
                assert_eq!(committed, pre_payment_hash.as_str());
                assert_ne!(mut_digest, committed);
                assert_eq!(pv["expected"]["matchesCommittedCriteriaHash"].as_bool(), Some(false));
                digest_recomputed += 1;
                portable_evidence_executed += 1;
            }
            "delivered-matching-digest-fails-independent-evaluation" => {
                assert_eq!(pv["executionStatus"].as_str(), Some("proposed-adapter"));
                let bundle = &pv["evidenceBundle"];
                let paid = pv["settledPaidIds"].as_array().unwrap();
                assert_eq!(paid.len(), 1);
                assert!(!paid[0].as_str().unwrap().trim().is_empty());
                assert_eq!(bundle["paidId"], paid[0]);
                assert_eq!(bundle["prePaymentCriteriaHash"].as_str(), Some(pre_payment_hash.as_str()));
                assert_eq!(bundle["independentEvaluatorVerdict"].as_str(), Some("rejected"));
                let mut h = Sha256::new();
                h.update(bundle["deliverableUtf8"].as_str().unwrap().as_bytes());
                let digest_bytes = h.finalize();
                let digest_slice: &[u8] = digest_bytes.as_ref();
                assert_eq!(
                    format!("sha256:{}", hex::encode(digest_slice)),
                    bundle["receiptDeliverableHash"].as_str().unwrap()
                );
                assert_eq!(
                    format!("sha-256=:{}:", base64_std_encode(digest_slice)),
                    bundle["httpContentDigest"].as_str().unwrap()
                );
                assert_eq!(
                    witness_timing(
                        &bundle["orderWitness"],
                        paid[0].as_str().unwrap(),
                        &pre_payment_hash,
                        bundle["receiptDeliverableHash"].as_str().unwrap()
                    ),
                    "verified_pre_payment"
                );
                digest_recomputed += 1;
                proposed_adapter_count += 1;
            }
            other => panic!("unexpected portableDeliveryEvidence vector {}", other),
        }
    }

    // Validate planned Hedera & AgentKoin interoperability fixtures (never counted as executed runtime)
    let hedera = &pack["plannedInteroperabilityRuns"]["hedera"];
    assert_eq!(hedera["executionStatus"].as_str(), Some("planned"));
    assert_eq!(hedera["fixtureRevision"].as_str(), pack["schema"].as_str());
    assert!(hedera["expectedRows"].as_array().unwrap().len() >= 6);
    assert_eq!(hedera["actualResults"].as_array().unwrap().len(), 0);
    let validate_hedera_native = |req_fields: &[&str], excl_fields: &[&str], verify_payer: bool| -> Result<(), String> {
        let has_payer = req_fields.contains(&"transactionID.accountID");
        let has_valid_start = req_fields.contains(&"transactionID.transactionValidStart");
        if req_fields.contains(&"consensusTimestamp") || req_fields.contains(&"receiptStatus") {
            return Err("post-submission field forbidden in signed inputs".to_string());
        }
        if !has_payer || !has_valid_start {
            return Err("signed transactionID (accountID + transactionValidStart) required".to_string());
        }
        if !excl_fields.contains(&"consensusTimestamp") || !excl_fields.contains(&"receiptStatus") {
            return Err("both consensusTimestamp and receiptStatus must be excluded".to_string());
        }
        if !verify_payer {
            return Err("verifyPayerIndependently must be true".to_string());
        }
        Ok(())
    };
    let native = &hedera["schemes"]["hedera-native-direct"];
    let req_fields: Vec<&str> = native["signedBodyRequiredFields"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    let excl_fields: Vec<&str> = native["excludedPostSubmissionFields"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    let verify_payer = native["verifyPayerIndependently"].as_bool().unwrap();
    validate_hedera_native(&req_fields, &excl_fields, verify_payer).expect("hedera-native-direct valid");
    // Negative controls: drop signed transactionID or include consensusTimestamp/receiptStatus
    assert!(validate_hedera_native(&[], &excl_fields, true).is_err());
    let mut with_ct = req_fields.clone();
    with_ct.push("consensusTimestamp");
    assert!(validate_hedera_native(&with_ct, &excl_fields, true).is_err());
    let mut with_rs = req_fields.clone();
    with_rs.push("receiptStatus");
    assert!(validate_hedera_native(&with_rs, &excl_fields, true).is_err());
    assert_eq!(
        hedera["schemes"]["hedera-x402-gateway"]["status"].as_str(),
        Some("reserved-pending-signing-format")
    );
    assert!(hedera["schemes"]["hedera-x402-gateway"]["digestInputs"].is_null());
    let mn = &native["confirmedMultiNodeRecovery"];
    assert_eq!(mn["status"].as_str(), Some("confirmed-for-planned-run"));
    assert_eq!(mn["consensusRecordAuthoritative"].as_bool(), Some(true));
    assert_eq!(mn["allowedAlternateEnvelopeDiffField"].as_str(), Some("nodeAccountID"));
    assert_eq!(mn["preserveSignedBodyDigestForEvidence"].as_bool(), Some(true));
    assert_eq!(mn["independentBuyerEntitlementRequired"].as_bool(), Some(true));
    assert_eq!(mn["paymentRelevantFieldsMustMatch"].as_bool(), Some(true));
    assert_eq!(mn["transactionIdAloneGrantsRecoveryRights"].as_bool(), Some(false));

    let agentkoin = &pack["plannedInteroperabilityRuns"]["agentkoin"];
    assert_eq!(agentkoin["executionStatus"].as_str(), Some("planned"));
    assert_eq!(agentkoin["fixtureRevision"].as_str(), pack["schema"].as_str());
    assert!(agentkoin["adapterVersion"].is_null());
    assert!(agentkoin["expectedRows"].as_array().unwrap().len() >= 2);
    assert_eq!(agentkoin["actualResults"].as_array().unwrap().len(), 0);

    // Verify all portable paid-ID partition accounting controls independently in Rust
    let partitions = pack["clientObservations"]["partitions"]
        .as_array()
        .expect("clientObservations.partitions array present");
    assert!(partitions.len() >= 8);
    let mut required_verdicts: BTreeSet<&str> = [
        "ok",
        "overlap",
        "duplicate-row",
        "duplicate-paid",
        "missing",
        "unpaid",
        "mixed-evidence",
    ]
    .into_iter()
    .collect();
    for pv in partitions {
        let id = pv["id"].as_str().unwrap();
        assert!(seen_ids.insert(id.to_string()), "duplicate vector id {}", id);
        let paid: Vec<String> = pv["paid"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_string())
            .collect();
        let mut outcomes: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for (k, v) in pv["outcomes"].as_object().unwrap() {
            let list: Vec<String> = v
                .as_array()
                .unwrap()
                .iter()
                .map(|item| item.as_str().unwrap().to_string())
                .collect();
            outcomes.insert(k.clone(), list);
        }
        let expected = pv["expected"].as_str().unwrap();
        let observed = partition_error(&paid, &outcomes);
        assert_eq!(observed, expected, "{}: partition verdict mismatch", id);
        required_verdicts.remove(observed);
    }
    assert!(
        required_verdicts.is_empty(),
        "missing partition verdict coverage: {:?}",
        required_verdicts
    );
    println!(
        "Rust #4774: executable-all={}, digest-recomputed={}, ed25519-signatures-verified={}, proposed-adapter={}, executable-ts-out-of-scope={}, planned(concordium+hedera+agentkoin)={}",
        valid.len() + invalid.len() + partitions.len() + portable_evidence_executed,
        digest_recomputed,
        signatures_verified,
        proposed_adapter_count,
        ts_only,
        planned_ccd_rows.len() + hedera["expectedRows"].as_array().unwrap().len() + agentkoin["expectedRows"].as_array().unwrap().len(),
    );
}
