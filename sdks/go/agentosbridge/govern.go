// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

package agentosbridge

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const (
	GovernPolicySchemaVersion  = "agent-os-govern-policy/v1"
	GovernDefaultReceiptMaxAge = 5 * time.Minute
	GovernReceiptClockSkew     = 30 * time.Second
	microUsdScale              = 1_000_000
	maxSafeUsd                 = 1_000_000_000.0 // $1B USD = 1e15 micro-USD (safe integer across TS/Python/Go/Rust)
	GovernMediationBoundary    = "Mediates wrapped tool calls, MCP traffic, child process OS confinement, and declared approval gates; does not mediate opaque uninstrumented in-memory library internals."
)

// GovernPolicy defines the canonical cross-language policy contract shared with TypeScript, Python, and Rust.
type GovernPolicy struct {
	SchemaVersion           string   `json:"schemaVersion,omitempty"`
	DefaultEffect           string   `json:"defaultEffect,omitempty"`
	MaxSpendUsd             *float64 `json:"maxSpendUsd,omitempty"`
	DeniedTools             []string `json:"deniedTools,omitempty"`
	AllowedTools            []string `json:"allowedTools,omitempty"`
	ApprovalRequiredTools   []string `json:"approvalRequiredTools,omitempty"`
	DeniedResourcePrefixes  []string `json:"deniedResourcePrefixes,omitempty"`
	AllowedResourcePrefixes []string `json:"allowedResourcePrefixes,omitempty"`
}

// GovernPolicyInvocation captures the evaluated tool call inputs for deterministic conformance evaluation.
type GovernPolicyInvocation struct {
	Tool                      string  `json:"tool"`
	Resource                  string  `json:"resource,omitempty"`
	SpendUsd                  float64 `json:"spendUsd,omitempty"`
	CumulativeSpendUsd        float64 `json:"cumulativeSpendUsd,omitempty"`
	KillSwitchActive          bool    `json:"killSwitchActive,omitempty"`
	HasVerifiedReceipt        bool    `json:"hasVerifiedReceipt,omitempty"`
	ReceiptApproved           bool    `json:"receiptApproved,omitempty"`
	ReceiptTermsDigestMatches bool    `json:"receiptTermsDigestMatches,omitempty"`
}

// GovernPolicyDecision is the deterministic result of evaluating GovernPolicy.
type GovernPolicyDecision struct {
	Allowed           bool   `json:"allowed"`
	Code              string `json:"code"`
	RequiresApproval  bool   `json:"requiresApproval"`
	Reason            string `json:"reason"`
	MediationBoundary string `json:"mediationBoundary"`
}

// spendToMicroUsd rounds any positive fractional sub-micro-USD spend UP (>= 1 micro-USD) to prevent salami slicing.
func spendToMicroUsd(v float64) (int64, bool) {
	if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 || v > maxSafeUsd {
		return 0, false
	}
	if v == 0 {
		return 0, true
	}
	scaled := v * microUsdScale
	nearest := math.Floor(scaled + 0.5)
	if nearest > 0 && math.Abs(scaled-nearest) <= 1e-6 {
		return int64(nearest), true
	}
	ceiled := int64(math.Ceil(scaled))
	if ceiled < 1 {
		ceiled = 1
	}
	return ceiled, true
}

// capToMicroUsd rounds fractional sub-micro-USD caps DOWN so caps never loosen.
func capToMicroUsd(v float64) (int64, bool) {
	if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 || v > maxSafeUsd {
		return 0, false
	}
	if v == 0 {
		return 0, true
	}
	scaled := v * microUsdScale
	nearest := math.Floor(scaled + 0.5)
	if math.Abs(scaled-nearest) <= 1e-6 {
		return int64(nearest), true
	}
	return int64(math.Floor(scaled)), true
}

func cloneStrings(src []string) []string {
	if len(src) == 0 {
		return nil
	}
	out := make([]string, len(src))
	copy(out, src)
	return out
}

