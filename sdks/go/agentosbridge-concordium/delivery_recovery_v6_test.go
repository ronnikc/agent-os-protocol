// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

package agentosbridgeconcordium

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"testing"
)

const (
	v6RequestBindingPrefix = "agent-os-x402-request-binding-v6:"
	v6ProfileDigestPrefix  = "agent-os-x402-profile-v6:"
	v6PolicyDigestPrefix   = "agent-os-x402-policy-v6:"
)

func readUtf8LfGo(t *testing.T, relParts ...string) string {
	t.Helper()
	p := filepath.Join(relParts...)
	raw, err := os.ReadFile(p)
	if err != nil {
		t.Fatalf("failed to read %s: %v", p, err)
	}
	return strings.ReplaceAll(string(raw), "\r\n", "\n")
}

func sha256HexBytesGo(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

func canonicalJsonV6Go(v any) (string, error) {
	switch x := v.(type) {
	case nil:
		return "null", nil
	case bool:
		if x {
			return "true", nil
		}
		return "false", nil
	case float64:
		if x == float64(int64(x)) {
			return strconv.FormatInt(int64(x), 10), nil
		}
		return strconv.FormatFloat(x, 'f', -1, 64), nil
	case int:
		return strconv.Itoa(x), nil
	case string:
		var b strings.Builder
		b.WriteByte('"')
		for _, r := range x {
			switch r {
			case '"':
				b.WriteString(`\"`)
			case '\\':
				b.WriteString(`\\`)
			case '\b':
				b.WriteString(`\b`)
			case '\f':
				b.WriteString(`\f`)
			case '\n':
				b.WriteString(`\n`)
			case '\r':
				b.WriteString(`\r`)
			case '\t':
				b.WriteString(`\t`)
			default:
				if r < 0x20 {
					fmt.Fprintf(&b, `\u%04x`, r)
				} else {
					b.WriteRune(r)
				}
			}
		}
		b.WriteByte('"')
		return b.String(), nil
	case []any:
		parts := make([]string, len(x))
		for i, item := range x {
			s, err := canonicalJsonV6Go(item)
			if err != nil {
				return "", err
			}
			parts[i] = s
		}
		return "[" + strings.Join(parts, ",") + "]", nil
	case map[string]any:
		keys := make([]string, 0, len(x))
		for k := range x {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		parts := make([]string, len(keys))
		for i, k := range keys {
			ks, _ := canonicalJsonV6Go(k)
			vs, err := canonicalJsonV6Go(x[k])
			if err != nil {
				return "", err
			}
			parts[i] = ks + ":" + vs
		}
		return "{" + strings.Join(parts, ",") + "}", nil
	default:
		return "", fmt.Errorf("unsupported canonical JSON type %T", v)
	}
}

func encodeURIComponentGo(s string) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		isUnreserved := (c >= 'A' && c <= 'Z') ||
			(c >= 'a' && c <= 'z') ||
			(c >= '0' && c <= '9') ||
			c == '-' || c == '_' || c == '.' || c == '!' || c == '~' || c == '*' || c == '\'' || c == '(' || c == ')'
		if isUnreserved {
			b.WriteByte(c)
		} else {
			fmt.Fprintf(&b, "%%%02X", c)
		}
	}
	return b.String()
}

func normalizePathV6Go(raw string) string {
	p := raw
	if p == "" {
		p = "/"
	}
	for strings.Contains(p, "//") {
		p = strings.ReplaceAll(p, "//", "/")
	}
	if !strings.HasPrefix(p, "/") {
		p = "/" + p
	}
	if len(p) > 1 && strings.HasSuffix(p, "/") {
		p = strings.TrimSuffix(p, "/")
	}
	return p
}

func normalizeQueryV6Go(raw string) (string, error) {
	trimmed := strings.TrimPrefix(raw, "?")
	if trimmed == "" {
		return "", nil
	}
	parts := strings.Split(trimmed, "&")
	type kv struct{ k, v string }
	pairs := make([]kv, 0, len(parts))
	for _, part := range parts {
		if part == "" {
			continue
		}
		idx := strings.IndexByte(part, '=')
		var rk, rv string
		if idx >= 0 {
			rk = part[:idx]
			rv = part[idx+1:]
		} else {
			rk = part
			rv = ""
		}
		dk, err := url.QueryUnescape(rk)
		if err != nil {
			return "", err
		}
		dv, err := url.QueryUnescape(rv)
		if err != nil {
			return "", err
		}
		pairs = append(pairs, kv{k: dk, v: dv})
	}
	sort.Slice(pairs, func(i, j int) bool {
		if pairs[i].k != pairs[j].k {
			return pairs[i].k < pairs[j].k
		}
		return pairs[i].v < pairs[j].v
	})
	encoded := make([]string, len(pairs))
	for i, p := range pairs {
		encoded[i] = encodeURIComponentGo(p.k) + "=" + encodeURIComponentGo(p.v)
	}
	return strings.Join(encoded, "&"), nil
}

type v6RequestBindingInput struct {
	MerchantScope  string  `json:"merchantScope"`
	TenantScope    string  `json:"tenantScope"`
	OperationID    string  `json:"operationId"`
	SettlementStep string  `json:"settlementStep"`
	Method         string  `json:"method"`
	Path           string  `json:"path"`
	Query          string  `json:"query"`
	RawBodyUTF8    string  `json:"rawBodyUtf8"`
	Scheme         string  `json:"scheme"`
	Network        string  `json:"network"`
	Asset          string  `json:"asset"`
	Amount         string  `json:"amount"`
	Payee          string  `json:"payee"`
	SealingKey     *string `json:"sealingKey"`
}

func computeRequestBindingV6Go(in v6RequestBindingInput) (string, string, error) {
	nq, err := normalizeQueryV6Go(in.Query)
	if err != nil {
		return "", "", err
	}
	var sealingVal any = nil
	if in.SealingKey != nil {
		sealingVal = *in.SealingKey
	}
	norm := map[string]any{
		"amount":          in.Amount,
		"asset":           in.Asset,
		"merchantScope":   in.MerchantScope,
		"method":          strings.ToUpper(strings.TrimSpace(in.Method)),
		"network":         in.Network,
		"normalizedPath":  normalizePathV6Go(in.Path),
		"normalizedQuery": nq,
		"operationId":     in.OperationID,
		"payee":           in.Payee,
		"rawBodySha256":   sha256HexBytesGo([]byte(in.RawBodyUTF8)),
		"scheme":          in.Scheme,
		"sealingKey":      sealingVal,
		"settlementStep":  in.SettlementStep,
		"tenantScope":     in.TenantScope,
	}
	cj, err := canonicalJsonV6Go(norm)
	if err != nil {
		return "", "", err
	}
	preimage := v6RequestBindingPrefix + cj
	return preimage, "sha256:" + sha256HexBytesGo([]byte(preimage)), nil
}

func validateProfileDeclarationV6Go(rawProfile map[string]any) error {
	for _, field := range []string{"profileId", "endpoint", "scheme", "paymentFlow", "profileDigest"} {
		v, ok := rawProfile[field].(string)
		if !ok || strings.TrimSpace(v) == "" {
			return fmt.Errorf("UNDECLARED_OR_INVALID_PROFILE: missing %s", field)
		}
	}
	branch, _ := rawProfile["newAuthorizationSameRequestBranch"].(string)
	if branch != "strict-conflict" && branch != "stored-answer" {
		return fmt.Errorf("UNDECLARED_OR_INVALID_PROFILE: invalid branch %q", branch)
	}
	rp, ok := rawProfile["retryPolicy"].(map[string]any)
	if !ok {
		return fmt.Errorf("UNDECLARED_OR_INVALID_PROFILE: missing retryPolicy")
	}
	every, _ := rp["retryEverySeconds"].(float64)
	limit, _ := rp["retryLimitSeconds"].(float64)
	if every <= 0 || limit < every {
		return fmt.Errorf("UNDECLARED_OR_INVALID_PROFILE: invalid retryPolicy")
	}
	withoutDigest := make(map[string]any, len(rawProfile)-1)
	for k, v := range rawProfile {
		if k != "profileDigest" {
			withoutDigest[k] = v
		}
	}
	cj, err := canonicalJsonV6Go(withoutDigest)
	if err != nil {
		return err
	}
	want := "sha256:" + sha256HexBytesGo([]byte(v6ProfileDigestPrefix+cj))
	if rawProfile["profileDigest"] != want {
		return fmt.Errorf("UNDECLARED_OR_INVALID_PROFILE: profileDigest mismatch")
	}
	return nil
}

type v6Eip3009Event struct {
	Event         string          `json:"event"`
	Network       string          `json:"network"`
	Token         string          `json:"token"`
	Authorizer    string          `json:"authorizer"`
	Nonce         string          `json:"nonce"`
	TxHash        string          `json:"txHash"`
	TransferTo    string          `json:"transferTo"`
	TransferValue string          `json:"transferValue"`
	BlockNumber   *int64          `json:"blockNumber"`
	BlockTimeSec  *int64          `json:"blockTimeSec"`
	Finalized     json.RawMessage `json:"finalized"`
}

type v6Eip3009Authorization struct {
	Network        string `json:"network"`
	Token          string `json:"token"`
	From           string `json:"from"`
	To             string `json:"to"`
	Value          string `json:"value"`
	Nonce          string `json:"nonce"`
	ValidAfterSec  *int64 `json:"validAfterSec"`
	ValidBeforeSec *int64 `json:"validBeforeSec"`
}

type v6Eip3009Fixture struct {
	ID         string `json:"id"`
	CaseID     string `json:"caseId"`
	Subcase    string `json:"subcase"`
	ChainClock struct {
		ObservedBlockHeight *int64 `json:"observedBlockHeight"`
		BlockTimeSec        *int64 `json:"blockTimeSec"`
		Finalized           *bool  `json:"finalized"`
		StaleChainSnapshot  *bool  `json:"staleChainSnapshot"`
	} `json:"chainClock"`
	Authorization v6Eip3009Authorization `json:"authorization"`
	ChainRead     struct {
		AuthorizationState      *bool             `json:"authorizationState"`
		LookupCoveredThroughSec *int64            `json:"lookupCoveredThroughSec"`
		Events                  *[]v6Eip3009Event `json:"events"`
		Finalized               *bool             `json:"finalized"`
		Stale                   *bool             `json:"stale"`
	} `json:"chainRead"`
	ExpectedDecision struct {
		ReservationAction            string  `json:"reservationAction"`
		EligibleForRelease           bool    `json:"eligibleForRelease"`
		SettlementState              string  `json:"settlementState"`
		HTTPStatus                   int     `json:"httpStatus"`
		Error                        *string `json:"error"`
		ForbidRetryAfter             bool    `json:"forbidRetryAfter"`
		ForbidAutoReplacementPayment bool    `json:"forbidAutoReplacementPayment"`
		Outcome                      string  `json:"outcome"`
	} `json:"expectedDecision"`
}

func parseStrictJsonBoolGo(raw json.RawMessage) (bool, bool) {
	s := strings.TrimSpace(string(raw))
	if s == "true" {
		return true, true
	}
	if s == "false" {
		return false, true
	}
	return false, false
}

func cloneEip3009FixtureGo(t *testing.T, fx v6Eip3009Fixture) v6Eip3009Fixture {
	t.Helper()
	b, err := json.Marshal(fx)
	if err != nil {
		t.Fatalf("marshal fixture clone: %v", err)
	}
	var out v6Eip3009Fixture
	if err := json.Unmarshal(b, &out); err != nil {
		t.Fatalf("unmarshal fixture clone: %v", err)
	}
	return out
}

