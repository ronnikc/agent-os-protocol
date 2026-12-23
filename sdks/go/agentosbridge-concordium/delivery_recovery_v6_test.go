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
	Event         string `json:"event"`
	Network       string `json:"network"`
	Token         string `json:"token"`
	Authorizer    string `json:"authorizer"`
	Nonce         string `json:"nonce"`
	TxHash        string `json:"txHash"`
	TransferTo    string `json:"transferTo"`
	TransferValue string `json:"transferValue"`
	Finalized     bool   `json:"finalized"`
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
		BlockTimeSec       *int64 `json:"blockTimeSec"`
		Finalized          *bool  `json:"finalized"`
		StaleChainSnapshot *bool  `json:"staleChainSnapshot"`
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
	if fx.ChainClock.Finalized == nil || fx.ChainClock.StaleChainSnapshot == nil ||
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

	var matchingTarget []v6Eip3009Event
	for _, ev := range *fx.ChainRead.Events {
		if !ev.Finalized {
			continue
		}
		if strings.EqualFold(ev.Network, fx.Authorization.Network) &&
			strings.EqualFold(ev.Token, fx.Authorization.Token) &&
			strings.EqualFold(ev.Authorizer, fx.Authorization.From) &&
			strings.EqualFold(ev.Nonce, fx.Authorization.Nonce) {
			matchingTarget = append(matchingTarget, ev)
		}
	}

	if !*fx.ChainRead.AuthorizationState {
		if len(matchingTarget) > 0 {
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
	for _, ev := range matchingTarget {
		if ev.Event == "AuthorizationUsed" &&
			strings.EqualFold(ev.TransferTo, fx.Authorization.To) &&
			ev.TransferValue == fx.Authorization.Value {
			usedCount++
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
			SelliksssClearanceComparison struct {
				CountedAsAgentOsResult bool `json:"countedAsAgentOsResult"`
			} `json:"selliksssClearanceComparison"`
		} `json:"evidenceCatalog"`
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

	// 6. All 9 EIP-3009 settlement uncertainty, false-match, missing/contradictory evidence & association fixtures
	if len(pack.Eip3009SettlementUncertainty.Fixtures) != 9 {
		t.Fatalf("expected 9 EIP-3009 fixtures, got %d", len(pack.Eip3009SettlementUncertainty.Fixtures))
	}
	var usedFixture, expiredFixture v6Eip3009Fixture
	for _, fx := range pack.Eip3009SettlementUncertainty.Fixtures {
		if fx.ID == "eip3009-authorization-used" {
			usedFixture = fx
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
			fxTrue := fx
			tBool := true
			fxTrue.ChainRead.AuthorizationState = &tBool
			decTrue := evaluateEip3009V6Go(fxTrue)
			if decTrue.SettlementState != "unresolved_ambiguous_state" || decTrue.HTTPStatus != 503 {
				t.Fatalf("V6-15.eip3009-false-match false-matched when authorizationState=true: %+v", decTrue)
			}
		}
	}
	// Missing/malformed negative controls in Go (omitted authorizationState & lookupCoveredThrough > blockTimeSec)
	omittedAuthFx := expiredFixture
	omittedAuthFx.ChainRead.AuthorizationState = nil
	if dec := evaluateEip3009V6Go(omittedAuthFx); dec.EligibleForRelease || dec.HTTPStatus != 503 || dec.SettlementState != "unresolved_missing_or_malformed_evidence" {
		t.Fatalf("omitted authorizationState must retain reservation, got %+v", dec)
	}
	contradictoryClockFx := expiredFixture
	futureCovered := *expiredFixture.ChainClock.BlockTimeSec + 60
	contradictoryClockFx.ChainRead.LookupCoveredThroughSec = &futureCovered
	if dec := evaluateEip3009V6Go(contradictoryClockFx); dec.EligibleForRelease || dec.HTTPStatus != 503 || dec.SettlementState != "unresolved_contradictory_state" {
		t.Fatalf("lookupCoveredThrough > blockTimeSec must retain reservation, got %+v", dec)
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

	t.Logf("PASS Go v6 conformance: 20/20 case declarations, 5 sealed profiles, 11 binding mutations, 9 EIP-3009 uncertainty & regression fixtures, and separate FZDL v2 offline structural/commitment checks.")
}