func cloneGovernPolicy(src GovernPolicy) GovernPolicy {
	var maxCopy *float64
	if src.MaxSpendUsd != nil {
		v := *src.MaxSpendUsd
		maxCopy = &v
	} else {
		zero := 0.0
		maxCopy = &zero
	}
	def := src.DefaultEffect
	if def == "" {
		def = "deny"
	}
	return GovernPolicy{
		SchemaVersion:           GovernPolicySchemaVersion,
		DefaultEffect:           def,
		MaxSpendUsd:             maxCopy,
		DeniedTools:             cloneStrings(src.DeniedTools),
		AllowedTools:            cloneStrings(src.AllowedTools),
		ApprovalRequiredTools:   cloneStrings(src.ApprovalRequiredTools),
		DeniedResourcePrefixes:  cloneStrings(src.DeniedResourcePrefixes),
		AllowedResourcePrefixes: cloneStrings(src.AllowedResourcePrefixes),
	}
}

func matchesGovernPattern(value, pattern string) bool {
	p := strings.TrimSpace(pattern)
	if p == "" {
		return false
	}
	if p == "*" {
		return true
	}
	if strings.HasSuffix(p, "*") {
		return strings.HasPrefix(value, strings.TrimSuffix(p, "*"))
	}
	return value == p
}

func matchesAnyGovernPattern(value string, patterns []string) bool {
	for _, p := range patterns {
		if matchesGovernPattern(value, p) {
			return true
		}
	}
	return false
}

func matchesAnyGovernPrefix(value string, prefixes []string) bool {
	for _, pref := range prefixes {
		p := strings.TrimSpace(pref)
		if p != "" && strings.HasPrefix(value, p) {
			return true
		}
	}
	return false
}

