// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

//! 2-line drop-in fail-closed `govern()` facade and single-contract policy evaluator
//! (Phase 44 Sprint 44.0.3 + 44.0.5).
//!
//! Evaluates `agent-os-govern-policy/v1` identically across TypeScript, Python, Go, and Rust
//! against `spec/conformance/govern-policy-v1.json`:
//! - Absent `maxSpendUsd` enforces Browse-Only `$0` inside `evaluate_govern_policy` itself.
//! - Malformed policy fields (`maxSpendUsd` < 0 / NaN / Inf, unknown `defaultEffect`) fail closed (`INVALID_POLICY`).
//! - Malformed spend or cumulative spend fails closed (`INVALID_SPEND_AMOUNT`).
//! - Exact integer micro-USD accounting (`1 USD = 1_000_000`) eliminates IEEE-754 float drift.
//! - Thread-safe `Arc<Mutex<GovernBudgetLedger>>` (per-handle or shared) prevents concurrent calls
//!   from exceeding spend caps or racing `revoke()`.
//! - Production `GovernedTool::call` verifies real signed `DecisionReceipt`s against pinned
//!   `trusted_public_keys` (exact `terms_digest`, freshness/expiry, signer revocation, single-use
//!   replay) — never accepting caller-supplied boolean approval flags.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use crate::{compute_terms_digest, verify_decision_receipt_ed25519_with_trusted_keys};

pub const GOVERN_POLICY_SCHEMA_VERSION: &str = "agent-os-govern-policy/v1";
pub const GOVERN_MEDIATION_BOUNDARY: &str = "Mediates wrapped tool calls, MCP traffic, child process OS confinement, and declared approval gates; does not mediate opaque uninstrumented in-memory library internals.";
const MICRO_USD_SCALE: f64 = 1_000_000.0;
const MAX_SAFE_USD: f64 = 1_000_000_000.0; // $1B USD = 1e15 micro-USD (safe integer across TS/Python/Go/Rust)
pub const GOVERN_DEFAULT_RECEIPT_MAX_AGE_SECS: i64 = 300;
pub const GOVERN_RECEIPT_CLOCK_SKEW_SECS: i64 = 30;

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

/// Deterministic invocation input for single-contract conformance evaluation.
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

/// Fail-safe micro-USD conversion for spend amounts: any value > 0 rounds UP (>= 1 micro-USD) to prevent salami slicing.
fn spend_to_micro_usd(v: f64) -> Option<i64> {
    if !v.is_finite() || v < 0.0 || v > MAX_SAFE_USD {
        return None;
    }
    if v == 0.0 {
        return Some(0);
    }
    let scaled = v * MICRO_USD_SCALE;
    let nearest = (scaled + 0.5).floor();
    if nearest > 0.0 && (scaled - nearest).abs() <= 1e-6 {
        return Some(nearest as i64);
    }
    let ceiled = (scaled.ceil() as i64).max(1);
    Some(ceiled)
}