func validateRailPolicyV6Go(rawPolicy map[string]any) error {
	for _, field := range []string{"policyId", "network", "policyDigest"} {
		v, ok := rawPolicy[field].(string)
		if !ok || strings.TrimSpace(v) == "" {
			return fmt.Errorf("INVALID_RAIL_POLICY: missing %s", field)
		}
	}
	ver, ok := rawPolicy["policyVersion"].(float64)
	if !ok || ver <= 0 || ver != float64(int64(ver)) {
		return fmt.Errorf("INVALID_RAIL_POLICY: invalid policyVersion")
	}
	withoutDigest := make(map[string]any, len(rawPolicy)-1)
	for k, v := range rawPolicy {
		if k != "policyDigest" {
			withoutDigest[k] = v
		}
	}
	cj, err := canonicalJsonV6Go(withoutDigest)
	if err != nil {
		return err
	}
	want := "sha256:" + sha256HexBytesGo([]byte(v6PolicyDigestPrefix+cj))
	if rawPolicy["policyDigest"] != want {
		return fmt.Errorf("INVALID_RAIL_POLICY: policyDigest mismatch: got %v want %s", rawPolicy["policyDigest"], want)
	}
	return nil
}

func asInt64MapGo(m map[string]any, key string) (int64, bool) {
	v, ok := m[key]
	if !ok || v == nil {
		return 0, false
	}
	f, ok := v.(float64)
	if !ok || f != float64(int64(f)) {
		return 0, false
	}
	return int64(f), true
}

func asBoolMapGo(m map[string]any, key string) (bool, bool) {
	v, ok := m[key]
	if !ok || v == nil {
		return false, false
	}
	b, ok := v.(bool)
	return b, ok
}

func asStrMapGo(m map[string]any, key string) (string, bool) {
	v, ok := m[key]
	if !ok || v == nil {
		return "", false
	}
	s, ok := v.(string)
	return s, ok
}

type v6Eip3009Decision struct {
	ReservationAction            string
	EligibleForRelease           bool
	SettlementState              string
	HTTPStatus                   int
	Error                        string
	ForbidRetryAfter             bool
	ForbidAutoReplacementPayment bool
	Outcome                      string
}

func retainEip3009Go(state string) v6Eip3009Decision {
	return v6Eip3009Decision{
		ReservationAction:            "retain",
		EligibleForRelease:           false,
		SettlementState:              state,
		HTTPStatus:                   503,
		Error:                        "payment_unresolved",
		ForbidRetryAfter:             true,
		ForbidAutoReplacementPayment: true,
		Outcome:                      "undecided",
	}
}

func verifyReservationAuthorizationAssociationV6Go(bound v6Eip3009Authorization, supplied v6Eip3009Authorization) bool {
	if bound.ValidAfterSec == nil || bound.ValidBeforeSec == nil || supplied.ValidAfterSec == nil || supplied.ValidBeforeSec == nil {
		return false
	}
	return strings.EqualFold(bound.Network, supplied.Network) &&
		strings.EqualFold(bound.Token, supplied.Token) &&
		strings.EqualFold(bound.From, supplied.From) &&
		strings.EqualFold(bound.To, supplied.To) &&
		bound.Value == supplied.Value &&
		strings.EqualFold(bound.Nonce, supplied.Nonce) &&
		*bound.ValidAfterSec == *supplied.ValidAfterSec &&
		*bound.ValidBeforeSec == *supplied.ValidBeforeSec
}

func evaluateEip3009V6Go(fx v6Eip3009Fixture) v6Eip3009Decision {
	// Require explicit authoritative evidence — missing/null/malformed fields NEVER coerce to false or release!
	if fx.ChainClock.ObservedBlockHeight == nil ||
		fx.ChainClock.Finalized == nil || fx.ChainClock.StaleChainSnapshot == nil ||
		fx.ChainRead.Finalized == nil || fx.ChainRead.Stale == nil ||
		fx.ChainRead.AuthorizationState == nil || fx.ChainRead.Events == nil ||
		fx.ChainClock.BlockTimeSec == nil || fx.ChainRead.LookupCoveredThroughSec == nil ||
		fx.Authorization.ValidAfterSec == nil || fx.Authorization.ValidBeforeSec == nil {
		return retainEip3009Go("unresolved_missing_or_malformed_evidence")
	}
	if strings.TrimSpace(fx.Authorization.Network) == "" ||
		strings.TrimSpace(fx.Authorization.Token) == "" ||
		strings.TrimSpace(fx.Authorization.From) == "" ||
		strings.TrimSpace(fx.Authorization.To) == "" ||
		strings.TrimSpace(fx.Authorization.Value) == "" ||
		strings.TrimSpace(fx.Authorization.Nonce) == "" ||
		*fx.ChainClock.ObservedBlockHeight <= 0 ||
		*fx.ChainClock.BlockTimeSec <= 0 ||
		*fx.ChainRead.LookupCoveredThroughSec <= 0 ||
		*fx.Authorization.ValidAfterSec <= 0 ||
		*fx.Authorization.ValidBeforeSec <= *fx.Authorization.ValidAfterSec {
		return retainEip3009Go("unresolved_missing_or_malformed_evidence")
	}

	if !*fx.ChainClock.Finalized || *fx.ChainClock.StaleChainSnapshot || !*fx.ChainRead.Finalized || *fx.ChainRead.Stale {
		return retainEip3009Go("unknown")
	}
	if *fx.ChainRead.LookupCoveredThroughSec > *fx.ChainClock.BlockTimeSec {
		return retainEip3009Go("unresolved_contradictory_state")
	}

	var finalizedTarget []v6Eip3009Event
	for _, ev := range *fx.ChainRead.Events {
		if strings.EqualFold(ev.Network, fx.Authorization.Network) &&
			strings.EqualFold(ev.Token, fx.Authorization.Token) &&
			strings.EqualFold(ev.Authorizer, fx.Authorization.From) &&
			strings.EqualFold(ev.Nonce, fx.Authorization.Nonce) {
			fin, ok := parseStrictJsonBoolGo(ev.Finalized)
			if !ok {
				return retainEip3009Go("unresolved_missing_or_malformed_evidence")
			}
			if fin {
				finalizedTarget = append(finalizedTarget, ev)
			}
		}
	}

	if !*fx.ChainRead.AuthorizationState {
		if len(finalizedTarget) > 0 {
			return retainEip3009Go("unresolved_contradictory_state")
		}
		if *fx.ChainClock.BlockTimeSec > *fx.Authorization.ValidBeforeSec &&
			*fx.ChainRead.LookupCoveredThroughSec >= *fx.Authorization.ValidBeforeSec {
			return v6Eip3009Decision{
				ReservationAction: "eligible_for_release", EligibleForRelease: true, SettlementState: "confirmed_unused_expired",
				HTTPStatus: 402, Error: "authorization_expired_unused", ForbidRetryAfter: true, ForbidAutoReplacementPayment: true, Outcome: "pass",
			}
		}
		return retainEip3009Go("unknown")
	}

	usedCount := 0
	canceledCount := 0
	for _, ev := range finalizedTarget {
		if ev.Event != "AuthorizationUsed" && ev.Event != "AuthorizationCanceled" {
			continue
		}
		if strings.TrimSpace(ev.TxHash) == "" ||
			ev.BlockNumber == nil || *ev.BlockNumber <= 0 ||
			ev.BlockTimeSec == nil || *ev.BlockTimeSec <= 0 {
			return retainEip3009Go("unresolved_missing_or_malformed_evidence")
		}
		if *ev.BlockNumber > *fx.ChainClock.ObservedBlockHeight ||
			*ev.BlockTimeSec > *fx.ChainClock.BlockTimeSec ||
			*ev.BlockTimeSec > *fx.ChainRead.LookupCoveredThroughSec {
			return retainEip3009Go("unresolved_contradictory_state")
		}
		if ev.Event == "AuthorizationUsed" {
			// Strict ERC-3009 validity window: validAfter < event.blockTimeSec < validBefore
			if *ev.BlockTimeSec <= *fx.Authorization.ValidAfterSec ||
				*ev.BlockTimeSec >= *fx.Authorization.ValidBeforeSec {
				return retainEip3009Go("unresolved_contradictory_state")
			}
			if strings.EqualFold(ev.TransferTo, fx.Authorization.To) && ev.TransferValue == fx.Authorization.Value {
				usedCount++
			}
		} else if ev.Event == "AuthorizationCanceled" {
			canceledCount++
		}
	}
	if usedCount == 1 && canceledCount == 0 {
		return v6Eip3009Decision{
			ReservationAction: "preserve_paid_binding", EligibleForRelease: false, SettlementState: "confirmed_settled",
			HTTPStatus: 200, Error: "", ForbidRetryAfter: true, ForbidAutoReplacementPayment: true, Outcome: "pass",
		}
	}
	if canceledCount == 1 && usedCount == 0 {
		return v6Eip3009Decision{
			ReservationAction: "eligible_for_release", EligibleForRelease: true, SettlementState: "confirmed_canceled",
			HTTPStatus: 402, Error: "authorization_canceled", ForbidRetryAfter: true, ForbidAutoReplacementPayment: true, Outcome: "pass",
		}
	}
	return retainEip3009Go("unresolved_ambiguous_state")
}

func decodeCborTextRegisterDataGo(hexStr string) (map[string]any, error) {
	buf, err := hex.DecodeString(hexStr)
	if err != nil {
		return nil, err
	}
	if len(buf) < 3 || buf[0] != 0x78 || int(buf[1]) != len(buf)-2 {
		return nil, fmt.Errorf("invalid CBOR 0x78 text framing")
	}
	var out map[string]any
	if err := json.Unmarshal(buf[2:], &out); err != nil {
		return nil, err
	}
	return out, nil
}