// EvaluateGovernPolicy evaluates agent-os-govern-policy/v1 identically across TS, Python, Go, and Rust.
// Enforces Browse-Only $0 when MaxSpendUsd is omitted, validates policy & numeric invariants fail-closed,
// and performs exact integer micro-USD arithmetic.
func EvaluateGovernPolicy(policy GovernPolicy, inv GovernPolicyInvocation) GovernPolicyDecision {
	deny := func(code, reason string, reqApproval bool) GovernPolicyDecision {
		return GovernPolicyDecision{
			Allowed:           false,
			Code:              code,
			RequiresApproval:  reqApproval,
			Reason:            reason,
			MediationBoundary: GovernMediationBoundary,
		}
	}
	allow := func(code, reason string, reqApproval bool) GovernPolicyDecision {
		return GovernPolicyDecision{
			Allowed:           true,
			Code:              code,
			RequiresApproval:  reqApproval,
			Reason:            reason,
			MediationBoundary: GovernMediationBoundary,
		}
	}

	effDefault := policy.DefaultEffect
	if effDefault == "" {
		effDefault = "deny"
	}
	if effDefault != "deny" && effDefault != "allow" {
		return deny("INVALID_POLICY", fmt.Sprintf("Invalid defaultEffect %q; must be \"deny\" or \"allow\".", policy.DefaultEffect), false)
	}

	var capMicros int64
	if policy.MaxSpendUsd != nil {
		c, ok := capToMicroUsd(*policy.MaxSpendUsd)
		if !ok {
			return deny("INVALID_POLICY", fmt.Sprintf("Invalid maxSpendUsd (%v); must be finite in [0, %.0f].", *policy.MaxSpendUsd, maxSafeUsd), false)
		}
		capMicros = c
	}

	tool := strings.TrimSpace(inv.Tool)
	if tool == "" {
		return deny("INVALID_INVOCATION", "Invocation tool name must be non-empty.", false)
	}
	resource := strings.TrimSpace(inv.Resource)

	if inv.KillSwitchActive {
		return deny("KILL_SWITCH_ACTIVE", fmt.Sprintf("Kill switch is active; blocked %q.", tool), false)
	}
	spendMicros, okSpend := spendToMicroUsd(inv.SpendUsd)
	if !okSpend {
		return deny("INVALID_SPEND_AMOUNT", fmt.Sprintf("Spend amount must be finite in [0, %.0f] (got %v).", maxSafeUsd, inv.SpendUsd), false)
	}
	cumMicros, okCum := spendToMicroUsd(inv.CumulativeSpendUsd)
	if !okCum {
		return deny("INVALID_SPEND_AMOUNT", fmt.Sprintf("Cumulative spend must be finite in [0, %.0f] (got %v).", maxSafeUsd, inv.CumulativeSpendUsd), false)
	}
	if cumMicros+spendMicros > capMicros {
		return deny(
			"SPEND_CAP_EXCEEDED",
			fmt.Sprintf("Projected spend %.4f exceeds cap %.2f.", float64(cumMicros+spendMicros)/microUsdScale, float64(capMicros)/microUsdScale),
			false,
		)
	}

	if matchesAnyGovernPattern(tool, policy.DeniedTools) {
		return deny("TOOL_DENIED", fmt.Sprintf("Tool %q is explicitly denied by policy.", tool), false)
	}
	if resource != "" && matchesAnyGovernPrefix(resource, policy.DeniedResourcePrefixes) {
		return deny("RESOURCE_DENIED", fmt.Sprintf("Resource %q matches a denied prefix.", resource), false)
	}
	if len(policy.AllowedResourcePrefixes) > 0 {
		if resource == "" || !matchesAnyGovernPrefix(resource, policy.AllowedResourcePrefixes) {
			return deny("RESOURCE_NOT_ALLOWED", fmt.Sprintf("Resource %q is outside allowedResourcePrefixes.", resource), false)
		}
	}
	hasAllowList := len(policy.AllowedTools) > 0
	toolAllowed := false
	if hasAllowList {
		toolAllowed = matchesAnyGovernPattern(tool, policy.AllowedTools)
		if !toolAllowed {
			return deny("TOOL_NOT_ALLOWED", fmt.Sprintf("Tool %q is not in allowedTools.", tool), false)
		}
	}
	if matchesAnyGovernPattern(tool, policy.ApprovalRequiredTools) {
		if inv.HasVerifiedReceipt {
			if !inv.ReceiptApproved {
				return deny("DECISION_DENIED", fmt.Sprintf("DecisionReceipt denied %q.", tool), true)
			}
			if !inv.ReceiptTermsDigestMatches {
				return deny("TERMS_DIGEST_MISMATCH", fmt.Sprintf("DecisionReceipt terms_digest mismatch for %q.", tool), true)
			}
			return allow("ALLOWED_WITH_RECEIPT", fmt.Sprintf("Approved by verified DecisionReceipt for %q.", tool), true)
		}
		return deny("APPROVAL_REQUIRED", fmt.Sprintf("Tool %q requires a verified DecisionReceipt.", tool), true)
	}
	if toolAllowed {
		return allow("ALLOWED_BY_POLICY", fmt.Sprintf("Tool %q permitted by allowlist.", tool), false)
	}
	if effDefault == "allow" {
		return allow("ALLOWED_BY_DEFAULT", fmt.Sprintf("Tool %q permitted by defaultEffect=allow.", tool), false)
	}
	return deny("DEFAULT_DENY", fmt.Sprintf("Tool %q denied by fail-closed defaultEffect=deny.", tool), false)
}

// GovernBudgetLedger provides atomic mutex-protected micro-USD budget accounting (per-handle or shared),
// single-use receipt replay tracking, and synchronized kill-switch revocation.
type GovernBudgetLedger struct {
	operationHolds     map[string]operationHold
	heldMicros         int64
	mu                 sync.Mutex
	Scope              string
	capMicros          int64
	spentMicros        int64
	reservedMicros     int64
	revoked            bool
	usedReceiptDigests map[string]bool
}

// NewGovernBudgetLedger creates a thread-safe micro-USD budget ledger ("handle" or "shared").
func NewGovernBudgetLedger(maxSpendUsd float64, scope string) (*GovernBudgetLedger, error) {
	capMicros, ok := capToMicroUsd(maxSpendUsd)
	if !ok {
		return nil, fmt.Errorf("INVALID_POLICY: maxSpendUsd must be finite in [0, %.0f] (got %v)", maxSafeUsd, maxSpendUsd)
	}
	sc := "shared"
	if scope == "handle" {
		sc = "handle"
	}
	return &GovernBudgetLedger{
		operationHolds:     make(map[string]operationHold),
		Scope:              sc,
		capMicros:          capMicros,
		usedReceiptDigests: make(map[string]bool),
	}, nil
}