/// Fail-safe micro-USD conversion for caps: fractional sub-micro-USD caps round DOWN so caps never loosen.
fn cap_to_micro_usd(v: f64) -> Option<i64> {
    if !v.is_finite() || v < 0.0 || v > MAX_SAFE_USD {
        return None;
    }
    if v == 0.0 {
        return Some(0);
    }
    let scaled = v * MICRO_USD_SCALE;
    let nearest = (scaled + 0.5).floor();
    if (scaled - nearest).abs() <= 1e-6 {
        return Some(nearest as i64);
    }
    Some(scaled.floor() as i64)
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
/// Enforces Browse-Only `$0` when `max_spend_usd` is omitted, validates policy & numeric state
/// fail-closed, and uses exact micro-USD integer arithmetic.
pub fn evaluate_govern_policy(policy: &GovernPolicy, inv: &GovernPolicyInvocation) -> GovernPolicyDecision {
    let eff_default = match policy.default_effect.as_deref() {
        None | Some("") | Some("deny") => "deny",
        Some("allow") => "allow",
        Some(other) => {
            return make_decision(
                false,
                "INVALID_POLICY",
                false,
                format!("Invalid defaultEffect \"{}\"; must be \"deny\" or \"allow\".", other),
            );
        }
    };

    let cap_micros = match policy.max_spend_usd {
        None => 0i64,
        Some(v) => match cap_to_micro_usd(v) {
            Some(m) => m,
            None => {
                return make_decision(
                    false,
                    "INVALID_POLICY",
                    false,
                    format!("Invalid maxSpendUsd ({}); must be finite in [0, {:.0}].", v, MAX_SAFE_USD),
                );
            }
        },
    };

    let tool = inv.tool.trim();
    if tool.is_empty() {
        return make_decision(false, "INVALID_INVOCATION", false, "Invocation tool name must be non-empty.".to_string());
    }
    let resource = inv.resource.trim();

    if inv.kill_switch_active {
        return make_decision(false, "KILL_SWITCH_ACTIVE", false, format!("Kill switch is active; blocked \"{}\".", tool));
    }

    let Some(spend_micros) = spend_to_micro_usd(inv.spend_usd) else {
        return make_decision(
            false,
            "INVALID_SPEND_AMOUNT",
            false,
            format!("Spend amount must be finite in [0, {:.0}] (got {}).", MAX_SAFE_USD, inv.spend_usd),
        );
    };
    let Some(cum_micros) = spend_to_micro_usd(inv.cumulative_spend_usd) else {
        return make_decision(
            false,
            "INVALID_SPEND_AMOUNT",
            false,
            format!("Cumulative spend must be finite in [0, {:.0}] (got {}).", MAX_SAFE_USD, inv.cumulative_spend_usd),
        );
    };
    if cum_micros.saturating_add(spend_micros) > cap_micros {
        return make_decision(
            false,
            "SPEND_CAP_EXCEEDED",
            false,
            format!(
                "Projected spend {:.4} exceeds cap {:.2}.",
                (cum_micros + spend_micros) as f64 / MICRO_USD_SCALE,
                cap_micros as f64 / MICRO_USD_SCALE
            ),
        );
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
        return make_decision(
            false,
            "RESOURCE_NOT_ALLOWED",
            false,
            format!("Resource \"{}\" is outside allowedResourcePrefixes.", resource),
        );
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
                return make_decision(
                    false,
                    "TERMS_DIGEST_MISMATCH",
                    true,
                    format!("DecisionReceipt terms_digest mismatch for \"{}\".", tool),
                );
            }
            return make_decision(
                true,
                "ALLOWED_WITH_RECEIPT",
                true,
                format!("Approved by verified DecisionReceipt for \"{}\".", tool),
            );
        }
        return make_decision(
            false,
            "APPROVAL_REQUIRED",
            true,
            format!("Tool \"{}\" requires a verified DecisionReceipt.", tool),
        );
    }
    if tool_allowed {
        return make_decision(true, "ALLOWED_BY_POLICY", false, format!("Tool \"{}\" permitted by allowlist.", tool));
    }
    if eff_default == "allow" {
        return make_decision(true, "ALLOWED_BY_DEFAULT", false, format!("Tool \"{}\" permitted by defaultEffect=allow.", tool));
    }
    make_decision(
        false,
        "DEFAULT_DENY",
        false,
        format!("Tool \"{}\" denied by fail-closed defaultEffect=deny.", tool),
    )
}

