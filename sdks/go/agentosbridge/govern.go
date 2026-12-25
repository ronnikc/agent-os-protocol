// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

package agentosbridge

import (
	"fmt"
	"math"
	"strings"
	"sync"
)

const (
	GovernPolicySchemaVersion = "agent-os-govern-policy/v1"
	GovernMediationBoundary   = "Mediates wrapped tool calls, MCP traffic, child process OS confinement, and declared approval gates; does not mediate opaque uninstrumented in-memory library internals."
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

// GovernPolicyInvocation captures the evaluated tool call inputs.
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
func EvaluateGovernPolicy(policy GovernPolicy, inv GovernPolicyInvocation) GovernPolicyDecision {
	tool := strings.TrimSpace(inv.Tool)
	resource := strings.TrimSpace(inv.Resource)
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

	if inv.KillSwitchActive {
		return deny("KILL_SWITCH_ACTIVE", fmt.Sprintf("Kill switch is active; blocked %q.", tool), false)
	}
	if math.IsNaN(inv.SpendUsd) || math.IsInf(inv.SpendUsd, 0) || inv.SpendUsd < 0 {
		return deny("INVALID_SPEND_AMOUNT", fmt.Sprintf("Spend amount must be finite and >= 0 (got %v).", inv.SpendUsd), false)
	}
	if policy.MaxSpendUsd != nil && !math.IsNaN(*policy.MaxSpendUsd) && !math.IsInf(*policy.MaxSpendUsd, 0) {
		if inv.CumulativeSpendUsd+inv.SpendUsd > *policy.MaxSpendUsd+1e-9 {
			return deny("SPEND_CAP_EXCEEDED", fmt.Sprintf("Projected spend %.4f exceeds cap %.2f.", inv.CumulativeSpendUsd+inv.SpendUsd, *policy.MaxSpendUsd), false)
		}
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
	if policy.DefaultEffect == "allow" {
		return allow("ALLOWED_BY_DEFAULT", fmt.Sprintf("Tool %q permitted by defaultEffect=allow.", tool), false)
	}
	return deny("DEFAULT_DENY", fmt.Sprintf("Tool %q denied by fail-closed defaultEffect=deny.", tool), false)
}

// GovernedTool wraps any Go function with 2-line drop-in policy enforcement and kill-switch revocation.
type GovernedTool[TArgs any, TResult any] struct {
	mu       sync.Mutex
	toolName string
	policy   GovernPolicy
	fn       func(TArgs) (TResult, error)
	revoked  bool
	spentUsd float64
}

// GovernCallOptions configures per-call resource, spend, and verified receipt flags.
type GovernCallOptions struct {
	Resource                  string
	SpendUsd                  float64
	HasVerifiedReceipt        bool
	ReceiptApproved           bool
	ReceiptTermsDigestMatches bool
}

// Govern creates a 2-line drop-in governed wrapper around a Go tool function.
func Govern[TArgs any, TResult any](toolName string, policy GovernPolicy, fn func(TArgs) (TResult, error)) *GovernedTool[TArgs, TResult] {
	if policy.DefaultEffect == "" {
		policy.DefaultEffect = "deny"
	}
	if policy.MaxSpendUsd == nil {
		zero := 0.0
		policy.MaxSpendUsd = &zero
	}
	return &GovernedTool[TArgs, TResult]{
		toolName: strings.TrimSpace(toolName),
		policy:   policy,
		fn:       fn,
	}
}

// Revoke trips the kill switch for this wrapped tool handle.
func (g *GovernedTool[TArgs, TResult]) Revoke() {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.revoked = true
}

// MediationBoundary returns the truthful mediation boundary disclosure.
func (g *GovernedTool[TArgs, TResult]) MediationBoundary() string {
	return GovernMediationBoundary
}

// Call evaluates the authoritative policy before invoking the underlying Go function.
func (g *GovernedTool[TArgs, TResult]) Call(args TArgs, opts GovernCallOptions) (TResult, GovernPolicyDecision, error) {
	g.mu.Lock()
	revoked := g.revoked
	spent := g.spentUsd
	g.mu.Unlock()

	res := opts.Resource
	if res == "" {
		res = "tool:" + g.toolName
	}
	decision := EvaluateGovernPolicy(g.policy, GovernPolicyInvocation{
		Tool:                      g.toolName,
		Resource:                  res,
		SpendUsd:                  opts.SpendUsd,
		CumulativeSpendUsd:        spent,
		KillSwitchActive:          revoked,
		HasVerifiedReceipt:        opts.HasVerifiedReceipt,
		ReceiptApproved:           opts.ReceiptApproved,
		ReceiptTermsDigestMatches: opts.ReceiptTermsDigestMatches,
	})
	var zero TResult
	if !decision.Allowed {
		return zero, decision, fmt.Errorf("%s: %s", decision.Code, decision.Reason)
	}
	g.mu.Lock()
	g.spentUsd += opts.SpendUsd
	g.mu.Unlock()
	out, err := g.fn(args)
	return out, decision, err
}