// Revoke trips the ledger kill switch atomically.
func (l *GovernBudgetLedger) Revoke() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.revoked = true
}

// SpentUsd returns settled USD spend.
func (l *GovernBudgetLedger) SpentUsd() float64 {
	l.mu.Lock()
	defer l.mu.Unlock()
	return float64(l.spentMicros) / microUsdScale
}

func (l *GovernBudgetLedger) settle(reservationMicros int64) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.reservedMicros >= reservationMicros {
		l.reservedMicros -= reservationMicros
	} else {
		l.reservedMicros = 0
	}
	l.spentMicros += reservationMicros
}

func (l *GovernBudgetLedger) rollback(reservationMicros int64) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.reservedMicros >= reservationMicros {
		l.reservedMicros -= reservationMicros
	} else {
		l.reservedMicros = 0
	}
}

type operationHold struct {
	micros int64
	state  string
}

// ReserveOperation holds micro-USD against the same cap as synchronous tool calls.
// Operation IDs are single-use for the life of this in-memory ledger.
func (l *GovernBudgetLedger) ReserveOperation(id string, micros int64) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	id = strings.TrimSpace(id)
	if id == "" || micros <= 0 {
		return fmt.Errorf("INVALID_INPUT")
	}
	if l.revoked {
		return fmt.Errorf("KILL_SWITCH_ACTIVE")
	}
	if hold, exists := l.operationHolds[id]; exists {
		if hold.state == "unknown" {
			return fmt.Errorf("RECONCILIATION_REQUIRED")
		}
		return fmt.Errorf("DUPLICATE_OPERATION_ID")
	}
	if micros > l.capMicros-l.spentMicros-l.reservedMicros-l.heldMicros {
		return fmt.Errorf("budget_exceeded")
	}
	l.heldMicros += micros
	l.operationHolds[id] = operationHold{micros, "reserved"}
	return nil
}

// ResolveOperation records settlement, a lost acknowledgement, or its confirmed resolution.
func (l *GovernBudgetLedger) ResolveOperation(id, action string) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	id = strings.TrimSpace(id)
	hold, ok := l.operationHolds[id]
	if !ok {
		return fmt.Errorf("RESERVATION_NOT_FOUND")
	}
	if hold.state == "settled" {
		return fmt.Errorf("ALREADY_SETTLED")
	}
	switch {
	case action == "mark_unknown" && hold.state == "reserved":
		hold.state = "unknown"
	case action == "settle" && hold.state == "reserved", action == "reconcile_settled" && hold.state == "unknown":
		hold.state = "settled"
		l.heldMicros -= hold.micros
		l.spentMicros += hold.micros
	case action == "reconcile_released" && hold.state == "unknown":
		hold.state = "released"
		l.heldMicros -= hold.micros
	default:
		return fmt.Errorf("INVALID_TRANSITION")
	}
	l.operationHolds[id] = hold
	return nil
}

// GovernWrapperOptions configures cryptographic verification, shared budgets, revocation, and remote approval.
type GovernWrapperOptions struct {
	ScopeID               string
	TrustedPublicKeys     []string
	RevokedSigners        map[string]bool
	MaxReceiptAge         time.Duration
	AllowReceiptReplay    bool
	BudgetLedger          *GovernBudgetLedger
	RollbackBudgetOnError bool
	ApprovalServerURL     string
	ApprovalServerHeaders map[string]string
	NowFn                 func() time.Time
}

// GovernCallOptions configures per-call resource, spend, and real signed DecisionReceipt (no synthetic booleans!).
type GovernCallOptions struct {
	Resource        string
	SpendUsd        float64
	DecisionReceipt *DecisionReceipt
}