/// Parses an RFC3339 UTC timestamp (`YYYY-MM-DDTHH:MM:SS(.frac)?Z`) into Unix epoch seconds (pure std).
fn parse_utc_rfc3339_epoch_secs(ts: &str) -> Option<i64> {
    let s = ts.trim();
    if !s.is_ascii() || s.len() < 20 || !s.ends_with('Z') {
        return None;
    }
    let b = s.as_bytes();
    if b[4] != b'-' || b[7] != b'-' || b[10] != b'T' || b[13] != b':' || b[16] != b':' {
        return None;
    }
    let year: i64 = s[0..4].parse().ok()?;
    let month: i64 = s[5..7].parse().ok()?;
    let day: i64 = s[8..10].parse().ok()?;
    let hour: i64 = s[11..13].parse().ok()?;
    let min: i64 = s[14..16].parse().ok()?;
    let sec: i64 = s[17..19].parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 23 || min > 59 || sec > 59 {
        return None;
    }
    // Howard Hinnant civil-from-days inverse algorithm (exact proleptic Gregorian days since 1970-01-01)
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = if month > 2 { month - 3 } else { month + 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    Some(days * 86400 + hour * 3600 + min * 60 + sec)
}

fn current_unix_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Thread-safe atomic micro-USD budget ledger (supports per-handle or shared budgets across threads).
#[derive(Debug)]
pub struct GovernBudgetLedger {
    pub scope: String,
    cap_micros: i64,
    spent_micros: i64,
    operation_holds: HashMap<String, (i64, &'static str)>,
    held_micros: i64,
    reserved_micros: i64,
    revoked: bool,
    used_receipt_digests: HashSet<String>,
}

impl GovernBudgetLedger {
    pub fn new(max_spend_usd: f64, scope: &str) -> Result<Arc<Mutex<Self>>, String> {
        let cap = cap_to_micro_usd(max_spend_usd)
            .ok_or_else(|| format!("INVALID_POLICY: max_spend_usd must be finite in [0, {:.0}] (got {})", MAX_SAFE_USD, max_spend_usd))?;
        Ok(Arc::new(Mutex::new(Self {
            scope: if scope == "handle" { "handle".to_string() } else { "shared".to_string() },
            cap_micros: cap,
            spent_micros: 0,
            operation_holds: HashMap::new(),
            held_micros: 0,
            reserved_micros: 0,
            revoked: false,
            used_receipt_digests: HashSet::new(),
        })))
    }

    pub fn revoke(&mut self) {
        self.revoked = true;
    }

    pub fn spent_usd(&self) -> f64 {
        self.spent_micros as f64 / MICRO_USD_SCALE
    }

    /// Operation holds and synchronous tool calls share a single in-memory cap.
    pub fn reserve_operation(&mut self, id: &str, micros: i64) -> Result<(), &'static str> {
        let id = id.trim();
        if id.is_empty() || micros <= 0 {
            return Err("INVALID_INPUT");
        }
        if self.revoked {
            return Err("KILL_SWITCH_ACTIVE");
        }
        if let Some((_, state)) = self.operation_holds.get(id) {
            return Err(if *state == "unknown" { "RECONCILIATION_REQUIRED" } else { "DUPLICATE_OPERATION_ID" });
        }
        if micros > self.cap_micros - self.committed_micros() {
            return Err("budget_exceeded");
        }
        self.held_micros += micros;
        self.operation_holds.insert(id.to_string(), (micros, "reserved"));
        Ok(())
    }

    pub fn committed_micros(&self) -> i64 {
        self.spent_micros + self.held_micros + self.reserved_micros
    }

    pub fn resolve_operation(&mut self, id: &str, action: &str) -> Result<(), &'static str> {
        let (micros, state) = self.operation_holds.get_mut(id.trim()).ok_or("RESERVATION_NOT_FOUND")?;
        match (*state, action) {
            ("reserved", "mark_unknown") => *state = "unknown",
            ("reserved", "settle") | ("unknown", "reconcile_settled") => {
                self.held_micros -= *micros;
                self.spent_micros += *micros;
                *state = "settled";
            }
            ("unknown", "reconcile_released") => {
                self.held_micros -= *micros;
                *state = "released";
            }
            ("settled", _) => return Err("ALREADY_SETTLED"),
            _ => return Err("INVALID_TRANSITION"),
        }
        Ok(())
    }

    pub fn settle(&mut self, micros: i64) {
        if micros < 0 || micros > self.reserved_micros { return; }
        self.reserved_micros = (self.reserved_micros - micros).max(0);
        self.spent_micros += micros;
    }

    pub fn rollback(&mut self, micros: i64) {
        if micros < 0 || micros > self.reserved_micros { return; }
        self.reserved_micros = (self.reserved_micros - micros).max(0);
    }
}

#[derive(Clone, Default)]
pub struct GovernWrapperOptions {
    pub scope_id: Option<String>,
    pub trusted_public_keys: Vec<String>,
    pub revoked_signers: HashSet<String>,
    pub max_receipt_age_secs: Option<i64>,
    pub allow_receipt_replay: bool,
    pub budget_ledger: Option<Arc<Mutex<GovernBudgetLedger>>>,
    pub rollback_budget_on_error: bool,
    pub now_epoch_secs: Option<i64>,
}

/// Per-call invocation metadata (strictly accepts a real signed DecisionReceipt, never synthetic booleans).
#[derive(Default)]
pub struct GovernCallOptions<'a> {
    pub resource: &'a str,
    pub spend_usd: f64,
    pub decision_receipt: Option<&'a Value>,
}

/// RAII guard ensuring reserved micro-USD are never leaked if a wrapped tool panics during unwinding.
struct ReservationGuard {
    ledger: Arc<Mutex<GovernBudgetLedger>>,
    micros: i64,
    rollback_on_drop: bool,
    disarmed: bool,
}

impl ReservationGuard {
    fn settle(mut self) {
        self.disarmed = true;
        if let Ok(mut guard) = self.ledger.lock() {
            guard.settle(self.micros);
        }
    }

    fn rollback(mut self) {
        self.disarmed = true;
        if let Ok(mut guard) = self.ledger.lock() {
            guard.rollback(self.micros);
        }
    }
}

impl Drop for ReservationGuard {
    fn drop(&mut self) {
        if !self.disarmed {
            if let Ok(mut guard) = self.ledger.lock() {
                if self.rollback_on_drop {
                    guard.rollback(self.micros);
                } else {
                    guard.settle(self.micros);
                }
            }
        }
    }
}

/// 2-line drop-in fail-closed Rust governance wrapper around any closure or tool function.
pub struct GovernedTool<F> {
    tool_name: String,
    policy: GovernPolicy,
    func: F,
    revoked: bool,
    ledger: Arc<Mutex<GovernBudgetLedger>>,
    scope_id: Option<String>,
    trusted_public_keys: Vec<String>,
    revoked_signers: HashSet<String>,
    max_receipt_age_secs: i64,
    allow_receipt_replay: bool,
    rollback_budget_on_error: bool,
    now_epoch_secs_override: Option<i64>,
}