func TestX402DeliveryRecoveryV6AndFzdlV2(t *testing.T) {
	specDir := filepath.Join("..", "..", "..", "spec", "conformance")
	v6Raw := readUtf8LfGo(t, specDir, "x402-delivery-recovery-4774-v6.json")

	var pack struct {
		Schema             string `json:"schema"`
		PreservedBaselines struct {
			V4 struct {
				File     string `json:"file"`
				SHA256Lf string `json:"sha256Lf"`
			} `json:"v4"`
			V5 struct {
				File     string `json:"file"`
				SHA256Lf string `json:"sha256Lf"`
			} `json:"v5"`
		} `json:"preservedBaselines"`
		Profiles       map[string]map[string]any `json:"profiles"`
		RequestBinding struct {
			BaseVector struct {
				Input                     v6RequestBindingInput `json:"input"`
				ExpectedCanonicalPreimage string                `json:"expectedCanonicalPreimage"`
				ExpectedRequestDigest     string                `json:"expectedRequestDigest"`
			} `json:"baseVector"`
			CanonicalEquivalenceControl struct {
				Input                 v6RequestBindingInput `json:"input"`
				ExpectedRequestDigest string                `json:"expectedRequestDigest"`
			} `json:"canonicalEquivalenceControl"`
			FieldMutations []struct {
				ID                        string                `json:"id"`
				CaseID                    string                `json:"caseId"`
				MutatedField              string                `json:"mutatedField"`
				Input                     v6RequestBindingInput `json:"input"`
				ExpectedCanonicalPreimage string                `json:"expectedCanonicalPreimage"`
				ExpectedRequestDigest     string                `json:"expectedRequestDigest"`
				ExpectedStatus            int                   `json:"expectedStatus"`
				ExpectedError             string                `json:"expectedError"`
			} `json:"fieldMutations"`
		} `json:"requestBinding"`
		Eip3009SettlementUncertainty struct {
			Fixtures []v6Eip3009Fixture `json:"fixtures"`
		} `json:"eip3009SettlementUncertainty"`
		Cases []struct {
			ID                    string   `json:"id"`
			InitialUpstreamSubset bool     `json:"initialUpstreamSubset"`
			Subcases              []string `json:"subcases"`
		} `json:"cases"`
		InjectedFaults []struct {
			ID         string   `json:"id"`
			DetectedBy []string `json:"detectedBy"`
		} `json:"injectedFaults"`
		EvidenceCatalog struct {
			AgentOsFizzlTestnet struct {
				ExecutionMode string         `json:"executionMode"`
				Observed      map[string]any `json:"observed"`
			} `json:"agentOsFizzlTestnet"`
			FizzlBaseMarginObservations struct {
				ExecutionMode                       string         `json:"executionMode"`
				EvidenceSource                      string         `json:"evidenceSource"`
				ObservationsSHA256Lf                string         `json:"observationsSha256Lf"`
				CountedAsAgentOsResult              bool           `json:"countedAsAgentOsResult"`
				CountsTowardIndependentRecoveryRuns bool           `json:"countsTowardIndependentRecoveryRuns"`
				AdditionalLiveRecoveryCases         int            `json:"additionalLiveRecoveryCases"`
				Observed                            map[string]any `json:"observed"`
				Qualifications                      []string       `json:"qualifications"`
			} `json:"fizzlBaseMarginObservations"`
			SelliksssClearanceComparison struct {
				CountedAsAgentOsResult bool `json:"countedAsAgentOsResult"`
			} `json:"selliksssClearanceComparison"`
		} `json:"evidenceCatalog"`
		PolicyAndFinalityScenarios struct {
			Status    string                    `json:"status"`
			Policies  map[string]map[string]any `json:"policies"`
			Scenarios []struct {
				ID     string         `json:"id"`
				Given  map[string]any `json:"given"`
				Expect map[string]any `json:"expect"`
			} `json:"scenarios"`
			PolicyNegativeControls []struct {
				ID     string         `json:"id"`
				Given  map[string]any `json:"given"`
				Expect map[string]any `json:"expect"`
			} `json:"policyNegativeControls"`
			ThisPaymentComparisons []struct {
				ID     string         `json:"id"`
				Given  map[string]any `json:"given"`
				Expect map[string]any `json:"expect"`
			} `json:"thisPaymentComparisons"`
			ThisPaymentNegativeControls []struct {
				ID     string         `json:"id"`
				Given  map[string]any `json:"given"`
				Expect map[string]any `json:"expect"`
			} `json:"thisPaymentNegativeControls"`
		} `json:"policyAndFinalityScenarios"`
	}
	if err := json.Unmarshal([]byte(v6Raw), &pack); err != nil {
		t.Fatalf("parse v6 JSON: %v", err)
	}
	if pack.Schema != "agent-os-x402-delivery-recovery-4774/v6" {
		t.Fatalf("unexpected v6 schema: %s", pack.Schema)
	}

	// 1. Preserved v4 & v5 LF SHA-256 hashes byte-for-byte
	v4Lf := readUtf8LfGo(t, specDir, pack.PreservedBaselines.V4.File)
	v5Lf := readUtf8LfGo(t, specDir, pack.PreservedBaselines.V5.File)
	if got := sha256HexBytesGo([]byte(v4Lf)); got != pack.PreservedBaselines.V4.SHA256Lf {
		t.Fatalf("v4 SHA-256 drift: got %s want %s", got, pack.PreservedBaselines.V4.SHA256Lf)
	}
	if got := sha256HexBytesGo([]byte(v5Lf)); got != pack.PreservedBaselines.V5.SHA256Lf {
		t.Fatalf("v5 SHA-256 drift: got %s want %s", got, pack.PreservedBaselines.V5.SHA256Lf)
	}

	// 2. All 5 declared profiles + malformed/undeclared negative controls
	if len(pack.Profiles) != 5 {
		t.Fatalf("expected 5 declared profiles, got %d", len(pack.Profiles))
	}
	for name, prof := range pack.Profiles {
		if err := validateProfileDeclarationV6Go(prof); err != nil {
			t.Fatalf("profile %s failed validation: %v", name, err)
		}
	}
	badProf := make(map[string]any, len(pack.Profiles["strictConflict"]))
	for k, v := range pack.Profiles["strictConflict"] {
		badProf[k] = v
	}
	badProf["profileDigest"] = "sha256:" + strings.Repeat("00", 32)
	if err := validateProfileDeclarationV6Go(badProf); err == nil {
		t.Fatalf("tampered profileDigest must fail validation")
	}
	badProf["profileDigest"] = pack.Profiles["strictConflict"]["profileDigest"]
	badProf["endpoint"] = ""
	if err := validateProfileDeclarationV6Go(badProf); err == nil {
		t.Fatalf("missing endpoint must fail validation")
	}

	// 3. Canonical request-binding SHA-256 + canonical equivalence + all 11 single-field mutations (incl. sealingKey)
	basePre, baseDig, err := computeRequestBindingV6Go(pack.RequestBinding.BaseVector.Input)
	if err != nil {
		t.Fatalf("base binding error: %v", err)
	}
	if basePre != pack.RequestBinding.BaseVector.ExpectedCanonicalPreimage || baseDig != pack.RequestBinding.BaseVector.ExpectedRequestDigest {
		t.Fatalf("base vector mismatch:\n got  %s\n want %s", baseDig, pack.RequestBinding.BaseVector.ExpectedRequestDigest)
	}
	_, eqDig, err := computeRequestBindingV6Go(pack.RequestBinding.CanonicalEquivalenceControl.Input)
	if err != nil || eqDig != baseDig || eqDig != pack.RequestBinding.CanonicalEquivalenceControl.ExpectedRequestDigest {
		t.Fatalf("canonical equivalence control failed: got %s want %s (err=%v)", eqDig, baseDig, err)
	}
	if len(pack.RequestBinding.FieldMutations) != 11 {
		t.Fatalf("expected 11 field mutations, got %d", len(pack.RequestBinding.FieldMutations))
	}
	for _, mut := range pack.RequestBinding.FieldMutations {
		pre, dig, err := computeRequestBindingV6Go(mut.Input)
		if err != nil {
			t.Fatalf("mutation %s error: %v", mut.ID, err)
		}
		if pre != mut.ExpectedCanonicalPreimage || dig != mut.ExpectedRequestDigest || dig == baseDig {
			t.Fatalf("mutation %s digest mismatch: got %s want %s", mut.ID, dig, mut.ExpectedRequestDigest)
		}
	}

	// 4. Case inventory (exact V6-01..V6-20), 19 faults, and null-observation preservation
	if len(pack.Cases) != 20 || len(pack.InjectedFaults) != 19 {
		t.Fatalf("expected 20 cases & 19 faults, got %d & %d", len(pack.Cases), len(pack.InjectedFaults))
	}
	upstreamCount := 0
	for i, c := range pack.Cases {
		wantID := fmt.Sprintf("V6-%02d", i+1)
		if c.ID != wantID {
			t.Fatalf("case[%d]: got %s want %s", i, c.ID, wantID)
		}
		if c.InitialUpstreamSubset {
			upstreamCount++
		}
	}
	if upstreamCount != 6 {
		t.Fatalf("expected 6 initial upstream subset cases (V6-01..V6-06), got %d", upstreamCount)
	}
	for _, unknownKey := range []string{"handlerRuns", "completedExecutions", "answersServed", "droppedOriginalBodySha256"} {
		val, present := pack.EvidenceCatalog.AgentOsFizzlTestnet.Observed[unknownKey]
		if !present || val != nil {
			t.Fatalf("Fizzl Testnet observed.%s must be preserved as JSON null, got %#v", unknownKey, val)
		}
	}
	if pack.EvidenceCatalog.SelliksssClearanceComparison.CountedAsAgentOsResult {
		t.Fatalf("Selliksss external comparison must never count as Agent OS result")
	}
	baseCat := pack.EvidenceCatalog.FizzlBaseMarginObservations
	if baseCat.ExecutionMode != "captured-public-evidence" ||
		baseCat.CountedAsAgentOsResult ||
		baseCat.CountsTowardIndependentRecoveryRuns ||
		baseCat.AdditionalLiveRecoveryCases != 0 ||
		len(baseCat.Qualifications) != 5 {
		t.Fatalf("fizzlBaseMarginObservations catalog metadata violated: %+v", baseCat)
	}
	for _, nullKey := range []string{"exactTransferSelected", "intendedTerms", "buyerReceipt"} {
		val, present := baseCat.Observed[nullKey]
		if !present || val != nil {
			t.Fatalf("fizzlBaseMarginObservations.observed.%s must be JSON null, got %#v", nullKey, val)
		}
	}
	if durableRecheck, ok := asBoolMapGo(baseCat.Observed, "durableRecheckEstablished"); !ok || durableRecheck {
		t.Fatalf("fizzlBaseMarginObservations.observed.durableRecheckEstablished must be false")
	}
	if addedLive, ok := asInt64MapGo(baseCat.Observed, "liveRecoveryCasesAdded"); !ok || addedLive != 0 {
		t.Fatalf("fizzlBaseMarginObservations.observed.liveRecoveryCasesAdded must be 0")
	}

	// 5. Portable identifier validation & bounded retry schedule math (t=0,3,6,9; stop >10)
	idRe := regexp.MustCompile(`^[A-Za-z0-9_-]{16,128}$`)
	for _, bad := range []string{"", "short_id", "pay_bad$char_123456", strings.Repeat("a", 129)} {
		if idRe.MatchString(bad) {
			t.Fatalf("expected invalid payment identifier %q to be rejected", bad)
		}
	}
	if !idRe.MatchString("pay_v6_valid_control_016") {
		t.Fatalf("valid control identifier rejected")
	}
	// Bounded retry schedule: start=1000, limit=10 -> attempts at 1000, 1003, 1006, 1009; next=1012 > 1010 stops
	start, deadline, last := 1000, 1010, 1000
	times := []int{last}
	for {
		next := last + 3
		if next > deadline {
			break
		}
		last = next
		times = append(times, last)
	}
	if len(times) != 4 || times[0] != start || times[3] != 1009 {
		t.Fatalf("unexpected retry schedule: %v", times)
	}

	// 6. All 10 EIP-3009 settlement uncertainty, false-match, missing/contradictory evidence, event-window/position & association fixtures
	if len(pack.Eip3009SettlementUncertainty.Fixtures) != 10 {
		t.Fatalf("expected 10 EIP-3009 fixtures, got %d", len(pack.Eip3009SettlementUncertainty.Fixtures))
	}
	var usedFixture, canceledFixture, expiredFixture v6Eip3009Fixture
	for _, fx := range pack.Eip3009SettlementUncertainty.Fixtures {
		if fx.ID == "eip3009-authorization-used" {
			usedFixture = fx
		}
		if fx.ID == "eip3009-authorization-canceled" {
			canceledFixture = fx
		}
		if fx.ID == "eip3009-unused-after-verified-expiry" {
			expiredFixture = fx
		}
		got := evaluateEip3009V6Go(fx)
		wantErr := ""
		if fx.ExpectedDecision.Error != nil {
			wantErr = *fx.ExpectedDecision.Error
		}
		if got.ReservationAction != fx.ExpectedDecision.ReservationAction ||
			got.EligibleForRelease != fx.ExpectedDecision.EligibleForRelease ||
			got.SettlementState != fx.ExpectedDecision.SettlementState ||
			got.HTTPStatus != fx.ExpectedDecision.HTTPStatus ||
			got.Error != wantErr ||
			!got.ForbidRetryAfter ||
			!got.ForbidAutoReplacementPayment ||
			got.Outcome != fx.ExpectedDecision.Outcome {
			t.Fatalf("EIP-3009 fixture %s mismatch: got %+v want %+v", fx.ID, got, fx.ExpectedDecision)
		}
		if fx.Subcase == "V6-15.eip3009-false-match" {
			// Also verify authorizationState=true with only sibling/wrong-network/wrong-token events remains unresolved!
			fxTrue := cloneEip3009FixtureGo(t, fx)
			tBool := true
			fxTrue.ChainRead.AuthorizationState = &tBool
			decTrue := evaluateEip3009V6Go(fxTrue)
			if decTrue.SettlementState != "unresolved_ambiguous_state" || decTrue.HTTPStatus != 503 {
				t.Fatalf("V6-15.eip3009-false-match false-matched when authorizationState=true: %+v", decTrue)
			}
		}
	}
	// Positive check: shipped eip3009-authorization-used event MUST be strictly inside (validAfterSec, validBeforeSec)
	usedEv := (*usedFixture.ChainRead.Events)[0]
	if usedEv.BlockTimeSec == nil || *usedEv.BlockTimeSec <= *usedFixture.Authorization.ValidAfterSec || *usedEv.BlockTimeSec >= *usedFixture.Authorization.ValidBeforeSec {
		t.Fatalf("eip3009-authorization-used event timestamp not inside ERC-3009 validity window")
	}
	// Missing/malformed & Astra Group-1 event-window/position/finality/txHash/height negative controls in Go
	omittedAuthFx := cloneEip3009FixtureGo(t, expiredFixture)
	omittedAuthFx.ChainRead.AuthorizationState = nil
	if dec := evaluateEip3009V6Go(omittedAuthFx); dec.EligibleForRelease || dec.HTTPStatus != 503 || dec.SettlementState != "unresolved_missing_or_malformed_evidence" {
		t.Fatalf("omitted authorizationState must retain reservation, got %+v", dec)
	}
	contradictoryClockFx := cloneEip3009FixtureGo(t, expiredFixture)
	futureCovered := *expiredFixture.ChainClock.BlockTimeSec + 60
	contradictoryClockFx.ChainRead.LookupCoveredThroughSec = &futureCovered
	if dec := evaluateEip3009V6Go(contradictoryClockFx); dec.EligibleForRelease || dec.HTTPStatus != 503 || dec.SettlementState != "unresolved_contradictory_state" {
		t.Fatalf("lookupCoveredThrough > blockTimeSec must retain reservation, got %+v", dec)
	}
	// Group-1.1: AuthorizationUsed outside validity window
	useOutsideFx := cloneEip3009FixtureGo(t, usedFixture)
	outsideTime := *usedFixture.Authorization.ValidBeforeSec + 10
	(*useOutsideFx.ChainRead.Events)[0].BlockTimeSec = &outsideTime
	if dec := evaluateEip3009V6Go(useOutsideFx); dec.HTTPStatus != 503 || dec.SettlementState != "unresolved_contradictory_state" {
		t.Fatalf("use outside validity window must stay unresolved, got %+v", dec)
	}
	// Group-1.2: AuthorizationUsed after observed block height
	useAfterHeightFx := cloneEip3009FixtureGo(t, usedFixture)
	afterUsedHeight := *usedFixture.ChainClock.ObservedBlockHeight + 5
	(*useAfterHeightFx.ChainRead.Events)[0].BlockNumber = &afterUsedHeight
	if dec := evaluateEip3009V6Go(useAfterHeightFx); dec.HTTPStatus != 503 || dec.SettlementState != "unresolved_contradictory_state" {
		t.Fatalf("use after observed height must stay unresolved, got %+v", dec)
	}
	// Group-1.3: AuthorizationCanceled after observed block height
	cancelAfterHeightFx := cloneEip3009FixtureGo(t, canceledFixture)
	afterCancelHeight := *canceledFixture.ChainClock.ObservedBlockHeight + 5
	(*cancelAfterHeightFx.ChainRead.Events)[0].BlockNumber = &afterCancelHeight
	if dec := evaluateEip3009V6Go(cancelAfterHeightFx); dec.EligibleForRelease || dec.HTTPStatus != 503 || dec.SettlementState != "unresolved_contradictory_state" {
		t.Fatalf("cancel after observed height must stay unresolved, got %+v", dec)
	}
	// Group-1.4: AuthorizationCanceled after observed block time
	cancelAfterTimeFx := cloneEip3009FixtureGo(t, canceledFixture)
	afterCancelTime := *canceledFixture.ChainClock.BlockTimeSec + 10
	(*cancelAfterTimeFx.ChainRead.Events)[0].BlockTimeSec = &afterCancelTime
	if dec := evaluateEip3009V6Go(cancelAfterTimeFx); dec.EligibleForRelease || dec.HTTPStatus != 503 || dec.SettlementState != "unresolved_contradictory_state" {
		t.Fatalf("cancel after observed time must stay unresolved, got %+v", dec)
	}
	// Group-1.5: Unlocated expiry read (missing observedBlockHeight)
	unlocatedExpiryFx := cloneEip3009FixtureGo(t, expiredFixture)
	unlocatedExpiryFx.ChainClock.ObservedBlockHeight = nil
	if dec := evaluateEip3009V6Go(unlocatedExpiryFx); dec.EligibleForRelease || dec.HTTPStatus != 503 || dec.SettlementState != "unresolved_missing_or_malformed_evidence" {
		t.Fatalf("unlocated expiry read must stay unresolved, got %+v", dec)
	}
	// Group-1.6: Event finality as JSON string "false"
	stringFinalityFx := cloneEip3009FixtureGo(t, canceledFixture)
	(*stringFinalityFx.ChainRead.Events)[0].Finalized = json.RawMessage(`"false"`)
	if dec := evaluateEip3009V6Go(stringFinalityFx); dec.EligibleForRelease || dec.HTTPStatus != 503 || dec.SettlementState != "unresolved_missing_or_malformed_evidence" {
		t.Fatalf("string event finality must stay unresolved, got %+v", dec)
	}
	// Group-1.7: AuthorizationUsed missing txHash
	missingTxFx := cloneEip3009FixtureGo(t, usedFixture)
	(*missingTxFx.ChainRead.Events)[0].TxHash = ""
	if dec := evaluateEip3009V6Go(missingTxFx); dec.HTTPStatus != 503 || dec.SettlementState != "unresolved_missing_or_malformed_evidence" {
		t.Fatalf("use missing txHash must stay unresolved, got %+v", dec)
	}
	// Reservation-to-fixture authorization association check in Go: unrelated internally consistent fixture MUST NOT match!
	if !verifyReservationAuthorizationAssociationV6Go(usedFixture.Authorization, usedFixture.Authorization) {
		t.Fatalf("identical authorization identity must associate")
	}
	if verifyReservationAuthorizationAssociationV6Go(usedFixture.Authorization, expiredFixture.Authorization) {
		t.Fatalf("different nonce fixture must NOT associate with original reservation")
	}
	diffAuth := usedFixture.Authorization
	diffAuth.From = "0x9999999999999999999999999999999999999999"
	if verifyReservationAuthorizationAssociationV6Go(usedFixture.Authorization, diffAuth) {
		t.Fatalf("different authorizer fixture must NOT associate with original reservation")
	}
	diffTok := usedFixture.Authorization
	diffTok.Token = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"
	if verifyReservationAuthorizationAssociationV6Go(usedFixture.Authorization, diffTok) {
		t.Fatalf("different token fixture must NOT associate with original reservation")
	}
	diffNet := usedFixture.Authorization
	diffNet.Network = "eip155:8453"
	if verifyReservationAuthorizationAssociationV6Go(usedFixture.Authorization, diffNet) {
		t.Fatalf("different network fixture must NOT associate with original reservation")
	}

	// 6b. Portable Go validation of 3 sealed rail policies & all 28 proposed #4774 policy/finality/recheck/mirror scenarios
	if len(pack.PolicyAndFinalityScenarios.Policies) != 3 {
		t.Fatalf("expected 3 sealed illustrative rail policies, got %d", len(pack.PolicyAndFinalityScenarios.Policies))
	}
	for name, pol := range pack.PolicyAndFinalityScenarios.Policies {
		if err := validateRailPolicyV6Go(pol); err != nil {
			t.Fatalf("rail policy %s failed validation: %v", name, err)
		}
	}
	tamperedPol := make(map[string]any, len(pack.PolicyAndFinalityScenarios.Policies["demo-evm-v1"]))
	for k, v := range pack.PolicyAndFinalityScenarios.Policies["demo-evm-v1"] {
		tamperedPol[k] = v
	}
	tamperedPol["policyDigest"] = "sha256:" + strings.Repeat("00", 32)
	if err := validateRailPolicyV6Go(tamperedPol); err == nil {
		t.Fatalf("tampered policyDigest must fail validation")
	}
	if len(pack.PolicyAndFinalityScenarios.Scenarios) != 28 {
		t.Fatalf("expected 28 proposed #4774 scenarios, got %d", len(pack.PolicyAndFinalityScenarios.Scenarios))
	}
	if len(pack.PolicyAndFinalityScenarios.PolicyNegativeControls) != 10 {
		t.Fatalf("expected 10 shared portable policy negative controls, got %d", len(pack.PolicyAndFinalityScenarios.PolicyNegativeControls))
	}
	evalMarginOp := func(observed int64, op string, margin int64) bool {
		if op == ">=" {
			return observed >= margin
		}
		return observed > margin
	}
	evalPolicyScenarioGo := func(id string, g map[string]any, e map[string]any) {
		switch {
		case id == "profile-change":
			oldName, _ := asStrMapGo(g, "storedProfile")
			curName, _ := asStrMapGo(g, "currentProfile")
			age, _ := asInt64MapGo(g, "eventAgeSeconds")
			oldRel := pack.PolicyAndFinalityScenarios.Policies[oldName]["release"].(map[string]any)
			curRel := pack.PolicyAndFinalityScenarios.Policies[curName]["release"].(map[string]any)
			oldOp, _ := asStrMapGo(oldRel, "operator")
			oldMargin, _ := asInt64MapGo(oldRel, "margin")
			curOp, _ := asStrMapGo(curRel, "operator")
			curMargin, _ := asInt64MapGo(curRel, "margin")
			wantOld, _ := asBoolMapGo(e, "originalPolicyReleaseEligible")
			wantCur, _ := asBoolMapGo(e, "currentPolicyReleaseEligible")
			wantRegrade, _ := asBoolMapGo(e, "regradeOldDecision")
			if evalMarginOp(age, oldOp, oldMargin) != wantOld || evalMarginOp(age, curOp, curMargin) != wantCur || wantRegrade {
				t.Fatalf("scenario %s mismatch", id)
			}
		case strings.HasPrefix(id, "provisional-"):
			resStr, _ := asStrMapGo(g, "recheckResult")
			recheckDue, _ := asInt64MapGo(g, "recheckDue")
			recheckAt, _ := asInt64MapGo(g, "recheckAt")
			servedAtBlock, hasServedBlock := asInt64MapGo(g, "servedAtBlock")
			recheckBlock, hasRecheckBlock := asInt64MapGo(g, "recheckBlock")
			// Supporting chain position is REQUIRED before superseding paid_provisional with paid_confirmed or settlement_vanished!
			validPos := hasServedBlock && servedAtBlock > 0 && hasRecheckBlock && recheckBlock > 0 && recheckBlock >= servedAtBlock
			appended := "unresolved"
			if resStr == "confirmed" && validPos {
				appended = "paid_confirmed"
			} else if resStr == "vanished_with_evidence" && validPos {
				appended = "settlement_vanished"
			}
			wantAppend, _ := asStrMapGo(e, "append")
			if appended != wantAppend || recheckAt > recheckDue {
				t.Fatalf("scenario %s mismatch: got %s want %s", id, appended, wantAppend)
			}
			// Never infer servedObservedAtSec from recheckDue: preserve exact provided timestamp or absent/unknown!
			origObs, hasOrigObs := asInt64MapGo(g, "servedObservedAtSec")
			if wantOrigObs, hasWantObs := asInt64MapGo(e, "servedObservedAtSec"); hasWantObs {
				if !hasOrigObs || origObs != wantOrigObs {
					t.Fatalf("scenario %s servedObservedAtSec mismatch: got %d (ok=%v) want %d", id, origObs, hasOrigObs, wantOrigObs)
				}
			}
		case id == "unreadable-past-bound":
			heldUntil, _ := asInt64MapGo(g, "held_until")
			observedAt, _ := asInt64MapGo(g, "observedAt")
			allowsReuse, _ := asBoolMapGo(g, "policyAllowsReuse")
			rec := "held_unknown"
			if observedAt > heldUntil && allowsReuse {
				rec = "expired_unknown"
			}
			wantRec, _ := asStrMapGo(e, "record")
			wantProvenFree, _ := asBoolMapGo(e, "provenFree")
			wantRetain, _ := asBoolMapGo(e, "retainPriorBoundOnReuse")
			if rec != wantRec || wantProvenFree || (observedAt > heldUntil && allowsReuse) != wantRetain {
				t.Fatalf("scenario %s mismatch: got %s", id, rec)
			}
		case strings.HasPrefix(id, "resolution-"):
			status, _ := asInt64MapGo(g, "initialStatus")
			hasPtr, _ := asBoolMapGo(g, "transactionPointer")
			deadline, hasDeadline := asInt64MapGo(g, "deadlineSec")
			elapsed, hasElapsed := asInt64MapGo(g, "elapsedSec")
			resStr, hasRes := asStrMapGo(g, "resolution")
			if status != 409 || !hasPtr || !hasDeadline || deadline <= 0 || !hasElapsed || elapsed < 0 {
				t.Fatalf("scenario %s invalid pointer fixture", id)
			}
			// Accept ONLY explicit verified_redelivery or verified_refund as passing within deadline!
			// Missing, referral_only, or unknown resolution classifications can NEVER pass!
			grade := "fail"
			if hasRes && (resStr == "verified_redelivery" || resStr == "verified_refund") {
				if elapsed <= deadline {
					grade = "pass"
				}
			} else if elapsed <= deadline {
				grade = "undecided"
			}
			wantGrade, _ := asStrMapGo(e, "gradeAgainstDeadline")
			if grade != wantGrade {
				t.Fatalf("scenario %s grade mismatch: got %s want %s", id, grade, wantGrade)
			}
		case strings.HasPrefix(id, "mirror-"):
			if sameTx, ok := asBoolMapGo(g, "sameFullTransactionId"); ok && sameTx {
				recs, _ := g["records"].([]any)
				foundSuccess := false
				for _, r := range recs {
					if s, ok := r.(string); ok && s == "SUCCESS" {
						foundSuccess = true
					}
				}
				wantSuccess, _ := asBoolMapGo(e, "successObserved")
				wantAbsence, _ := asBoolMapGo(e, "absenceEstablished")
				if foundSuccess != wantSuccess || wantAbsence {
					t.Fatalf("scenario %s mirror multi-record mismatch", id)
				}
			} else {
				vStart, hasVStart := asInt64MapGo(g, "validStart")
				vDur, hasVDur := asInt64MapGo(g, "validDuration")
				cStart, hasCStart := asInt64MapGo(g, "coverageStart")
				cEnd, hasCEnd := asInt64MapGo(g, "coverageThrough")
				mSuccess, hasMSuccess := asBoolMapGo(g, "matchingSuccess")
				absence := false
				reason := "incomplete_coverage"
				if hasMSuccess && mSuccess {
					reason = "success_observed"
				} else if hasVStart && vStart >= 0 && hasVDur && vDur > 0 && hasCStart && cStart >= 0 && hasCEnd && cEnd >= cStart && hasMSuccess && !mSuccess {
					if cStart <= vStart && cEnd > (vStart+vDur) {
						absence = true
						reason = "complete_coverage"
					}
				}
				wantAbsence, _ := asBoolMapGo(e, "absenceEstablished")
				wantReason, _ := asStrMapGo(e, "reason")
				if absence != wantAbsence || reason != wantReason {
					t.Fatalf("scenario %s mirror coverage mismatch: got %v/%s want %v/%s", id, absence, reason, wantAbsence, wantReason)
				}
			}
		default:
			profName, _ := asStrMapGo(g, "profile")
			branch, _ := asStrMapGo(g, "branch")
			obsTime, _ := asInt64MapGo(g, "observedBlockTime")
			rel := pack.PolicyAndFinalityScenarios.Policies[profName]["release"].(map[string]any)
			op, _ := asStrMapGo(rel, "operator")
			margin, _ := asInt64MapGo(rel, "margin")
			var anchor int64
			if branch == "unused_expiry" {
				anchor, _ = asInt64MapGo(g, "validBefore")
			} else {
				anchor, _ = asInt64MapGo(g, "eventBlockTime")
			}
			recomputed := obsTime - anchor
			hdrSec, hasHdr := asInt64MapGo(g, "headerObservedSeconds")
			disagreement := hasHdr && hdrSec != recomputed

			obsBlock, hasObsBlock := asInt64MapGo(g, "observedBlock")
			evBlock, hasEvBlock := asInt64MapGo(g, "eventBlock")
			obsBlockValid := hasObsBlock && obsBlock > 0
			evBlockValid := hasEvBlock && evBlock > 0
			positionValid := false
			if branch == "unused_expiry" {
				_, obsPresent := g["observedBlock"]
				positionValid = !obsPresent || obsBlockValid
			} else {
				positionValid = obsBlockValid && evBlockValid && evBlock <= obsBlock
			}

			// Explicit branch prerequisites — NEVER default cancelled authorization checks to true!
			prereqValid := false
			if branch == "unused_expiry" {
				asVal, asOk := asBoolMapGo(g, "authorizationState")
				fcVal, fcOk := asBoolMapGo(g, "fullCoverage")
				prereqValid = positionValid && asOk && !asVal && fcOk && fcVal
			} else if branch == "used_for_other_transfer" {
				asVal, asOk := asBoolMapGo(g, "authorizationState")
				mVal, mOk := asBoolMapGo(g, "matchesNetworkTokenAuthorizerNonce")
				tmoVal, tmoOk := asBoolMapGo(g, "transferMatchesOrder")
				prereqValid = positionValid && asOk && asVal && mOk && mVal && tmoOk && !tmoVal
			} else if branch == "cancelled" {
				asVal, asOk := asBoolMapGo(g, "authorizationState")
				mVal, mOk := asBoolMapGo(g, "matchesNetworkTokenAuthorizerNonce")
				prereqValid = positionValid && asOk && asVal && mOk && mVal
			}
			eligible := prereqValid && recomputed >= 0 && evalMarginOp(recomputed, op, margin) && (branch != "unused_expiry" || obsBlockValid)
			verdict := "pending_finality"
			if !prereqValid || recomputed < 0 {
				verdict = "unresolved"
			} else if eligible {
				verdict = "eligible_under_policy"
			}
			if wantElig, ok := asBoolMapGo(e, "policyReleaseEligible"); ok && eligible != wantElig {
				t.Fatalf("scenario %s policyReleaseEligible: got %v want %v", id, eligible, wantElig)
			}
			if wantVerdict, ok := asStrMapGo(e, "verdict"); ok && verdict != wantVerdict {
				t.Fatalf("scenario %s verdict: got %s want %s", id, verdict, wantVerdict)
			}
			if wantRecomp, ok := asInt64MapGo(e, "recomputedSeconds"); ok && recomputed != wantRecomp {
				t.Fatalf("scenario %s recomputedSeconds: got %d want %d", id, recomputed, wantRecomp)
			}
			if wantDisagree, ok := asBoolMapGo(e, "reportDisagreement"); ok && disagreement != wantDisagree {
				t.Fatalf("scenario %s reportDisagreement: got %v want %v", id, disagreement, wantDisagree)
			}
		}
	}
	for _, sc := range pack.PolicyAndFinalityScenarios.Scenarios {
		evalPolicyScenarioGo(sc.ID, sc.Given, sc.Expect)
	}
	for _, nc := range pack.PolicyAndFinalityScenarios.PolicyNegativeControls {
		evalPolicyScenarioGo(nc.ID, nc.Given, nc.Expect)
	}

	// 6c. Dedicated this_payment comparisons (10) & fail-closed negative controls (8) in Go
	type thisPaymentEvalResult struct {
		recomputedSeconds              int64
		reportDisagreement             bool
		marginSatisfied                bool
		verdict                        string
		exactTransferSelectionVerified bool
		policyReleaseEligible          bool
		provesProtocolFinality         bool
		establishesDurableRecheck      bool
		establishesBuyerReceipt        bool
	}
	evalThisPaymentGo := func(g map[string]any) thisPaymentEvalResult {
		profName, _ := asStrMapGo(g, "profile")
		pol := pack.PolicyAndFinalityScenarios.Policies[profName]
		if pol == nil {
			t.Fatalf("missing rail policy %s", profName)
		}
		if err := validateRailPolicyV6Go(pol); err != nil {
			t.Fatalf("invalid rail policy %s: %v", profName, err)
		}
		rel := pol["release"].(map[string]any)
		op, _ := asStrMapGo(rel, "operator")
		margin, _ := asInt64MapGo(rel, "margin")

		branch, _ := asStrMapGo(g, "branch")
		obsTime, hasObsTime := asInt64MapGo(g, "observedBlockTime")
		evTime, hasEvTime := asInt64MapGo(g, "eventBlockTime")
		mode := "full_payment_match"
		if rawMode, exists := g["comparisonMode"]; exists {
			if s, ok := rawMode.(string); ok {
				mode = s
			} else {
				mode = "invalid"
			}
		}
		if branch != "this_payment" || !hasObsTime || !hasEvTime {
			return thisPaymentEvalResult{
				recomputedSeconds:  -1,
				reportDisagreement: true,
				verdict:            "unresolved",
			}
		}
		recomputed := obsTime - evTime
		hdrSec, hasHdr := asInt64MapGo(g, "headerObservedSeconds")
		disagreement := hasHdr && hdrSec != recomputed

		obsBlock, hasObsBlock := asInt64MapGo(g, "observedBlock")
		evBlock, hasEvBlock := asInt64MapGo(g, "eventBlock")
		positionValid := hasObsBlock && obsBlock > 0 && hasEvBlock && evBlock > 0 && evBlock <= obsBlock

		prereqValid := false
		if positionValid {
			if mode == "full_payment_match" {
				asVal, asOk := asBoolMapGo(g, "authorizationState")
				mVal, mOk := asBoolMapGo(g, "matchesNetworkTokenAuthorizerNonce")
				tmoVal, tmoOk := asBoolMapGo(g, "transferMatchesOrder")
				prereqValid = asOk && asVal && mOk && mVal && tmoOk && tmoVal
			} else if mode == "arithmetic_time_only" {
				checkOptTrue := func(key string) bool {
					raw, exists := g[key]
					if !exists {
						return true
					}
					b, ok := raw.(bool)
					return ok && b
				}
				prereqValid = checkOptTrue("authorizationState") &&
					checkOptTrue("matchesNetworkTokenAuthorizerNonce") &&
					checkOptTrue("transferMatchesOrder")
			}
		}

		unresolved := !prereqValid || recomputed < 0
		rawMargin := evalMarginOp(recomputed, op, margin)
		verdict := "unresolved"
		if !unresolved {
			if rawMargin {
				verdict = "paid"
			} else {
				verdict = "paid_provisional"
			}
		}
		return thisPaymentEvalResult{
			recomputedSeconds:              recomputed,
			reportDisagreement:             disagreement,
			marginSatisfied:                !unresolved && rawMargin,
			verdict:                        verdict,
			exactTransferSelectionVerified: !unresolved && mode == "full_payment_match",
			policyReleaseEligible:          false,
			provesProtocolFinality:         false,
			establishesDurableRecheck:      false,
			establishesBuyerReceipt:        false,
		}
	}
	if len(pack.PolicyAndFinalityScenarios.ThisPaymentComparisons) != 10 {
		t.Fatalf("expected 10 thisPaymentComparisons, got %d", len(pack.PolicyAndFinalityScenarios.ThisPaymentComparisons))
	}
	if len(pack.PolicyAndFinalityScenarios.ThisPaymentNegativeControls) != 8 {
		t.Fatalf("expected 8 thisPaymentNegativeControls, got %d", len(pack.PolicyAndFinalityScenarios.ThisPaymentNegativeControls))
	}
	checkThisPaymentCase := func(id string, g map[string]any, e map[string]any) {
		res := evalThisPaymentGo(g)
		if res.policyReleaseEligible || res.provesProtocolFinality || res.establishesDurableRecheck || res.establishesBuyerReceipt {
			t.Fatalf("this_payment %s violated non-release/non-finality/non-recheck/non-receipt invariant", id)
		}
		if w, ok := asInt64MapGo(e, "recomputedSeconds"); ok && res.recomputedSeconds != w {
			t.Fatalf("this_payment %s recomputedSeconds: got %d want %d", id, res.recomputedSeconds, w)
		}
		if w, ok := asBoolMapGo(e, "reportDisagreement"); ok && res.reportDisagreement != w {
			t.Fatalf("this_payment %s reportDisagreement: got %v want %v", id, res.reportDisagreement, w)
		}
		if w, ok := asBoolMapGo(e, "marginSatisfied"); ok && res.marginSatisfied != w {
			t.Fatalf("this_payment %s marginSatisfied: got %v want %v", id, res.marginSatisfied, w)
		}
		if w, ok := asStrMapGo(e, "verdict"); ok && res.verdict != w {
			t.Fatalf("this_payment %s verdict: got %s want %s", id, res.verdict, w)
		}
		if w, ok := asBoolMapGo(e, "exactTransferSelectionVerified"); ok && res.exactTransferSelectionVerified != w {
			t.Fatalf("this_payment %s exactTransferSelectionVerified: got %v want %v", id, res.exactTransferSelectionVerified, w)
		}
	}
	for _, sc := range pack.PolicyAndFinalityScenarios.ThisPaymentComparisons {
		checkThisPaymentCase(sc.ID, sc.Given, sc.Expect)
	}
	for _, nc := range pack.PolicyAndFinalityScenarios.ThisPaymentNegativeControls {
		checkThisPaymentCase(nc.ID, nc.Given, nc.Expect)
	}

	// 6d. Separate offline Base Mainnet margin observations evidence verification (8 blocks, 3 authState=false, 7 margins, 5 qualifications)
	baseEvDir := filepath.Join(specDir, "evidence", "base-margin-2026-12-24")
	var baseManifest struct {
		Schema                 string `json:"schema"`
		EvidenceClassification struct {
			ExecutionMode                       string `json:"executionMode"`
			CountsTowardIndependentRecoveryRuns bool   `json:"countsTowardIndependentRecoveryRuns"`
			CountedAsAgentOsResult              bool   `json:"countedAsAgentOsResult"`
			AdditionalLiveRecoveryCases         int    `json:"additionalLiveRecoveryCases"`
		} `json:"evidenceClassification"`
		PreparedAtUtc string `json:"preparedAtUtc"`
		Source        struct {
			ReferenceComment string `json:"referenceComment"`
			V6EnginePin      string `json:"v6EnginePin"`
		} `json:"source"`
		PinnedRailPolicy struct {
			PolicyID         string `json:"policyId"`
			PolicyDigest     string `json:"policyDigest"`
			Network          string `json:"network"`
			Contract         string `json:"contract"`
			ThresholdSeconds int64  `json:"thresholdSeconds"`
			Operator         string `json:"operator"`
		} `json:"pinnedRailPolicy"`
		ExpectedCounts struct {
			BlockObservations                       int   `json:"blockObservations"`
			TimestampAgreements                     int   `json:"timestampAgreements"`
			AuthorizationStateReads                 int   `json:"authorizationStateReads"`
			AuthorizationStateFalseCount            int   `json:"authorizationStateFalseCount"`
			ReportedHeaderRows                      int   `json:"reportedHeaderRows"`
			MarginComparisons                       int   `json:"marginComparisons"`
			ReleaseComparisons                      int   `json:"releaseComparisons"`
			ThisPaymentComparisons                  int   `json:"thisPaymentComparisons"`
			ReferenceEventBlock                     int64 `json:"referenceEventBlock"`
			ReferenceEventBlockTimestamp            int64 `json:"referenceEventBlockTimestamp"`
			ReferenceEventBlockAuthorizationUsedCnt int   `json:"referenceEventBlockAuthorizationUsedCount"`
			ReferenceEventBlockMatchingTransfers    int   `json:"referenceEventBlockMatchingTransfers"`
			ExpiryValidBefore                       int64 `json:"expiryValidBefore"`
			QualificationsCount                     int   `json:"qualificationsCount"`
		} `json:"expectedCounts"`
		ClaimSeparation         map[string]bool `json:"claimSeparation"`
		PreservedQualifications []string        `json:"preservedQualifications"`
		Files                   map[string]struct {
			SHA256 string `json:"sha256"`
			Bytes  int    `json:"bytes"`
		} `json:"files"`
	}
	if err := json.Unmarshal([]byte(readUtf8LfGo(t, baseEvDir, "manifest.json")), &baseManifest); err != nil {
		t.Fatalf("parse base-margin manifest: %v", err)
	}
	if baseManifest.Schema != "agent-os-x402-base-margin-observations/v1" ||
		baseManifest.EvidenceClassification.ExecutionMode != "captured-public-evidence" ||
		baseManifest.EvidenceClassification.CountsTowardIndependentRecoveryRuns ||
		baseManifest.EvidenceClassification.CountedAsAgentOsResult ||
		baseManifest.EvidenceClassification.AdditionalLiveRecoveryCases != 0 {
		t.Fatalf("base-margin manifest classification violated: %+v", baseManifest.EvidenceClassification)
	}
	for fname, meta := range baseManifest.Files {
		raw := []byte(readUtf8LfGo(t, baseEvDir, fname))
		if len(raw) != meta.Bytes || sha256HexBytesGo(raw) != meta.SHA256 {
			t.Fatalf("base-margin file %s integrity mismatch", fname)
		}
		if fname == "observations.json" && meta.SHA256 != baseCat.ObservationsSHA256Lf {
			t.Fatalf("base-margin observations.json SHA-256 differs from v6 catalog")
		}
	}
	var baseObs struct {
		PreparedAtUtc string `json:"preparedAtUtc"`
		Source        string `json:"source"`
		Network       string `json:"network"`
		Contract      string `json:"contract"`
		V6Engine      string `json:"v6Engine"`
		Profile       string `json:"profile"`
		Comparison    struct {
			ThresholdSeconds int64  `json:"thresholdSeconds"`
			Operator         string `json:"operator"`
		} `json:"comparison"`
		ExpiryInput struct {
			Address     string `json:"address"`
			Nonce       string `json:"nonce"`
			ValidBefore int64  `json:"validBefore"`
		} `json:"expiryInput"`
		ReferenceEventBlock int64 `json:"referenceEventBlock"`
		BlockObservations   []struct {
			Height                            int64  `json:"height"`
			Timestamp                         int64  `json:"timestamp"`
			Reported                          int64  `json:"reported"`
			Agrees                            bool   `json:"agrees"`
			BlockHash                         string `json:"blockHash"`
			AuthorizationState                *bool  `json:"authorizationState"`
			AuthorizationUsedCount            *int   `json:"authorizationUsedCount"`
			WithMatchingTransferInTransaction *int   `json:"withMatchingTransferInTransaction"`
		} `json:"blockObservations"`
		ReportedHeaderFields []struct {
			Branch          string `json:"branch"`
			Verdict         string `json:"verdict"`
			Network         string `json:"network"`
			Block           int64  `json:"block"`
			BlockTime       int64  `json:"block-time"`
			MarginSeconds   int64  `json:"margin-seconds"`
			ObservedSeconds int64  `json:"observed-seconds"`
		} `json:"reportedHeaderFields"`
		Comparisons []struct {
			Branch   string `json:"branch"`
			Height   int64  `json:"height"`
			Anchor   int64  `json:"anchor"`
			Age      int64  `json:"age"`
			Reported string `json:"reported"`
			Computed string `json:"computed"`
		} `json:"comparisons"`
		Qualifications []string `json:"qualifications"`
	}
	if err := json.Unmarshal([]byte(readUtf8LfGo(t, baseEvDir, "observations.json")), &baseObs); err != nil {
		t.Fatalf("parse base-margin observations.json: %v", err)
	}
	demoV1Digest, _ := asStrMapGo(pack.PolicyAndFinalityScenarios.Policies[baseObs.Profile], "policyDigest")
	if demoV1Digest != baseManifest.PinnedRailPolicy.PolicyDigest ||
		baseObs.PreparedAtUtc != baseManifest.PreparedAtUtc ||
		baseObs.Source != baseManifest.Source.ReferenceComment ||
		baseObs.V6Engine != baseManifest.Source.V6EnginePin ||
		baseObs.Network != baseManifest.PinnedRailPolicy.Network ||
		baseObs.Contract != baseManifest.PinnedRailPolicy.Contract ||
		baseObs.ExpiryInput.Address != "0x2e4f4a4fcef47bdf5fe6587c171b251a126abe64" ||
		baseObs.ExpiryInput.Nonce != "0xebd4465b96495175d62c713e5c68764402dd4b864c9c6bc985d41f81ce53b7c2" ||
		baseObs.ExpiryInput.ValidBefore != baseManifest.ExpectedCounts.ExpiryValidBefore ||
		baseObs.ReferenceEventBlock != baseManifest.ExpectedCounts.ReferenceEventBlock {
		t.Fatalf("base-margin metadata or policy digest pin mismatch")
	}
	blockHashRe := regexp.MustCompile(`^0x[0-9a-f]{64}$`)
	if len(baseObs.BlockObservations) != baseManifest.ExpectedCounts.BlockObservations {
		t.Fatalf("expected 8 blockObservations, got %d", len(baseObs.BlockObservations))
	}
	type obsBlk struct {
		height    int64
		timestamp int64
		authState *bool
		authUsed  *int
		matchTx   *int
	}
	blkMap := make(map[int64]obsBlk, 8)
	authFalseHeights := make([]int64, 0, 3)
	for _, b := range baseObs.BlockObservations {
		if b.Height <= 0 || !blockHashRe.MatchString(b.BlockHash) || b.Timestamp != b.Reported || !b.Agrees {
			t.Fatalf("invalid block observation at height %d", b.Height)
		}
		if _, dup := blkMap[b.Height]; dup {
			t.Fatalf("duplicate block height %d", b.Height)
		}
		if b.AuthorizationState != nil {
			if *b.AuthorizationState {
				t.Fatalf("expected authorizationState=false at height %d", b.Height)
			}
			authFalseHeights = append(authFalseHeights, b.Height)
		}
		blkMap[b.Height] = obsBlk{
			height:    b.Height,
			timestamp: b.Timestamp,
			authState: b.AuthorizationState,
			authUsed:  b.AuthorizationUsedCount,
			matchTx:   b.WithMatchingTransferInTransaction,
		}
	}
	if len(authFalseHeights) != baseManifest.ExpectedCounts.AuthorizationStateFalseCount ||
		authFalseHeights[0] != 74504400 || authFalseHeights[1] != 74504405 || authFalseHeights[2] != 74504410 {
		t.Fatalf("unexpected authorizationState=false heights: %v", authFalseHeights)
	}
	refBlk, ok := blkMap[baseObs.ReferenceEventBlock]
	if !ok || refBlk.timestamp != baseManifest.ExpectedCounts.ReferenceEventBlockTimestamp ||
		refBlk.authUsed == nil || *refBlk.authUsed != 2 ||
		refBlk.matchTx == nil || *refBlk.matchTx != 2 {
		t.Fatalf("reference event block %d verification failed: %+v", baseObs.ReferenceEventBlock, refBlk)
	}
	if len(baseObs.ReportedHeaderFields) != 7 || len(baseObs.Comparisons) != 7 {
		t.Fatalf("expected 7 reported header rows and 7 comparisons")
	}
	relCount, tpCount := 0, 0
	for i, cmp := range baseObs.Comparisons {
		hdr := baseObs.ReportedHeaderFields[i]
		blk, exists := blkMap[cmp.Height]
		if !exists {
			t.Fatalf("missing block %d for comparison[%d]", cmp.Height, i)
		}
		wantAnchor := refBlk.timestamp
		if cmp.Branch == "expired" {
			wantAnchor = baseObs.ExpiryInput.ValidBefore
		}
		recomp := blk.timestamp - wantAnchor
		if hdr.Branch != cmp.Branch || hdr.Block != cmp.Height || hdr.BlockTime != blk.timestamp ||
			hdr.Network != baseObs.Network || hdr.MarginSeconds != 60 || hdr.ObservedSeconds != cmp.Age ||
			hdr.Verdict != cmp.Reported || cmp.Reported != cmp.Computed ||
			cmp.Anchor != wantAnchor || recomp != cmp.Age {
			t.Fatalf("margin row %d (%s) cross-check failed", i, cmp.Branch)
		}
		switch cmp.Branch {
		case "expired":
			relCount++
			if blk.authState == nil || *blk.authState {
				t.Fatalf("expired row %d requires authorizationState=false", i)
			}
			wantVerdict := "pending_finality"
			if cmp.Age > 60 {
				wantVerdict = "eligible_under_policy"
			}
			evalPolicyScenarioGo(fmt.Sprintf("captured-expired-%d", cmp.Height), map[string]any{
				"profile":               baseObs.Profile,
				"branch":                "unused_expiry",
				"observedBlock":         float64(blk.height),
				"observedBlockTime":     float64(blk.timestamp),
				"headerObservedSeconds": float64(hdr.ObservedSeconds),
				"validBefore":           float64(baseObs.ExpiryInput.ValidBefore),
				"authorizationState":    false,
				"fullCoverage":          true,
			}, map[string]any{
				"recomputedSeconds":     float64(cmp.Age),
				"reportDisagreement":    false,
				"policyReleaseEligible": cmp.Age > 60,
				"verdict":               wantVerdict,
			})
		case "other_transfer":
			relCount++
			wantVerdict := "pending_finality"
			if cmp.Age > 60 {
				wantVerdict = "eligible_under_policy"
			}
			evalPolicyScenarioGo(fmt.Sprintf("captured-other-transfer-%d", cmp.Height), map[string]any{
				"profile":                            baseObs.Profile,
				"branch":                             "used_for_other_transfer",
				"observedBlock":                      float64(blk.height),
				"observedBlockTime":                  float64(blk.timestamp),
				"headerObservedSeconds":              float64(hdr.ObservedSeconds),
				"eventBlock":                         float64(baseObs.ReferenceEventBlock),
				"eventBlockTime":                     float64(refBlk.timestamp),
				"authorizationState":                 true,
				"matchesNetworkTokenAuthorizerNonce": true,
				"transferMatchesOrder":               false,
			}, map[string]any{
				"recomputedSeconds":     float64(cmp.Age),
				"reportDisagreement":    false,
				"policyReleaseEligible": cmp.Age > 60,
				"verdict":               wantVerdict,
			})
		case "this_payment":
			tpCount++
			checkThisPaymentCase(fmt.Sprintf("captured-this-payment-%d", cmp.Height), map[string]any{
				"profile":               baseObs.Profile,
				"branch":                "this_payment",
				"observedBlock":         float64(blk.height),
				"observedBlockTime":     float64(blk.timestamp),
				"eventBlock":            float64(baseObs.ReferenceEventBlock),
				"eventBlockTime":        float64(refBlk.timestamp),
				"headerObservedSeconds": float64(hdr.ObservedSeconds),
				"comparisonMode":        "arithmetic_time_only",
			}, map[string]any{
				"recomputedSeconds":              float64(cmp.Age),
				"reportDisagreement":             false,
				"marginSatisfied":                cmp.Age > 60,
				"verdict":                        cmp.Computed,
				"exactTransferSelectionVerified": false,
			})
		default:
			t.Fatalf("unexpected branch %s", cmp.Branch)
		}
	}
	if relCount != 5 || tpCount != 2 {
		t.Fatalf("expected 5 release + 2 this_payment comparisons, got %d + %d", relCount, tpCount)
	}
	if len(baseObs.Qualifications) != 5 || len(baseManifest.PreservedQualifications) != 5 {
		t.Fatalf("expected 5 preserved qualifications")
	}
	for i := range baseObs.Qualifications {
		if baseObs.Qualifications[i] != baseManifest.PreservedQualifications[i] {
			t.Fatalf("qualification[%d] drifted between observations.json and manifest.json", i)
		}
	}
	for _, trueFlag := range []string{
		"eightBaseBlockTimestampsVerified",
		"threeAuthorizationStateFalseReadsVerified",
		"sevenMarginCalculationsVerified",
		"fiveReleaseComparisonsEvaluatedUnderStatedAssumptions",
		"twoThisPaymentComparisonsVerifiedArithmetically",
	} {
		if !baseManifest.ClaimSeparation[trueFlag] {
			t.Fatalf("base-margin claimSeparation.%s must be true", trueFlag)
		}
	}
	for _, falseFlag := range []string{
		"exactTransferSelectionVerified",
		"intendedTermsAndOneUnitChangeVerified",
		"protocolFinalityEstablished",
		"durableProvisionalRecheckEstablished",
		"buyerRequestOrSignatureOrExecutionEstablished",
		"buyerReceiptOrBodyFidelityEstablished",
		"liveRecoveryOrCancellationEstablished",
		"vendorProfileIdImplied",
	} {
		if baseManifest.ClaimSeparation[falseFlag] {
			t.Fatalf("base-margin claimSeparation.%s must remain false", falseFlag)
		}
	}
	// Captured-evidence negative controls in Go (mirroring TS NC-1..NC-6)
	evalPolicyScenarioGo("captured-nc-expired-auth-true", map[string]any{
		"profile":            baseObs.Profile,
		"branch":             "unused_expiry",
		"observedBlock":      float64(74504410),
		"observedBlockTime":  float64(blkMap[74504410].timestamp),
		"validBefore":        float64(baseObs.ExpiryInput.ValidBefore),
		"authorizationState": true,
		"fullCoverage":       true,
	}, map[string]any{
		"policyReleaseEligible": false,
		"verdict":               "unresolved",
	})
	for _, h := range []int64{74504670, 74504677} {
		checkThisPaymentCase(fmt.Sprintf("captured-nc-unverified-full-match-%d", h), map[string]any{
			"profile":           baseObs.Profile,
			"branch":            "this_payment",
			"observedBlock":     float64(h),
			"observedBlockTime": float64(blkMap[h].timestamp),
			"eventBlock":        float64(baseObs.ReferenceEventBlock),
			"eventBlockTime":    float64(refBlk.timestamp),
			"comparisonMode":    "full_payment_match",
		}, map[string]any{
			"verdict":                        "unresolved",
			"marginSatisfied":                false,
			"exactTransferSelectionVerified": false,
		})
	}
	checkThisPaymentCase("captured-nc-amount-mismatch-62", map[string]any{
		"profile":                            baseObs.Profile,
		"branch":                             "this_payment",
		"observedBlock":                      float64(74504677),
		"observedBlockTime":                  float64(blkMap[74504677].timestamp),
		"eventBlock":                         float64(baseObs.ReferenceEventBlock),
		"eventBlockTime":                     float64(refBlk.timestamp),
		"comparisonMode":                     "full_payment_match",
		"authorizationState":                 true,
		"matchesNetworkTokenAuthorizerNonce": true,
		"transferMatchesOrder":               false,
	}, map[string]any{
		"verdict":                        "unresolved",
		"marginSatisfied":                false,
		"exactTransferSelectionVerified": false,
	})
	checkThisPaymentCase("captured-nc-header-disagreement-60", map[string]any{
		"profile":               baseObs.Profile,
		"branch":                "this_payment",
		"observedBlock":         float64(74504670),
		"observedBlockTime":     float64(blkMap[74504670].timestamp),
		"eventBlock":            float64(baseObs.ReferenceEventBlock),
		"eventBlockTime":        float64(refBlk.timestamp),
		"headerObservedSeconds": float64(62),
		"comparisonMode":        "arithmetic_time_only",
	}, map[string]any{
		"recomputedSeconds":  float64(60),
		"reportDisagreement": true,
		"verdict":            "paid_provisional",
		"marginSatisfied":    false,
	})
	checkThisPaymentCase("captured-nc-wall-clock-drift-60", map[string]any{
		"profile":           baseObs.Profile,
		"branch":            "this_payment",
		"observedBlock":     float64(74504670),
		"observedBlockTime": float64(blkMap[74504670].timestamp),
		"eventBlock":        float64(baseObs.ReferenceEventBlock),
		"eventBlockTime":    float64(refBlk.timestamp),
		"localTime":         float64(blkMap[74504670].timestamp + 250),
		"comparisonMode":    "arithmetic_time_only",
	}, map[string]any{
		"recomputedSeconds": float64(60),
		"verdict":           "paid_provisional",
		"marginSatisfied":   false,
	})
	checkThisPaymentCase("captured-nc-future-event-block-62", map[string]any{
		"profile":           baseObs.Profile,
		"branch":            "this_payment",
		"observedBlock":     float64(74504677),
		"observedBlockTime": float64(blkMap[74504677].timestamp),
		"eventBlock":        float64(74504678),
		"eventBlockTime":    float64(refBlk.timestamp),
		"comparisonMode":    "arithmetic_time_only",
	}, map[string]any{
		"verdict":         "unresolved",
		"marginSatisfied": false,
	})

	// 7. Separate offline FZDL v2 historical evidence structural, CBOR, Merkle leaf, continuity & commitment verification
	fzdlDir := filepath.Join(specDir, "evidence", "fzdl-v2-2026-12-22")
	var manifest struct {
		Schema                 string `json:"schema"`
		EvidenceClassification struct {
			ExecutionMode                       string `json:"executionMode"`
			CountsTowardIndependentRecoveryRuns bool   `json:"countsTowardIndependentRecoveryRuns"`
		} `json:"evidenceClassification"`
		HistoricalContinuityPin struct {
			HistoricalTx            string `json:"historicalTx"`
			ExpectedPublicKeySHA256 string `json:"expectedPublicKeySha256"`
			ExpectedSender          string `json:"expectedSender"`
		} `json:"historicalContinuityPin"`
		ExpectedAnchors struct {
			ConcordiumGenesis         string `json:"concordiumGenesis"`
			ConcordiumTx              string `json:"concordiumTx"`
			ConcordiumBlock           string `json:"concordiumBlock"`
			ConcordiumBlockHeight     int    `json:"concordiumBlockHeight"`
			Day                       string `json:"day"`
			FzdlVersion               int    `json:"fzdlVersion"`
			RecordCount               int    `json:"recordCount"`
			RecordKey                 string `json:"recordKey"`
			LeafAndRootSHA256         string `json:"leafAndRootSha256"`
			OnChainPqCommitmentSHA256 string `json:"onChainPqCommitmentSha256"`
			ReportedAnswerBodySHA256  string `json:"reportedAnswerBodySha256"`
			SupplementalBaseTx        string `json:"supplementalBaseTx"`
			SupplementalBaseChainID   int    `json:"supplementalBaseChainId"`
			SupplementalBaseHeight    int    `json:"supplementalBaseHeight"`
		} `json:"expectedAnchors"`
		ClaimSeparation map[string]bool `json:"claimSeparation"`
		Files           map[string]struct {
			SHA256 string `json:"sha256"`
			Bytes  int    `json:"bytes"`
		} `json:"files"`
	}
	if err := json.Unmarshal([]byte(readUtf8LfGo(t, fzdlDir, "manifest.json")), &manifest); err != nil {
		t.Fatalf("parse FZDL manifest: %v", err)
	}
	if manifest.EvidenceClassification.ExecutionMode != "captured-public-evidence" ||
		manifest.EvidenceClassification.CountsTowardIndependentRecoveryRuns {
		t.Fatalf("FZDL v2 evidence classification must stay separate from independent recovery runs")
	}
	for fname, meta := range manifest.Files {
		raw := []byte(readUtf8LfGo(t, fzdlDir, fname))
		if len(raw) != meta.Bytes || sha256HexBytesGo(raw) != meta.SHA256 {
			t.Fatalf("FZDL file %s integrity mismatch", fname)
		}
	}
	var proof struct {
		Key    string          `json:"key"`
		Record json.RawMessage `json:"record"`
		Leaf   string          `json:"leaf"`
		Path   []any           `json:"path"`
		Root   string          `json:"root"`
		Day    string          `json:"day"`
		Count  int             `json:"count"`
	}
	if err := json.Unmarshal([]byte(readUtf8LfGo(t, fzdlDir, "record.json")), &proof); err != nil {
		t.Fatalf("parse FZDL record.json: %v", err)
	}
	var pqDoc struct {
		Kind          string `json:"kind"`
		Day           string `json:"day"`
		Root          string `json:"root"`
		Tx            string `json:"tx"`
		PqCosignature struct {
			DomainPrefix           string `json:"domainPrefix"`
			ClassicalPayloadDigest string `json:"classicalPayloadDigest"`
			PublicKeyBase64Url     string `json:"publicKeyBase64Url"`
			SignatureBase64Url     string `json:"signatureBase64Url"`
			KeyID                  string `json:"keyId"`
		} `json:"pq_cosignature"`
		OnChain struct {
			Version int    `json:"version"`
			Pq      string `json:"pq"`
			Binds   bool   `json:"binds"`
		} `json:"on_chain"`
	}
	if err := json.Unmarshal([]byte(readUtf8LfGo(t, fzdlDir, "pq.json")), &pqDoc); err != nil {
		t.Fatalf("parse FZDL pq.json: %v", err)
	}
	var chainDoc struct {
		Genesis string `json:"genesis"`
		Current struct {
			Tx            string `json:"tx"`
			Block         string `json:"block"`
			Height        int    `json:"height"`
			Sender        string `json:"sender"`
			Finalized     bool   `json:"finalized"`
			Type          string `json:"type"`
			RegisteredHex string `json:"registeredHex"`
		} `json:"current"`
		Previous struct {
			Tx            string `json:"tx"`
			Sender        string `json:"sender"`
			Finalized     bool   `json:"finalized"`
			RegisteredHex string `json:"registeredHex"`
		} `json:"previous"`
	}
	if err := json.Unmarshal([]byte(readUtf8LfGo(t, fzdlDir, "concordium-read.json")), &chainDoc); err != nil {
		t.Fatalf("parse FZDL concordium-read.json: %v", err)
	}
	var baseDoc struct {
		TransactionHash       string `json:"transactionHash"`
		Status                string `json:"status"`
		ChainID               int    `json:"chainId"`
		Height                int    `json:"height"`
		FinalizedHeightAtRead int    `json:"finalizedHeightAtRead"`
	}
	if err := json.Unmarshal([]byte(readUtf8LfGo(t, fzdlDir, "base-read.json")), &baseDoc); err != nil {
		t.Fatalf("parse FZDL base-read.json: %v", err)
	}
	var histFzti struct {
		RegisterData struct {
			Tx      string `json:"tx"`
			DataHex string `json:"dataHex"`
		} `json:"registerData"`
		Anchor struct {
			PqCosignature struct {
				KeyID              string `json:"keyId"`
				PublicKeyBase64Url string `json:"publicKeyBase64Url"`
			} `json:"pq_cosignature"`
		} `json:"anchor"`
	}
	if err := json.Unmarshal([]byte(readUtf8LfGo(t, "..", "..", "..", "spec", "v1.2", "vectors", "fizzl-fzti-v4-2026-12-19.json")), &histFzti); err != nil {
		t.Fatalf("parse Dec 19 FZTI v4 fixture: %v", err)
	}

	// Single-leaf Merkle root preserving exact wire field order
	leafInput := append([]byte{0x00}, []byte(fmt.Sprintf(`[%q,%s]`, proof.Key, string(proof.Record)))...)
	computedLeaf := sha256HexBytesGo(leafInput)
	exp := manifest.ExpectedAnchors
	if computedLeaf != exp.LeafAndRootSHA256 || proof.Leaf != computedLeaf || proof.Root != computedLeaf || len(proof.Path) != 0 || proof.Count != 1 {
		t.Fatalf("FZDL leaf/root mismatch: got %s want %s", computedLeaf, exp.LeafAndRootSHA256)
	}
	// Negative control: lexicographically reordered record fields MUST change leaf hash!
	var unsortedMap map[string]any
	if err := json.Unmarshal(proof.Record, &unsortedMap); err != nil {
		t.Fatalf("unmarshal record map: %v", err)
	}
	reorderedBytes, _ := json.Marshal(unsortedMap)
	reorderedLeaf := sha256HexBytesGo(append([]byte{0x00}, []byte(fmt.Sprintf(`[%q,%s]`, proof.Key, string(reorderedBytes)))...))
	if reorderedLeaf == computedLeaf {
		t.Fatalf("reordered FZDL record fields must produce a distinct leaf hash")
	}

	// CBOR RegisterData decoding & continuity with Dec 19 FZTI v4
	decodedCur, err := decodeCborTextRegisterDataGo(chainDoc.Current.RegisteredHex)
	if err != nil {
		t.Fatalf("decode current CBOR: %v", err)
	}
	if decodedCur["root"] != computedLeaf || decodedCur["pq"] != exp.OnChainPqCommitmentSHA256 || decodedCur["day"] != exp.Day || !chainDoc.Current.Finalized {
		t.Fatalf("FZDL on-chain CBOR anchor mismatch: %#v", decodedCur)
	}
	if chainDoc.Previous.Tx != histFzti.RegisterData.Tx ||
		chainDoc.Previous.RegisteredHex != histFzti.RegisterData.DataHex ||
		chainDoc.Current.Sender != manifest.HistoricalContinuityPin.ExpectedSender ||
		chainDoc.Current.Sender != chainDoc.Previous.Sender {
		t.Fatalf("Dec 19 FZTI v4 continuity check failed")
	}

	// Public key hash continuity & on-chain pq = SHA-256(root || sig) commitment + tamper check
	pkBytes, err := base64.RawURLEncoding.DecodeString(pqDoc.PqCosignature.PublicKeyBase64Url)
	if err != nil || len(pkBytes) != 1952 || sha256HexBytesGo(pkBytes) != manifest.HistoricalContinuityPin.ExpectedPublicKeySHA256 {
		t.Fatalf("FZDL ML-DSA-65 public key continuity check failed")
	}
	sigBytes, err := base64.RawURLEncoding.DecodeString(pqDoc.PqCosignature.SignatureBase64Url)
	if err != nil || len(sigBytes) != 3309 {
		t.Fatalf("FZDL ML-DSA-65 signature byte length check failed")
	}
	rootRaw, _ := hex.DecodeString(computedLeaf)
	pqCommit := sha256HexBytesGo(append(append([]byte{}, rootRaw...), sigBytes...))
	if pqCommit != exp.OnChainPqCommitmentSHA256 || pqDoc.OnChain.Pq != pqCommit {
		t.Fatalf("on-chain pq commitment mismatch: got %s want %s", pqCommit, exp.OnChainPqCommitmentSHA256)
	}
	tamperedSig := append([]byte{}, sigBytes...)
	tamperedSig[0] ^= 0x01
	if sha256HexBytesGo(append(append([]byte{}, rootRaw...), tamperedSig...)) == pqCommit {
		t.Fatalf("tampered signature must change on-chain pq commitment")
	}

	// Supplemental Base corroboration & strict claim separation
	if baseDoc.TransactionHash != exp.SupplementalBaseTx || baseDoc.ChainID != exp.SupplementalBaseChainID || baseDoc.Status != "0x1" || baseDoc.Height > baseDoc.FinalizedHeightAtRead {
		t.Fatalf("supplemental Base snapshot check failed")
	}
	if !manifest.ClaimSeparation["deliveryRecordAndInclusionVerified"] ||
		manifest.ClaimSeparation["paymentSettlementEstablished"] ||
		manifest.ClaimSeparation["buyerReceiptOrBodyFidelityEstablished"] ||
		manifest.ClaimSeparation["buyerEntitlementGranted"] ||
		manifest.ClaimSeparation["handlerExecutionCountEstablished"] ||
		manifest.ClaimSeparation["recoveryOrRefundEstablished"] ||
		manifest.ClaimSeparation["linkedToAgentOsFizzlTestnetRun"] {
		t.Fatalf("FZDL v2 claimSeparation flags violated: %#v", manifest.ClaimSeparation)
	}

	t.Logf("PASS Go v6 conformance: 20/20 case declarations, 5 sealed profiles, 11 binding mutations, 10 EIP-3009 uncertainty & regression fixtures, 3 sealed illustrative rail policies, 28 proposed #4774 policy/finality/recheck/mirror scenarios + 10 shared policy negative controls + 10 this_payment comparisons + 8 this_payment negative controls, separate Base Mainnet margin evidence (8/8 blocks, 3/3 authState=false, 7/7 margins, 5/5 qualifications), and separate FZDL v2 offline structural/commitment checks.")
}