// GovernedTool wraps any Go function with 2-line drop-in fail-closed policy enforcement,
// atomic concurrency-safe budget reservation, real Ed25519 receipt verification, and kill-switch revocation.
type GovernedTool[TArgs any, TResult any] struct {
	mu                 sync.Mutex
	toolName           string
	policy             GovernPolicy
	fn                 func(TArgs) (TResult, error)
	revoked            bool
	ledger             *GovernBudgetLedger
	scopeID            string
	trustedPublicKeys  []string
	revokedSigners     map[string]bool
	maxReceiptAge      time.Duration
	allowReceiptReplay bool
	rollbackOnError    bool
	approvalServerURL  string
	approvalHeaders    map[string]string
	nowFn              func() time.Time
}

// Govern creates a 2-line drop-in governed wrapper around a Go tool function with fail-closed defaults.
func Govern[TArgs any, TResult any](toolName string, policy GovernPolicy, fn func(TArgs) (TResult, error)) *GovernedTool[TArgs, TResult] {
	return GovernWithOptions(toolName, policy, fn, GovernWrapperOptions{})
}

// GovernWithOptions creates a governed Go tool wrapper with trusted signer keys, shared budgets, and expiry/replay policy.
func GovernWithOptions[TArgs any, TResult any](
	toolName string,
	policy GovernPolicy,
	fn func(TArgs) (TResult, error),
	opts GovernWrapperOptions,
) *GovernedTool[TArgs, TResult] {
	frozen := cloneGovernPolicy(policy)
	ledger := opts.BudgetLedger
	if ledger == nil {
		var err error
		capVal := 0.0
		if frozen.MaxSpendUsd != nil {
			if _, ok := capToMicroUsd(*frozen.MaxSpendUsd); ok {
				capVal = *frozen.MaxSpendUsd
			}
		}
		ledger, err = NewGovernBudgetLedger(capVal, "handle")
		if err != nil || ledger == nil {
			ledger, _ = NewGovernBudgetLedger(0, "handle")
		}
	}
	revCopy := make(map[string]bool, len(opts.RevokedSigners))
	for k, v := range opts.RevokedSigners {
		if v {
			revCopy[k] = true
		}
	}
	hdrCopy := make(map[string]string, len(opts.ApprovalServerHeaders))
	for k, v := range opts.ApprovalServerHeaders {
		hdrCopy[k] = v
	}
	maxAge := opts.MaxReceiptAge
	if maxAge <= 0 {
		maxAge = GovernDefaultReceiptMaxAge
	}
	nowFn := opts.NowFn
	if nowFn == nil {
		nowFn = time.Now
	}
	return &GovernedTool[TArgs, TResult]{
		toolName:           strings.TrimSpace(toolName),
		policy:             frozen,
		fn:                 fn,
		ledger:             ledger,
		scopeID:            strings.TrimSpace(opts.ScopeID),
		trustedPublicKeys:  cloneStrings(opts.TrustedPublicKeys),
		revokedSigners:     revCopy,
		maxReceiptAge:      maxAge,
		allowReceiptReplay: opts.AllowReceiptReplay,
		rollbackOnError:    opts.RollbackBudgetOnError,
		approvalServerURL:  strings.TrimSpace(opts.ApprovalServerURL),
		approvalHeaders:    hdrCopy,
		nowFn:              nowFn,
	}
}

// Revoke trips the kill switch for this wrapped tool handle (and its isolated ledger if handle-scoped).
// Consistent lock ordering: g.mu -> g.ledger.mu prevents shared-ledger TOCTOU races with Call().
func (g *GovernedTool[TArgs, TResult]) Revoke() {
	g.mu.Lock()
	g.revoked = true
	if g.ledger.Scope == "handle" {
		g.ledger.Revoke()
	}
	g.mu.Unlock()
}

// MediationBoundary returns the truthful mediation boundary disclosure.
func (g *GovernedTool[TArgs, TResult]) MediationBoundary() string {
	return GovernMediationBoundary
}