impl<F> GovernedTool<F> {
    pub fn revoke(&mut self) {
        self.revoked = true;
        if let Ok(mut guard) = self.ledger.lock() {
            if guard.scope == "handle" {
                guard.revoke();
            }
        }
    }

    pub fn mediation_boundary(&self) -> &'static str {
        GOVERN_MEDIATION_BOUNDARY
    }

    pub fn spent_usd(&self) -> f64 {
        self.ledger.lock().map(|g| g.spent_usd()).unwrap_or(0.0)
    }

    fn verify_real_receipt(&self, receipt: &Value, terms_digest: &str) -> Result<(bool, bool, String), GovernPolicyDecision> {
        if self.trusted_public_keys.is_empty() {
            return Err(make_decision(
                false,
                "NO_TRUSTED_SIGNERS_CONFIGURED",
                true,
                "No trusted_public_keys configured for receipt verification.".to_string(),
            ));
        }
        let payload = receipt
            .get("payload")
            .ok_or_else(|| make_decision(false, "APPROVAL_REQUIRED", true, "Malformed DecisionReceipt payload.".to_string()))?;
        if let Some(ref scope) = self.scope_id {
            let lobby_id = payload.get("lobby_id").and_then(|v| v.as_str()).unwrap_or("");
            if lobby_id != scope {
                return Err(make_decision(
                    false,
                    "TERMS_DIGEST_MISMATCH",
                    true,
                    format!("Receipt lobby_id \"{}\" does not match scope_id \"{}\".", lobby_id, scope),
                ));
            }
        }
        let signer_id = receipt
            .get("signer")
            .and_then(|s| s.get("id"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let signer_pk = receipt
            .get("signer")
            .and_then(|s| s.get("public_key"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if self.revoked_signers.contains(signer_id) || (!signer_pk.is_empty() && self.revoked_signers.contains(signer_pk)) {
            return Err(make_decision(
                false,
                "SIGNER_REVOKED",
                true,
                format!("Receipt signer \"{}\" has been revoked.", signer_id),
            ));
        }
        let decided_at = payload.get("decided_at").and_then(|v| v.as_str()).unwrap_or("");
        let now = self.now_epoch_secs_override.unwrap_or_else(current_unix_secs);
        let Some(decided_epoch) = parse_utc_rfc3339_epoch_secs(decided_at) else {
            return Err(make_decision(false, "RECEIPT_EXPIRED", true, "DecisionReceipt decided_at is missing or invalid.".to_string()));
        };
        if decided_epoch > now + GOVERN_RECEIPT_CLOCK_SKEW_SECS || now - decided_epoch > self.max_receipt_age_secs {
            return Err(make_decision(false, "RECEIPT_EXPIRED", true, "DecisionReceipt is expired or in the future.".to_string()));
        }

        let refs: Vec<&str> = self.trusted_public_keys.iter().map(|s| s.as_str()).collect();
        if let Err(err_code) = verify_decision_receipt_ed25519_with_trusted_keys(receipt, None, &refs) {
            let code = if err_code.contains("UNTRUSTED") {
                "UNTRUSTED_RECEIPT_SIGNER"
            } else if err_code.contains("NO_TRUSTED") {
                "NO_TRUSTED_SIGNERS_CONFIGURED"
            } else {
                "APPROVAL_REQUIRED"
            };
            return Err(make_decision(false, code, true, format!("DecisionReceipt verification failed: {}.", err_code)));
        }
        let rec_td = payload.get("terms_digest").and_then(|v| v.as_str()).unwrap_or("");
        let terms_match = rec_td.eq_ignore_ascii_case(terms_digest);
        let approved = payload.get("decision").and_then(|v| v.as_str()) == Some("approved");
        let digest = receipt
            .get("payload_digest")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_lowercase();
        Ok((approved, terms_match, digest))
    }

    /// Evaluates authoritative policy, verifies real signed receipt, atomically reserves spend +
    /// replay under one mutex lock, and invokes the underlying tool only if allowed.
    /// Uses an RAII `ReservationGuard` so even a panic unwind settles/rolls back cleanly without leaking `reserved_micros`.
    pub fn call<A, R>(
        &mut self,
        args: A,
        opts: GovernCallOptions<'_>,
    ) -> Result<(R, GovernPolicyDecision), GovernPolicyDecision>
    where
        A: Serialize,
        F: FnMut(A) -> R,
    {
        let (decision, guard) = self.preflight_and_reserve(&args, &opts)?;
        let out = (self.func)(args);
        guard.settle();
        Ok((out, decision))
    }

    /// Fallible variant for tools returning `Result<R, E>`: rolls back reserved spend on `Err` when
    /// `rollback_budget_on_error` is enabled (and settles/rolls back cleanly on panic unwind via RAII).
    pub fn call_fallible<A, R, E>(
        &mut self,
        args: A,
        opts: GovernCallOptions<'_>,
    ) -> Result<(Result<R, E>, GovernPolicyDecision), GovernPolicyDecision>
    where
        A: Serialize,
        F: FnMut(A) -> Result<R, E>,
    {
        let (decision, guard) = self.preflight_and_reserve(&args, &opts)?;
        let out = (self.func)(args);
        if out.is_err() && self.rollback_budget_on_error {
            guard.rollback();
        } else {
            guard.settle();
        }
        Ok((out, decision))
    }

    fn preflight_and_reserve<A: Serialize>(
        &mut self,
        args: &A,
        opts: &GovernCallOptions<'_>,
    ) -> Result<(GovernPolicyDecision, ReservationGuard), GovernPolicyDecision> {
        // GV-01: enforce kill switch BEFORE receipt verification!
        {
            let guard = self.ledger.lock().map_err(|_| {
                make_decision(false, "KILL_SWITCH_ACTIVE", false, "Budget ledger lock poisoned.".to_string())
            })?;
            if self.revoked || guard.revoked {
                return Err(make_decision(
                    false,
                    "KILL_SWITCH_ACTIVE",
                    false,
                    format!("Kill switch is active; blocked \"{}\".", self.tool_name),
                ));
            }
        }
        if spend_to_micro_usd(opts.spend_usd).is_none() {
            return Err(make_decision(
                false,
                "INVALID_SPEND_AMOUNT",
                false,
                format!("Spend amount must be finite in [0, {:.0}] (got {}).", MAX_SAFE_USD, opts.spend_usd),
            ));
        }

        let res = if opts.resource.trim().is_empty() {
            format!("tool:{}", self.tool_name)
        } else {
            opts.resource.trim().to_string()
        };
        let mut terms_map = serde_json::Map::new();
        terms_map.insert("tool".to_string(), json!(self.tool_name));
        terms_map.insert("resource".to_string(), json!(res));
        terms_map.insert("spendUsd".to_string(), json!(opts.spend_usd));
        terms_map.insert("args".to_string(), serde_json::to_value(args).unwrap_or(Value::Null));
        if let Some(ref scope) = self.scope_id {
            terms_map.insert("scopeId".to_string(), json!(scope));
        }
        let req_val = json!({
            "title": format!("Invoke {}", self.tool_name),
            "category": "govern_tool",
            "terms": Value::Object(terms_map),
        });
        let terms_digest = compute_terms_digest(&req_val);

        let (has_verified, rec_approved, rec_terms_match, rec_digest) = if let Some(rec) = opts.decision_receipt {
            let (a, tm, dig) = self.verify_real_receipt(rec, &terms_digest)?;
            (true, a, tm, Some(dig))
        } else {
            (false, false, false, None)
        };

        // Single atomic critical section across revoke + replay + policy + micro-USD reservation!
        let (decision, reserved_micros) = {
            let mut guard = self.ledger.lock().map_err(|_| {
                make_decision(false, "KILL_SWITCH_ACTIVE", false, "Budget ledger lock poisoned.".to_string())
            })?;
            if self.revoked || guard.revoked {
                return Err(make_decision(
                    false,
                    "KILL_SWITCH_ACTIVE",
                    false,
                    format!("Kill switch is active; blocked \"{}\".", self.tool_name),
                ));
            }
            if let Some(ref dig) = rec_digest {
                if !self.allow_receipt_replay && guard.used_receipt_digests.contains(dig) {
                    return Err(make_decision(
                        false,
                        "RECEIPT_REPLAYED",
                        true,
                        "DecisionReceipt has already been consumed.".to_string(),
                    ));
                }
            }
            let committed_usd = (guard.spent_micros + guard.held_micros + guard.reserved_micros) as f64 / MICRO_USD_SCALE;
            let dec = evaluate_govern_policy(
                &self.policy,
                &GovernPolicyInvocation {
                    tool: self.tool_name.clone(),
                    resource: res,
                    spend_usd: opts.spend_usd,
                    cumulative_spend_usd: committed_usd,
                    kill_switch_active: false,
                    has_verified_receipt: has_verified,
                    receipt_approved: rec_approved,
                    receipt_terms_digest_matches: rec_terms_match,
                },
            );
            if !dec.allowed {
                return Err(dec);
            }
            let spend_micros = spend_to_micro_usd(opts.spend_usd).ok_or_else(|| {
                make_decision(false, "INVALID_SPEND_AMOUNT", false, "Invalid spend amount.".to_string())
            })?;
            if guard.spent_micros + guard.held_micros + guard.reserved_micros + spend_micros > guard.cap_micros {
                return Err(make_decision(
                    false,
                    "SPEND_CAP_EXCEEDED",
                    false,
                    "Atomic reservation exceeds budget ledger cap.".to_string(),
                ));
            }
            if let Some(dig) = rec_digest {
                if !self.allow_receipt_replay {
                    guard.used_receipt_digests.insert(dig);
                }
            }
            guard.reserved_micros += spend_micros;
            (dec, spend_micros)
        };

        Ok((
            decision,
            ReservationGuard {
                ledger: Arc::clone(&self.ledger),
                micros: reserved_micros,
                rollback_on_drop: self.rollback_budget_on_error,
                disarmed: false,
            },
        ))
    }
}

pub fn govern<F>(tool_name: impl Into<String>, policy: GovernPolicy, func: F) -> GovernedTool<F> {
    govern_with_options(tool_name, policy, func, GovernWrapperOptions::default())
}

pub fn govern_with_options<F>(
    tool_name: impl Into<String>,
    mut policy: GovernPolicy,
    func: F,
    opts: GovernWrapperOptions,
) -> GovernedTool<F> {
    if policy.default_effect.is_none() {
        policy.default_effect = Some("deny".to_string());
    }
    if policy.max_spend_usd.is_none() {
        policy.max_spend_usd = Some(0.0);
    }
    let ledger = opts.budget_ledger.unwrap_or_else(|| {
        let cap = policy
            .max_spend_usd
            .filter(|v| cap_to_micro_usd(*v).is_some())
            .unwrap_or(0.0);
        GovernBudgetLedger::new(cap, "handle")
            .or_else(|_| GovernBudgetLedger::new(0.0, "handle"))
            .expect("zero cap is always valid")
    });
    GovernedTool {
        tool_name: tool_name.into(),
        policy,
        func,
        revoked: false,
        ledger,
        scope_id: opts.scope_id,
        trusted_public_keys: opts.trusted_public_keys,
        revoked_signers: opts.revoked_signers,
        max_receipt_age_secs: opts.max_receipt_age_secs.unwrap_or(GOVERN_DEFAULT_RECEIPT_MAX_AGE_SECS),
        allow_receipt_replay: opts.allow_receipt_replay,
        rollback_budget_on_error: opts.rollback_budget_on_error,
        now_epoch_secs_override: opts.now_epoch_secs,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{canonical_receipt_bytes, compute_receipt_payload_digest};
    use ed25519_dalek::{Signer, SigningKey};
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn signed_ed25519_receipt(
        signing_key: &SigningKey,
        lobby_id: &str,
        decision: &str,
        terms_digest: &str,
        decided_at: &str,
    ) -> Value {
        let payload = json!({
            "version": 1,
            "request_id": "req-rs-1",
            "lobby_id": lobby_id,
            "decision": decision,
            "agent_id": "rust-agent",
            "terms_digest": terms_digest,
            "decided_by": "did:ccd:human:owner",
            "decided_at": decided_at
        });
        let raw = canonical_receipt_bytes(&payload);
        let sig = signing_key.sign(&raw);
        let pub_hex = hex::encode(signing_key.verifying_key().to_bytes());
        json!({
            "payload": payload,
            "payload_digest": compute_receipt_payload_digest(&payload),
            "signer": {
                "scheme": "ed25519",
                "id": "did:ccd:human:owner",
                "public_key": pub_hex
            },
            "signature": hex::encode(sig.to_bytes())
        })
    }

    #[test]
    fn govern_policy_v1_conformance_vectors_exact_parity() {
        let mut path = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        path.push("../../../spec/conformance/govern-policy-v1.json");
        let raw = std::fs::read_to_string(&path).expect("govern-policy-v1.json must exist");
        let doc: Value = serde_json::from_str(&raw).expect("valid vectors json");
        assert_eq!(doc["mediationBoundary"].as_str(), Some(GOVERN_MEDIATION_BOUNDARY));
        let vectors = doc["vectors"].as_array().expect("vectors array");
        assert!(vectors.len() >= 20, "expected >= 20 golden vectors");
        for v in vectors {
            let id = v["id"].as_str().unwrap_or("");
            let policy: GovernPolicy = serde_json::from_value(v["policy"].clone()).expect("policy");
            let inv: GovernPolicyInvocation = serde_json::from_value(v["invocation"].clone()).expect("invocation");
            let got = evaluate_govern_policy(&policy, &inv);
            let exp = &v["expected"];
            assert_eq!(got.allowed, exp["allowed"].as_bool().unwrap(), "{} allowed mismatch", id);
            assert_eq!(got.code, exp["code"].as_str().unwrap(), "{} code mismatch", id);
            assert_eq!(
                got.requires_approval,
                exp["requiresApproval"].as_bool().unwrap(),
                "{} requiresApproval mismatch",
                id
            );
        }
        // Explicit NaN/Inf fail-closed checks
        let nan_pol = GovernPolicy { max_spend_usd: Some(f64::NAN), ..Default::default() };
        assert_eq!(evaluate_govern_policy(&nan_pol, &GovernPolicyInvocation { tool: "t".into(), ..Default::default() }).code, "INVALID_POLICY");
        let inf_inv = GovernPolicyInvocation { tool: "t".into(), cumulative_spend_usd: f64::INFINITY, ..Default::default() };
        assert_eq!(evaluate_govern_policy(&GovernPolicy { max_spend_usd: Some(10.0), ..Default::default() }, &inf_inv).code, "INVALID_SPEND_AMOUNT");
    }

    #[test]
    fn two_line_dropin_govern_policy_clone_and_revoke() {
        let mut calls = 0usize;
        let mut original_policy = GovernPolicy {
            allowed_tools: vec!["read_file".to_string()],
            denied_resource_prefixes: vec![".env".to_string()],
            ..Default::default()
        };
        let mut safe_read = govern("read_file", original_policy.clone(), |p: &str| {
            calls += 1;
            format!("ok:{}", p)
        });
        original_policy.denied_resource_prefixes.clear();
        original_policy.max_spend_usd = Some(9999.0);

        let (out, dec) = safe_read.call("src/lib.rs", GovernCallOptions { resource: "workspace:src/lib.rs", ..Default::default() }).unwrap();
        assert_eq!(out, "ok:src/lib.rs");
        assert!(dec.allowed);
        let err_deny = safe_read.call(".env", GovernCallOptions { resource: ".env", ..Default::default() }).unwrap_err();
        assert_eq!(err_deny.code, "RESOURCE_DENIED");
        let err_spend = safe_read.call("src/lib.rs", GovernCallOptions { resource: "workspace:src/lib.rs", spend_usd: 0.01, ..Default::default() }).unwrap_err();
        assert_eq!(err_spend.code, "SPEND_CAP_EXCEEDED");
        safe_read.revoke();
        let err_kill = safe_read.call("src/lib.rs", GovernCallOptions { resource: "workspace:src/lib.rs", ..Default::default() }).unwrap_err();
        assert_eq!(err_kill.code, "KILL_SWITCH_ACTIVE");
        assert_eq!(calls, 1);
    }

    #[test]
    fn concurrent_shared_ledger_never_exceeds_cap() {
        let ledger = GovernBudgetLedger::new(1.0, "shared").unwrap();
        let executed = Arc::new(AtomicUsize::new(0));
        let mut handles = Vec::new();
        for i in 0..20usize {
            let l = Arc::clone(&ledger);
            let ex = Arc::clone(&executed);
            handles.push(std::thread::spawn(move || {
                let mut tool = govern_with_options(
                    "pay_x402",
                    GovernPolicy {
                        allowed_tools: vec!["pay_x402".to_string()],
                        max_spend_usd: Some(1.0),
                        ..Default::default()
                    },
                    move |idx: usize| {
                        ex.fetch_add(1, Ordering::SeqCst);
                        std::thread::sleep(std::time::Duration::from_millis(3));
                        idx
                    },
                    GovernWrapperOptions {
                        budget_ledger: Some(l),
                        ..Default::default()
                    },
                );
                tool.call(i, GovernCallOptions { resource: "x402:pay", spend_usd: 0.30, decision_receipt: None }).is_ok()
            }));
        }
        let ok_count = handles.into_iter().map(|h| h.join().unwrap()).filter(|ok| *ok).count();
        assert_eq!(ok_count, 3);
        assert_eq!(executed.load(Ordering::SeqCst), 3);
        assert!((ledger.lock().unwrap().spent_usd() - 0.90).abs() < 1e-6);
    }

    #[test]
    fn real_signed_receipt_verification_expiry_untrusted_and_replay() {
        let good_key = SigningKey::from_bytes(&[7u8; 32]);
        let bad_key = SigningKey::from_bytes(&[9u8; 32]);
        let good_pub_hex = hex::encode(good_key.verifying_key().to_bytes());
        let now_iso = "2026-12-25T10:00:00Z";
        let now_epoch = parse_utc_rfc3339_epoch_secs(now_iso).unwrap();
        let old_iso = "2026-12-25T09:40:00Z";

        let mut calls = 0usize;
        let mut safe_push = govern_with_options(
            "git.push",
            GovernPolicy {
                allowed_tools: vec!["git.push".to_string()],
                approval_required_tools: vec!["git.push".to_string()],
                max_spend_usd: Some(0.0),
                ..Default::default()
            },
            |branch: &str| {
                calls += 1;
                format!("pushed:{}", branch)
            },
            GovernWrapperOptions {
                scope_id: Some("ws-alpha".to_string()),
                trusted_public_keys: vec![good_pub_hex],
                now_epoch_secs: Some(now_epoch),
                ..Default::default()
            },
        );

        let td = compute_terms_digest(&json!({
            "title": "Invoke git.push",
            "category": "govern_tool",
            "terms": {
                "scopeId": "ws-alpha",
                "tool": "git.push",
                "resource": "repo:feat",
                "spendUsd": 0.0,
                "args": "feat"
            }
        }));

        // Untrusted signer fails closed
        let bad_rec = signed_ed25519_receipt(&bad_key, "ws-alpha", "approved", &td, now_iso);
        assert_eq!(
            safe_push.call("feat", GovernCallOptions { resource: "repo:feat", spend_usd: 0.0, decision_receipt: Some(&bad_rec) }).unwrap_err().code,
            "UNTRUSTED_RECEIPT_SIGNER"
        );
        // Expired receipt fails closed
        let old_rec = signed_ed25519_receipt(&good_key, "ws-alpha", "approved", &td, old_iso);
        assert_eq!(
            safe_push.call("feat", GovernCallOptions { resource: "repo:feat", spend_usd: 0.0, decision_receipt: Some(&old_rec) }).unwrap_err().code,
            "RECEIPT_EXPIRED"
        );
        // Valid signed receipt succeeds once
        let good_rec = signed_ed25519_receipt(&good_key, "ws-alpha", "approved", &td, now_iso);
        let (out, dec) = safe_push.call("feat", GovernCallOptions { resource: "repo:feat", spend_usd: 0.0, decision_receipt: Some(&good_rec) }).unwrap();
        assert_eq!(out, "pushed:feat");
        assert_eq!(dec.code, "ALLOWED_WITH_RECEIPT");
        // Replay fails closed
        assert_eq!(
            safe_push.call("feat", GovernCallOptions { resource: "repo:feat", spend_usd: 0.0, decision_receipt: Some(&good_rec) }).unwrap_err().code,
            "RECEIPT_REPLAYED"
        );
        assert_eq!(calls, 1);
    }

    #[test]
    fn wave_c_salami_slicing_large_cap_gv01_and_panic_rollback() {
        // Sub-micro-USD positive spend MUST NOT bypass $0 Browse-Only cap
        let dec_salami = evaluate_govern_policy(
            &GovernPolicy {
                allowed_tools: vec!["pay_x402".to_string()],
                max_spend_usd: Some(0.0),
                ..Default::default()
            },
            &GovernPolicyInvocation {
                tool: "pay_x402".to_string(),
                spend_usd: 0.0000004,
                ..Default::default()
            },
        );
        assert!(!dec_salami.allowed);
        assert_eq!(dec_salami.code, "SPEND_CAP_EXCEEDED");

        // Huge finite cap 1e15 MUST NOT panic in govern_with_options, and must fail closed INVALID_POLICY
        let mut huge_tool = govern_with_options(
            "pay_x402",
            GovernPolicy {
                allowed_tools: vec!["pay_x402".to_string()],
                max_spend_usd: Some(1e15),
                ..Default::default()
            },
            |x: usize| x,
            GovernWrapperOptions::default(),
        );
        assert_eq!(huge_tool.call(1, GovernCallOptions::default()).unwrap_err().code, "INVALID_POLICY");

        // GV-01: revoked handle returns KILL_SWITCH_ACTIVE BEFORE receipt verification
        let mut revoked_tool = govern_with_options(
            "git.push",
            GovernPolicy {
                allowed_tools: vec!["git.push".to_string()],
                approval_required_tools: vec!["git.push".to_string()],
                ..Default::default()
            },
            |s: &str| s.to_string(),
            GovernWrapperOptions::default(),
        );
        revoked_tool.revoke();
        let fake_rec = json!({ "payload": {} });
        assert_eq!(
            revoked_tool.call("main", GovernCallOptions { decision_receipt: Some(&fake_rec), ..Default::default() }).unwrap_err().code,
            "KILL_SWITCH_ACTIVE"
        );

        // Panic unwind with rollback_budget_on_error=true MUST NOT leak reserved_micros
        let shared = GovernBudgetLedger::new(1.0, "shared").unwrap();
        let ledger_clone = Arc::clone(&shared);
        let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
            let mut panicking = govern_with_options(
                "pay_x402",
                GovernPolicy {
                    allowed_tools: vec!["pay_x402".to_string()],
                    max_spend_usd: Some(1.0),
                    ..Default::default()
                },
                |_x: usize| -> usize { panic!("boom") },
                GovernWrapperOptions {
                    budget_ledger: Some(ledger_clone),
                    rollback_budget_on_error: true,
                    ..Default::default()
                },
            );
            let _ = panicking.call(1, GovernCallOptions { spend_usd: 0.75, ..Default::default() });
        }));
        assert!(panicked.is_err());
        let g = shared.lock().unwrap();
        assert_eq!(g.reserved_micros, 0, "RAII Drop guard must release reserved_micros on panic unwind");
        assert_eq!(g.spent_micros, 0, "rollback_budget_on_error=true must not settle panicked spend");
    }
}