// SpentUsd returns settled USD spend tracked by this handle's budget ledger.
func (g *GovernedTool[TArgs, TResult]) SpentUsd() float64 {
	return g.ledger.SpentUsd()
}

func isTrustedApprovalURL(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || u.User != nil {
		return false
	}
	if u.Scheme == "https" {
		return true
	}
	if u.Scheme == "http" {
		h := strings.ToLower(u.Hostname())
		return h == "127.0.0.1" || h == "localhost" || h == "::1"
	}
	return false
}

func (g *GovernedTool[TArgs, TResult]) verifyRealReceipt(receipt *DecisionReceipt, termsDigest string) (approved bool, termsMatch bool, receiptDigest string, failCode string, failReason string) {
	if len(g.trustedPublicKeys) == 0 {
		return false, false, "", "NO_TRUSTED_SIGNERS_CONFIGURED", "No TrustedPublicKeys configured for receipt verification."
	}
	if g.scopeID != "" && receipt.Payload.LobbyID != g.scopeID {
		return false, false, "", "TERMS_DIGEST_MISMATCH", fmt.Sprintf("Receipt lobby_id %q does not match ScopeID %q.", receipt.Payload.LobbyID, g.scopeID)
	}
	if g.revokedSigners[receipt.Signer.ID] || (receipt.Signer.PublicKey != "" && g.revokedSigners[receipt.Signer.PublicKey]) {
		return false, false, "", "SIGNER_REVOKED", fmt.Sprintf("Receipt signer %q has been revoked.", receipt.Signer.ID)
	}
	decidedAt, err := time.Parse(time.RFC3339Nano, receipt.Payload.DecidedAt)
	if err != nil {
		decidedAt, err = time.Parse(time.RFC3339, receipt.Payload.DecidedAt)
	}
	now := g.nowFn().UTC()
	if err != nil || decidedAt.After(now.Add(GovernReceiptClockSkew)) || now.Sub(decidedAt) > g.maxReceiptAge {
		return false, false, "", "RECEIPT_EXPIRED", "DecisionReceipt decided_at is missing, in the future, or expired."
	}
	if err := VerifyDecisionReceiptEd25519WithTrustedKeys(*receipt, "", g.trustedPublicKeys); err != nil {
		msg := err.Error()
		code := "APPROVAL_REQUIRED"
		if strings.Contains(msg, "UNTRUSTED_RECEIPT_SIGNER") {
			code = "UNTRUSTED_RECEIPT_SIGNER"
		} else if strings.Contains(msg, "NO_TRUSTED_SIGNERS_CONFIGURED") {
			code = "NO_TRUSTED_SIGNERS_CONFIGURED"
		}
		return false, false, "", code, msg
	}
	termsMatch = strings.EqualFold(receipt.Payload.TermsDigest, termsDigest)
	approved = receipt.Payload.Decision == "approved"
	return approved, termsMatch, strings.ToLower(receipt.PayloadDigest), "", ""
}

// Call evaluates the authoritative policy, verifies any real signed DecisionReceipt, atomically
// reserves spend + replay under one consistent lock order (g.mu -> g.ledger.mu, fixing concurrent
// cap/revocation races), and invokes the underlying Go function only when permitted.
func (g *GovernedTool[TArgs, TResult]) Call(args TArgs, opts GovernCallOptions) (TResult, GovernPolicyDecision, error) {
	var zero TResult
	res := strings.TrimSpace(opts.Resource)
	if res == "" {
		res = "tool:" + g.toolName
	}

	// GV-01: enforce kill switch BEFORE any outbound approval HTTP call, terms digest, or receipt verification!
	g.mu.Lock()
	g.ledger.mu.Lock()
	revokedEarly := g.revoked || g.ledger.revoked
	g.ledger.mu.Unlock()
	g.mu.Unlock()
	if revokedEarly {
		dec := GovernPolicyDecision{Allowed: false, Code: "KILL_SWITCH_ACTIVE", Reason: fmt.Sprintf("Kill switch is active; blocked %q.", g.toolName), MediationBoundary: GovernMediationBoundary}
		return zero, dec, fmt.Errorf("%s: %s", dec.Code, dec.Reason)
	}

	// Validate SpendUsd BEFORE ComputeTermsDigest (which rejects NaN/Inf in json.Marshal as INVALID_INVOCATION)
	if _, ok := spendToMicroUsd(opts.SpendUsd); !ok {
		dec := GovernPolicyDecision{Allowed: false, Code: "INVALID_SPEND_AMOUNT", Reason: fmt.Sprintf("Spend amount must be finite in [0, %.0f] (got %v).", maxSafeUsd, opts.SpendUsd), MediationBoundary: GovernMediationBoundary}
		return zero, dec, fmt.Errorf("%s: %s", dec.Code, dec.Reason)
	}

	termsMap := map[string]any{
		"tool":     g.toolName,
		"resource": res,
		"spendUsd": opts.SpendUsd,
		"args":     args,
	}
	if g.scopeID != "" {
		termsMap["scopeId"] = g.scopeID
	}
	termsDigest, err := ComputeTermsDigest(TermsDigestRequest{
		Title:    "Invoke " + g.toolName,
		Category: "govern_tool",
		Terms:    termsMap,
	})
	if err != nil {
		dec := GovernPolicyDecision{Allowed: false, Code: "INVALID_INVOCATION", Reason: err.Error(), MediationBoundary: GovernMediationBoundary}
		return zero, dec, err
	}

	candidate := opts.DecisionReceipt
	if candidate == nil && g.approvalServerURL != "" && matchesAnyGovernPattern(g.toolName, g.policy.ApprovalRequiredTools) {
		if !isTrustedApprovalURL(g.approvalServerURL) {
			dec := GovernPolicyDecision{Allowed: false, Code: "REMOTE_APPROVAL_UNVERIFIED", RequiresApproval: true, Reason: "ApprovalServerURL must use https: or loopback http://127.0.0.1.", MediationBoundary: GovernMediationBoundary}
			return zero, dec, fmt.Errorf("%s: %s", dec.Code, dec.Reason)
		}
		reqPayload := map[string]any{"tool": g.toolName, "resource": res, "spendUsd": opts.SpendUsd, "termsDigest": termsDigest}
		if g.scopeID != "" {
			reqPayload["scopeId"] = g.scopeID
		}
		reqBody, _ := json.Marshal(reqPayload)
		httpReq, err := http.NewRequest("POST", strings.TrimRight(g.approvalServerURL, "/")+"/api/govern/check", bytes.NewReader(reqBody))
		if err != nil {
			dec := GovernPolicyDecision{Allowed: false, Code: "REMOTE_APPROVAL_UNVERIFIED", RequiresApproval: true, Reason: err.Error(), MediationBoundary: GovernMediationBoundary}
			return zero, dec, err
		}
		httpReq.Header.Set("Content-Type", "application/json")
		for k, v := range g.approvalHeaders {
			httpReq.Header.Set(k, v)
		}
		client := &http.Client{
			Timeout: 5 * time.Second,
			CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
				return fmt.Errorf("REMOTE_APPROVAL_UNVERIFIED: HTTP redirects are refused")
			},
		}
		resp, err := client.Do(httpReq)
		if err != nil || resp.StatusCode < 200 || resp.StatusCode >= 300 {
			if resp != nil {
				resp.Body.Close()
			}
			dec := GovernPolicyDecision{Allowed: false, Code: "REMOTE_APPROVAL_UNVERIFIED", RequiresApproval: true, Reason: "Remote approval server unreachable, redirected, or rejected request.", MediationBoundary: GovernMediationBoundary}
			return zero, dec, fmt.Errorf("%s: %s", dec.Code, dec.Reason)
		}
		var env struct {
			DecisionReceipt *DecisionReceipt `json:"decisionReceipt"`
			SnakeReceipt    *DecisionReceipt `json:"decision_receipt"`
		}
		decErr := json.NewDecoder(resp.Body).Decode(&env)
		resp.Body.Close()
		returned := env.DecisionReceipt
		if returned == nil {
			returned = env.SnakeReceipt
		}
		if decErr != nil || returned == nil {
			dec := GovernPolicyDecision{Allowed: false, Code: "REMOTE_APPROVAL_UNVERIFIED", RequiresApproval: true, Reason: "Remote approval server did not return a signed DecisionReceipt.", MediationBoundary: GovernMediationBoundary}
			return zero, dec, fmt.Errorf("%s: %s", dec.Code, dec.Reason)
		}
		candidate = returned
	}

	hasVerified := false
	recApproved := false
	recTermsMatch := false
	recDigest := ""
	if candidate != nil {
		var failCode, failReason string
		recApproved, recTermsMatch, recDigest, failCode, failReason = g.verifyRealReceipt(candidate, termsDigest)
		if failCode != "" {
			dec := GovernPolicyDecision{Allowed: false, Code: failCode, RequiresApproval: true, Reason: failReason, MediationBoundary: GovernMediationBoundary}
			return zero, dec, fmt.Errorf("%s: %s", dec.Code, dec.Reason)
		}
		hasVerified = true
	}

	// Single atomic critical section holding g.mu -> g.ledger.mu across revoke + replay + policy + micro-USD reservation!
	g.mu.Lock()
	g.ledger.mu.Lock()
	if g.revoked || g.ledger.revoked {
		g.ledger.mu.Unlock()
		g.mu.Unlock()
		dec := GovernPolicyDecision{Allowed: false, Code: "KILL_SWITCH_ACTIVE", Reason: fmt.Sprintf("Kill switch is active; blocked %q.", g.toolName), MediationBoundary: GovernMediationBoundary}
		return zero, dec, fmt.Errorf("%s: %s", dec.Code, dec.Reason)
	}
	if recDigest != "" && !g.allowReceiptReplay && g.ledger.usedReceiptDigests[recDigest] {
		g.ledger.mu.Unlock()
		g.mu.Unlock()
		dec := GovernPolicyDecision{Allowed: false, Code: "RECEIPT_REPLAYED", RequiresApproval: true, Reason: "DecisionReceipt has already been consumed.", MediationBoundary: GovernMediationBoundary}
		return zero, dec, fmt.Errorf("%s: %s", dec.Code, dec.Reason)
	}
	committedUsd := float64(g.ledger.spentMicros+g.ledger.heldMicros+g.ledger.reservedMicros) / microUsdScale
	decision := EvaluateGovernPolicy(g.policy, GovernPolicyInvocation{
		Tool:                      g.toolName,
		Resource:                  res,
		SpendUsd:                  opts.SpendUsd,
		CumulativeSpendUsd:        committedUsd,
		KillSwitchActive:          false,
		HasVerifiedReceipt:        hasVerified,
		ReceiptApproved:           recApproved,
		ReceiptTermsDigestMatches: recTermsMatch,
	})
	if !decision.Allowed {
		g.ledger.mu.Unlock()
		g.mu.Unlock()
		return zero, decision, fmt.Errorf("%s: %s", decision.Code, decision.Reason)
	}
	spendMicros, ok := spendToMicroUsd(opts.SpendUsd)
	if !ok || g.ledger.spentMicros+g.ledger.heldMicros+g.ledger.reservedMicros+spendMicros > g.ledger.capMicros {
		g.ledger.mu.Unlock()
		g.mu.Unlock()
		dec := GovernPolicyDecision{Allowed: false, Code: "SPEND_CAP_EXCEEDED", Reason: "Atomic spend reservation exceeds budget ledger cap.", MediationBoundary: GovernMediationBoundary}
		return zero, dec, fmt.Errorf("%s: %s", dec.Code, dec.Reason)
	}
	if recDigest != "" && !g.allowReceiptReplay {
		g.ledger.usedReceiptDigests[recDigest] = true
	}
	g.ledger.reservedMicros += spendMicros
	g.ledger.mu.Unlock()
	g.mu.Unlock()

	out, err := g.fn(args)
	if err != nil && g.rollbackOnError {
		g.ledger.rollback(spendMicros)
	} else {
		g.ledger.settle(spendMicros)
	}
	return out, decision, err
}
