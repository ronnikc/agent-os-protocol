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
	"time"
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

var v6HexHash64Re = regexp.MustCompile(`^0x[0-9a-fA-F]{64}$`)

type v6Eip3009Fixture struct {
	ID         string `json:"id"`
	CaseID     string `json:"caseId"`
	Subcase    string `json:"subcase"`
	ChainClock struct {
		BlockTag            *string `json:"blockTag"`
		ObservedBlockHeight *int64  `json:"observedBlockHeight"`
		BlockHash           *string `json:"blockHash"`
		BlockTimeSec        *int64  `json:"blockTimeSec"`
		Finalized           *bool   `json:"finalized"`
		StaleChainSnapshot  *bool   `json:"staleChainSnapshot"`
	} `json:"chainClock"`
	Authorization v6Eip3009Authorization `json:"authorization"`
	ChainRead     struct {
		BlockTag                *string           `json:"blockTag"`
		ObservedBlockHeight     *int64            `json:"observedBlockHeight"`
		BlockHash               *string           `json:"blockHash"`
		QueriedNetwork          *string           `json:"queriedNetwork"`
		QueriedToken            *string           `json:"queriedToken"`
		QueriedAuthorizer       *string           `json:"queriedAuthorizer"`
		QueriedNonce            *string           `json:"queriedNonce"`
		AmbiguousQueryIdentity  *bool             `json:"ambiguousQueryIdentity"`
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

	// Rule 0b (#8058881237): Finalized RPC block-tag and same-finalized-block binding checks.
	validateBlockTag := func(tag *string, claimedFinalized bool) string {
		if tag == nil {
			return ""
		}
		switch *tag {
		case "finalized":
			return ""
		case "latest", "safe", "pending", "earliest":
			if claimedFinalized {
				return "unresolved_contradictory_state"
			}
			return "unknown"
		default:
			return "unresolved_missing_or_malformed_evidence"
		}
	}
	if errState := validateBlockTag(fx.ChainClock.BlockTag, *fx.ChainClock.Finalized); errState != "" {
		return retainEip3009Go(errState)
	}
	if errState := validateBlockTag(fx.ChainRead.BlockTag, *fx.ChainRead.Finalized); errState != "" {
		return retainEip3009Go(errState)
	}
	if fx.ChainRead.ObservedBlockHeight != nil {
		if *fx.ChainRead.ObservedBlockHeight <= 0 {
			return retainEip3009Go("unresolved_missing_or_malformed_evidence")
		}
		if *fx.ChainRead.ObservedBlockHeight != *fx.ChainClock.ObservedBlockHeight {
			return retainEip3009Go("unresolved_contradictory_state")
		}
	}
	if fx.ChainClock.BlockHash != nil || fx.ChainRead.BlockHash != nil {
		if fx.ChainClock.BlockHash == nil ||
			fx.ChainRead.BlockHash == nil ||
			!v6HexHash64Re.MatchString(*fx.ChainClock.BlockHash) ||
			!v6HexHash64Re.MatchString(*fx.ChainRead.BlockHash) {
			return retainEip3009Go("unresolved_missing_or_malformed_evidence")
		}
		if !strings.EqualFold(*fx.ChainClock.BlockHash, *fx.ChainRead.BlockHash) {
			return retainEip3009Go("unresolved_contradictory_state")
		}
	}

	// Rule 0c (#8062518297): Explicit queried (network, token, authorizer, nonce) identity binding.
	v6EvmAddrRe := regexp.MustCompile(`^0x[0-9a-fA-F]{40}$`)
	if fx.ChainRead.AmbiguousQueryIdentity != nil && *fx.ChainRead.AmbiguousQueryIdentity {
		return retainEip3009Go("unresolved_missing_or_malformed_evidence")
	}
	if fx.ChainRead.QueriedNetwork != nil ||
		fx.ChainRead.QueriedToken != nil ||
		fx.ChainRead.QueriedAuthorizer != nil ||
		fx.ChainRead.QueriedNonce != nil {
		if fx.ChainRead.QueriedNetwork == nil || strings.TrimSpace(*fx.ChainRead.QueriedNetwork) == "" ||
			fx.ChainRead.QueriedToken == nil || !v6EvmAddrRe.MatchString(strings.TrimSpace(*fx.ChainRead.QueriedToken)) ||
			fx.ChainRead.QueriedAuthorizer == nil || !v6EvmAddrRe.MatchString(strings.TrimSpace(*fx.ChainRead.QueriedAuthorizer)) ||
			fx.ChainRead.QueriedNonce == nil || !v6HexHash64Re.MatchString(strings.TrimSpace(*fx.ChainRead.QueriedNonce)) {
			return retainEip3009Go("unresolved_missing_or_malformed_evidence")
		}
		if !strings.EqualFold(strings.TrimSpace(*fx.ChainRead.QueriedNetwork), strings.TrimSpace(fx.Authorization.Network)) ||
			!strings.EqualFold(strings.TrimSpace(*fx.ChainRead.QueriedToken), strings.TrimSpace(fx.Authorization.Token)) ||
			!strings.EqualFold(strings.TrimSpace(*fx.ChainRead.QueriedAuthorizer), strings.TrimSpace(fx.Authorization.From)) ||
			!strings.EqualFold(strings.TrimSpace(*fx.ChainRead.QueriedNonce), strings.TrimSpace(fx.Authorization.Nonce)) {
			return retainEip3009Go("unresolved_contradictory_state")
		}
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
			FizzlBaseRecheckObservations struct {
				ExecutionMode                       string         `json:"executionMode"`
				EvidenceSource                      string         `json:"evidenceSource"`
				ObservationsSHA256Lf                string         `json:"observationsSha256Lf"`
				CountedAsAgentOsResult              bool           `json:"countedAsAgentOsResult"`
				CountsTowardIndependentRecoveryRuns bool           `json:"countsTowardIndependentRecoveryRuns"`
				AdditionalLiveRecoveryCases         int            `json:"additionalLiveRecoveryCases"`
				Observed                            map[string]any `json:"observed"`
				Qualifications                      []string       `json:"qualifications"`
			} `json:"fizzlBaseRecheckObservations"`
			FizzlBaseLiveReplayObservations struct {
				ExecutionMode                       string         `json:"executionMode"`
				EvidenceSource                      string         `json:"evidenceSource"`
				ObservationsSHA256Lf                string         `json:"observationsSha256Lf"`
				CorrectionsSHA256Lf                 string         `json:"correctionsSha256Lf"`
				CountedAsAgentOsResult              bool           `json:"countedAsAgentOsResult"`
				CountsTowardIndependentRecoveryRuns bool           `json:"countsTowardIndependentRecoveryRuns"`
				AdditionalLiveRecoveryCases         int            `json:"additionalLiveRecoveryCases"`
				Observed                            map[string]any `json:"observed"`
			} `json:"fizzlBaseLiveReplayObservations"`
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
		V605AuthorizationReuse struct {
			Status   string                    `json:"status"`
			Profiles map[string]map[string]any `json:"profiles"`
			Cases    []struct {
				ID     string         `json:"id"`
				Given  map[string]any `json:"given"`
				Expect map[string]any `json:"expect"`
			} `json:"cases"`
		} `json:"v605AuthorizationReuse"`
		DurableRecoveryLifecycle struct {
			Status                  string `json:"status"`
			ProvisionalRecheckCases []struct {
				ID     string         `json:"id"`
				Given  map[string]any `json:"given"`
				Expect map[string]any `json:"expect"`
			} `json:"provisionalRecheckCases"`
			ExpiredUnknownTombstoneCases []struct {
				ID     string         `json:"id"`
				Given  map[string]any `json:"given"`
				Expect map[string]any `json:"expect"`
			} `json:"expiredUnknownTombstoneCases"`
			DualRetentionCases []struct {
				ID     string         `json:"id"`
				Given  map[string]any `json:"given"`
				Expect map[string]any `json:"expect"`
			} `json:"dualRetentionCases"`
			FizzlDeclaredRetentionCases []struct {
				ID     string         `json:"id"`
				Given  map[string]any `json:"given"`
				Expect map[string]any `json:"expect"`
			} `json:"fizzlDeclaredRetentionCases"`
			FizzlThreeStageRetentionCases []struct {
				ID     string         `json:"id"`
				Given  map[string]any `json:"given"`
				Expect map[string]any `json:"expect"`
			} `json:"fizzlThreeStageRetentionCases"`
		} `json:"durableRecoveryLifecycle"`
		PerVerdictEvidenceGrading struct {
			Status           string `json:"status"`
			VerdictGradeCases []struct {
				ID     string         `json:"id"`
				Given  map[string]any `json:"given"`
				Expect map[string]any `json:"expect"`
			} `json:"verdictGradeCases"`
			DefinitionChangeResetCases []struct {
				ID     string         `json:"id"`
				Given  map[string]any `json:"given"`
				Expect map[string]any `json:"expect"`
			} `json:"definitionChangeResetCases"`
		} `json:"perVerdictEvidenceGrading"`
		TransportParityScenarios struct {
			Status         string                    `json:"status"`
			TransportRules map[string]map[string]any `json:"transportRules"`
			Cases          []struct {
				ID     string         `json:"id"`
				Given  map[string]any `json:"given"`
				Expect map[string]any `json:"expect"`
			} `json:"cases"`
		} `json:"transportParityScenarios"`
		ConcordiumPreFinality402Exception struct {
			Status string `json:"status"`
			Cases  []struct {
				ID     string         `json:"id"`
				Given  map[string]any `json:"given"`
				Expect map[string]any `json:"expect"`
			} `json:"cases"`
		} `json:"concordiumPreFinality402Exception"`
		ClientRecoveryLedgerProfile struct {
			Status        string `json:"status"`
			ExecutionMode string `json:"executionMode"`
			Cases         []struct {
				ID     string         `json:"id"`
				Given  map[string]any `json:"given"`
				Expect map[string]any `json:"expect"`
			} `json:"cases"`
		} `json:"clientRecoveryLedgerProfile"`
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
	recheckCat := pack.EvidenceCatalog.FizzlBaseRecheckObservations
	if recheckCat.ExecutionMode != "captured-public-evidence" ||
		recheckCat.CountedAsAgentOsResult ||
		recheckCat.CountsTowardIndependentRecoveryRuns ||
		recheckCat.AdditionalLiveRecoveryCases != 0 ||
		len(recheckCat.Qualifications) != 5 {
		t.Fatalf("fizzlBaseRecheckObservations catalog metadata violated: %+v", recheckCat)
	}
	if val, present := recheckCat.Observed["buyerReceipt"]; !present || val != nil {
		t.Fatalf("fizzlBaseRecheckObservations.observed.buyerReceipt must be JSON null, got %#v", val)
	}
	if svCnt, ok := asInt64MapGo(recheckCat.Observed, "settlementVanishedLiveCount"); !ok || svCnt != 0 {
		t.Fatalf("fizzlBaseRecheckObservations.observed.settlementVanishedLiveCount must be 0")
	}
	if addedLive, ok := asInt64MapGo(recheckCat.Observed, "liveRecoveryCasesAdded"); !ok || addedLive != 0 {
		t.Fatalf("fizzlBaseRecheckObservations.observed.liveRecoveryCasesAdded must be 0")
	}
	liveReplayCat := pack.EvidenceCatalog.FizzlBaseLiveReplayObservations
	if liveReplayCat.ExecutionMode != "captured-public-evidence" ||
		liveReplayCat.CountedAsAgentOsResult ||
		liveReplayCat.CountsTowardIndependentRecoveryRuns ||
		liveReplayCat.AdditionalLiveRecoveryCases != 0 ||
		liveReplayCat.ObservationsSHA256Lf != "ff306ea134ab5aaf0342464f79cfa697fc64691cb363880e64a23598e69961b1" ||
		liveReplayCat.CorrectionsSHA256Lf != "dfe5875842f77e941fd952653948762622fe7087a31c6ffabb585a086329c1f5" {
		t.Fatalf("fizzlBaseLiveReplayObservations catalog metadata violated: %+v", liveReplayCat)
	}
	if pCnt, ok := asInt64MapGo(liveReplayCat.Observed, "purchasesVerified"); !ok || pCnt != 5 {
		t.Fatalf("fizzlBaseLiveReplayObservations.observed.purchasesVerified must be 5")
	}
	if cCnt, ok := asInt64MapGo(liveReplayCat.Observed, "consumedOriginalAuthorizations"); !ok || cCnt != 5 {
		t.Fatalf("fizzlBaseLiveReplayObservations.observed.consumedOriginalAuthorizations must be 5")
	}
	if rCnt, ok := asInt64MapGo(liveReplayCat.Observed, "unusedReplacementAuthorizationsAfterExpiry"); !ok || rCnt != 4 {
		t.Fatalf("fizzlBaseLiveReplayObservations.observed.unusedReplacementAuthorizationsAfterExpiry must be 4")
	}
	if extra, ok := asInt64MapGo(liveReplayCat.Observed, "additionalOutgoingTransfers"); !ok || extra != 0 {
		t.Fatalf("fizzlBaseLiveReplayObservations.observed.additionalOutgoingTransfers must be 0")
	}
	if red, ok := asBoolMapGo(liveReplayCat.Observed, "walletAddressesAndRawNoncesRedacted"); !ok || !red {
		t.Fatalf("fizzlBaseLiveReplayObservations.observed.walletAddressesAndRawNoncesRedacted must be true")
	}
	if wireObs, ok := asBoolMapGo(liveReplayCat.Observed, "fizzlReportedApplicationBehaviorsObservedOnWireByAgentOs"); !ok || wireObs {
		t.Fatalf("fizzlBaseLiveReplayObservations.observed.fizzlReportedApplicationBehaviorsObservedOnWireByAgentOs must be false")
	}
	if unpaidInRun, ok := asBoolMapGo(liveReplayCat.Observed, "unpaidRetentionExpiredProbesPresentInRun51668237938"); !ok || unpaidInRun {
		t.Fatalf("fizzlBaseLiveReplayObservations.observed.unpaidRetentionExpiredProbesPresentInRun51668237938 must be false")
	}
	if addedLive, ok := asInt64MapGo(liveReplayCat.Observed, "liveRecoveryCasesAdded"); !ok || addedLive != 0 {
		t.Fatalf("fizzlBaseLiveReplayObservations.observed.liveRecoveryCasesAdded must be 0")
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
	// #8058881237 direct EIP-3009 negative controls: non-finalized RPC tag & mismatched block height/hash
	latestTagStr := "latest"
	finalizedTagStr := "finalized"
	hashA := "0x1050105010501050105010501050105010501050105010501050105010501050"
	hashB := "0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef"
	latestTagFx := cloneEip3009FixtureGo(t, expiredFixture)
	latestTagFx.ChainClock.BlockTag = &latestTagStr
	latestTagFx.ChainRead.BlockTag = &latestTagStr
	if dec := evaluateEip3009V6Go(latestTagFx); dec.EligibleForRelease || dec.HTTPStatus != 503 || dec.SettlementState != "unresolved_contradictory_state" {
		t.Fatalf("latest blockTag with finalized=true must stay unresolved, got %+v", dec)
	}
	diffHeightFx := cloneEip3009FixtureGo(t, expiredFixture)
	diffHeightVal := *expiredFixture.ChainClock.ObservedBlockHeight - 1
	diffHeightFx.ChainClock.BlockTag = &finalizedTagStr
	diffHeightFx.ChainRead.BlockTag = &finalizedTagStr
	diffHeightFx.ChainRead.ObservedBlockHeight = &diffHeightVal
	if dec := evaluateEip3009V6Go(diffHeightFx); dec.EligibleForRelease || dec.HTTPStatus != 503 || dec.SettlementState != "unresolved_contradictory_state" {
		t.Fatalf("mismatched chainRead.observedBlockHeight must stay unresolved, got %+v", dec)
	}
	diffHashFx := cloneEip3009FixtureGo(t, expiredFixture)
	diffHashFx.ChainClock.BlockTag = &finalizedTagStr
	diffHashFx.ChainRead.BlockTag = &finalizedTagStr
	diffHashFx.ChainClock.BlockHash = &hashA
	diffHashFx.ChainRead.BlockHash = &hashB
	if dec := evaluateEip3009V6Go(diffHashFx); dec.EligibleForRelease || dec.HTTPStatus != 503 || dec.SettlementState != "unresolved_contradictory_state" {
		t.Fatalf("mismatched blockHash must stay unresolved, got %+v", dec)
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

	// 6e. Generalized V6-05 authorization reuse (3 profiles, 16 cases incl. contradictory fresh-challenge & branch-consistent risk finding controls) in Go
	if len(pack.V605AuthorizationReuse.Profiles) != 3 || len(pack.V605AuthorizationReuse.Cases) != 16 {
		t.Fatalf("expected 3 V6-05 profiles and 16 cases, got %d / %d", len(pack.V605AuthorizationReuse.Profiles), len(pack.V605AuthorizationReuse.Cases))
	}
	usedReasonCodesGo := map[string]bool{
		"payment_already_used":                              true,
		"authorization_already_used_under_other_identifier": true,
		"payment_retention_expired_unknown":                 true,
		"payment_in_use":                                    true,
	}
	for _, sc := range pack.V605AuthorizationReuse.Cases {
		g := sc.Given
		e := sc.Expect
		profID, _ := asStrMapGo(g, "reuseProfileId")
		prof := pack.V605AuthorizationReuse.Profiles[profID]
		if prof == nil {
			t.Fatalf("V6-05 case %s unknown profile %s", sc.ID, profID)
		}
		branch, _ := asStrMapGo(g, "timingBranch")
		obsStatus, _ := asInt64MapGo(g, "observedStatus")
		obsErr, hasErr := asStrMapGo(g, "observedError")
		retryAfter, hasRetryAfter := asInt64MapGo(g, "retryAfterSeconds")
		doNotAutoRepay, _ := asBoolMapGo(g, "doNotAutoRepay")
		charged, hasCharged := asBoolMapGo(g, "chargedForThisRequest")
		ptr, _ := asStrMapGo(g, "settlementPointer")
		newChal, _ := asBoolMapGo(g, "newChallengeIssued")
		addSettle, _ := asInt64MapGo(g, "additionalSettlements")
		addRuns, _ := asInt64MapGo(g, "additionalHandlerRuns")
		retWin, hasRetWin := asInt64MapGo(g, "retentionWindowStatedSeconds")

		zeroSettle := addSettle == 0
		zeroExec := addRuns == 0
		preMap := prof["preSettlement"].(map[string]any)
		postMap := prof["postSettlement"].(map[string]any)
		preAllowChal, _ := asBoolMapGo(preMap, "allowNewChallenge")
		postAllowChal, _ := asBoolMapGo(postMap, "allowNewChallenge")
		fac409, _ := asBoolMapGo(prof, "facilitatorRefusedRaceMappedTo409")
		hasContradictoryChal := newChal && obsStatus != 402

		matched := false
		switch branch {
		case "pre_settlement":
			expSt, _ := asInt64MapGo(preMap, "expectedStatus")
			expErr, _ := asStrMapGo(preMap, "expectedError")
			reqRA, _ := asBoolMapGo(preMap, "requireRetryAfter")
			matched = obsStatus == expSt &&
				obsErr == expErr &&
				(!reqRA || (hasRetryAfter && retryAfter > 0)) &&
				!hasContradictoryChal &&
				(preAllowChal || !newChal)
		case "post_settlement":
			expSt, _ := asInt64MapGo(postMap, "expectedStatus")
			expErr, hasExpErr := asStrMapGo(postMap, "expectedError")
			reqHint, _ := asBoolMapGo(postMap, "requireDoNotAutoRepay")
			reqNonCh, _ := asBoolMapGo(postMap, "requireNonChargeStatement")
			errOk := !hasExpErr || (hasErr && obsErr == expErr)
			matched = obsStatus == expSt &&
				errOk &&
				(!reqHint || doNotAutoRepay) &&
				(!reqNonCh || (hasCharged && !charged)) &&
				!hasContradictoryChal &&
				(postAllowChal || !newChal)
		case "facilitator_refused_race":
			if fac409 {
				matched = obsStatus == 409 && (obsErr == "payment_in_use" || obsErr == "payment_already_used") && !newChal
			} else {
				preSt, _ := asInt64MapGo(preMap, "expectedStatus")
				postSt, _ := asInt64MapGo(postMap, "expectedStatus")
				matchedPre := obsStatus == preSt && (preAllowChal || !newChal)
				matchedPost := obsStatus == postSt && (postAllowChal || !newChal)
				matched = !hasContradictoryChal && (matchedPre || matchedPost)
			}
		case "post_retention_expired":
			matched = obsStatus == 409 && obsErr == "payment_retention_expired_unknown" && !newChal && hasRetWin && retWin > 0
		}

		hasUsedReason := hasErr && usedReasonCodesGo[obsErr]
		hasNoRepaySig := doNotAutoRepay && (hasUsedReason || strings.TrimSpace(ptr) != "")
		isSafe409 := obsStatus == 409 && hasUsedReason && !newChal
		isSafe402 := obsStatus == 402 && hasNoRepaySig && !newChal && branch != "post_retention_expired"
		finalAmbig := !(isSafe409 || isSafe402)

		riskFinding := ""
		if hasContradictoryChal {
			riskFinding = branch + "_contradictory_fresh_challenge_on_non_402_response"
		} else if branch == "post_retention_expired" && obsStatus == 402 {
			riskFinding = "post_retention_fallback_402_may_trigger_fresh_signing"
		} else if obsStatus == 402 && (newChal || !hasNoRepaySig) {
			riskFinding = branch + "_bare_402_may_trigger_fresh_signing_by_status_only_clients"
		} else if finalAmbig {
			riskFinding = branch + "_ambiguous_response_may_trigger_fresh_signing"
		}
		if (riskFinding != "") != finalAmbig {
			t.Fatalf("V6-05 %s inconsistent risk finding %q vs ambiguous=%v", sc.ID, riskFinding, finalAmbig)
		}

		safety := "ambiguous_may_trigger_fresh_signing"
		if !zeroSettle || !zeroExec {
			safety = "unsafe_extra_settlement_or_execution"
		} else if isSafe409 {
			safety = "safe_non_402_conflict"
		} else if isSafe402 {
			safety = "safe_with_explicit_no_repay_signal"
		}

		if w, ok := asBoolMapGo(e, "zeroAdditionalSettlementPassed"); ok && zeroSettle != w {
			t.Fatalf("V6-05 %s zeroAdditionalSettlementPassed: got %v want %v", sc.ID, zeroSettle, w)
		}
		if w, ok := asBoolMapGo(e, "zeroAdditionalExecutionPassed"); ok && zeroExec != w {
			t.Fatalf("V6-05 %s zeroAdditionalExecutionPassed: got %v want %v", sc.ID, zeroExec, w)
		}
		if w, ok := asBoolMapGo(e, "profileBehaviorMatched"); ok && matched != w {
			t.Fatalf("V6-05 %s profileBehaviorMatched: got %v want %v", sc.ID, matched, w)
		}
		if w, ok := asBoolMapGo(e, "ambiguousFreshSigningRisk"); ok && finalAmbig != w {
			t.Fatalf("V6-05 %s ambiguousFreshSigningRisk: got %v want %v", sc.ID, finalAmbig, w)
		}
		if w, ok := asStrMapGo(e, "clientSigningSafety"); ok && safety != w {
			t.Fatalf("V6-05 %s clientSigningSafety: got %s want %s", sc.ID, safety, w)
		}
		if w, ok := asStrMapGo(e, "expectedRiskFinding"); ok && riskFinding != w {
			t.Fatalf("V6-05 %s expectedRiskFinding: got %q want %q", sc.ID, riskFinding, w)
		}
	}

	// 6f. Durable recovery lifecycle: provisional recheck (12 incl. chronology negative controls), tombstones (4), dual 24h/7d retention (6), Fizzl declared retention profile (14) in Go
	txHashRe := regexp.MustCompile(`^0x[0-9a-fA-F]{64}$`)
	if len(pack.DurableRecoveryLifecycle.ProvisionalRecheckCases) != 12 ||
		len(pack.DurableRecoveryLifecycle.ExpiredUnknownTombstoneCases) != 4 ||
		len(pack.DurableRecoveryLifecycle.DualRetentionCases) != 6 ||
		len(pack.DurableRecoveryLifecycle.FizzlDeclaredRetentionCases) != 14 ||
		len(pack.DurableRecoveryLifecycle.FizzlThreeStageRetentionCases) != 19 {
		t.Fatalf("unexpected durableRecoveryLifecycle case counts")
	}
	evalProvisionalLifecycleGo := func(id string, g map[string]any, e map[string]any) {
		evBlk, hasEvBlk := asInt64MapGo(g, "eventBlock")
		evTime, hasEvTime := asInt64MapGo(g, "eventBlockTime")
		srvBlk, hasSrvBlk := asInt64MapGo(g, "servedAtBlock")
		srvTime, hasSrvTime := asInt64MapGo(g, "servedBlockTime")
		mRule, _ := asStrMapGo(g, "marginRule")
		mSec, hasMSec := asInt64MapGo(g, "marginSeconds")
		offSec, hasOffSec := asInt64MapGo(g, "decideByOffsetAfterMarginSec")
		recBlk, hasRecBlk := asInt64MapGo(g, "recheckBlock")
		recTime, hasRecTime := asInt64MapGo(g, "recheckBlockTime")
		recObs, hasRecObs := asInt64MapGo(g, "recheckObservedAtSec")
		readComp, _ := asBoolMapGo(g, "readComplete")
		recRes, _ := asStrMapGo(g, "recheckResult")
		txh, hasTxh := asStrMapGo(g, "transactionHash")

		coreValid := hasEvBlk && evBlk > 0 &&
			hasSrvBlk && srvBlk > 0 &&
			hasEvTime && evTime > 0 &&
			hasSrvTime && srvTime > 0 &&
			hasMSec && mSec > 0 &&
			hasOffSec && offSec > 0 &&
			hasRecObs && recObs > 0
		initElapsed := srvTime - evTime
		initChronValid := coreValid &&
			srvBlk >= evBlk &&
			initElapsed >= 0 &&
			!(srvBlk == evBlk && srvTime != evTime) &&
			recObs >= srvTime
		recChronValid := true
		if rawRB, exists := g["recheckBlock"]; exists && rawRB != nil {
			if !hasRecBlk || recBlk <= 0 || recBlk < srvBlk || recBlk < evBlk {
				recChronValid = false
			}
		}
		if rawRT, exists := g["recheckBlockTime"]; exists && rawRT != nil {
			if !hasRecTime || recTime <= 0 || recTime < srvTime || recTime < evTime || recObs < recTime {
				recChronValid = false
			}
		}
		if hasRecBlk && hasRecTime {
			if (recBlk == srvBlk && recTime != srvTime) || (recBlk == evBlk && recTime != evTime) {
				recChronValid = false
			}
		}
		chronValid := initChronValid && recChronValid

		initMet := initChronValid && ((mRule == "at_least" && initElapsed >= mSec) || (mRule != "at_least" && initElapsed > mSec))
		initVerdict := "paid_provisional"
		if !initChronValid {
			initVerdict = "unresolved"
		} else if initMet {
			initVerdict = "paid"
		}
		decideBy := evTime + mSec + offSec
		deadlinePassed := recObs > decideBy
		validOrder := chronValid && hasRecBlk && recBlk > 0 && srvBlk > 0 && evBlk > 0 && evBlk <= srvBlk && srvBlk <= recBlk
		var recElapsed int64
		recMarginMet := false
		if hasRecTime {
			recElapsed = recTime - evTime
			if chronValid && recElapsed >= 0 {
				if mRule == "at_least" {
					recMarginMet = recElapsed >= mSec
				} else {
					recMarginMet = recElapsed > mSec
				}
			}
		}
		validTx := hasTxh && txHashRe.MatchString(txh)

		appended := "unresolved"
		secondHeader := true
		if !chronValid {
			appended = "unresolved"
			secondHeader = true
		} else if !readComp {
			if deadlinePassed {
				appended = "unresolved"
				secondHeader = true
			} else {
				appended = "pending"
				secondHeader = false
			}
		} else if recRes == "pending" {
			if deadlinePassed {
				appended = "unresolved"
			} else {
				appended = "pending"
			}
		} else if recRes == "confirmed" {
			if validOrder && recMarginMet && validTx {
				appended = "paid_confirmed"
			}
		} else if recRes == "vanished_with_evidence" {
			if validOrder && hasRecTime && recElapsed >= 0 {
				appended = "settlement_vanished"
			}
		}

		wantChron := true
		if w, ok := asBoolMapGo(e, "chronologyValid"); ok {
			wantChron = w
		}
		if chronValid != wantChron {
			t.Fatalf("recheck %s chronologyValid: got %v want %v", id, chronValid, wantChron)
		}
		if w, ok := asInt64MapGo(e, "initialElapsedSeconds"); ok && initElapsed != w {
			t.Fatalf("recheck %s initialElapsedSeconds: got %d want %d", id, initElapsed, w)
		}
		if w, ok := asStrMapGo(e, "initialVerdict"); ok && initVerdict != w {
			t.Fatalf("recheck %s initialVerdict: got %s want %s", id, initVerdict, w)
		}
		if w, ok := asInt64MapGo(e, "expectedDecideBySec"); ok && decideBy != w {
			t.Fatalf("recheck %s expectedDecideBySec: got %d want %d", id, decideBy, w)
		}
		if w, ok := asBoolMapGo(e, "decisionDeadlinePassed"); ok && deadlinePassed != w {
			t.Fatalf("recheck %s decisionDeadlinePassed: got %v want %v", id, deadlinePassed, w)
		}
		if w, ok := asInt64MapGo(e, "recheckElapsedSeconds"); ok && (!hasRecTime || recElapsed != w) {
			t.Fatalf("recheck %s recheckElapsedSeconds: got %d want %d", id, recElapsed, w)
		}
		if w, ok := asBoolMapGo(e, "secondHeaderEmitted"); ok && secondHeader != w {
			t.Fatalf("recheck %s secondHeaderEmitted: got %v want %v", id, secondHeader, w)
		}
		if w, ok := asStrMapGo(e, "appendedVerdict"); ok && appended != w {
			t.Fatalf("recheck %s appendedVerdict: got %s want %s", id, appended, w)
		}
	}
	for _, sc := range pack.DurableRecoveryLifecycle.ProvisionalRecheckCases {
		evalProvisionalLifecycleGo(sc.ID, sc.Given, sc.Expect)
	}
	for _, sc := range pack.DurableRecoveryLifecycle.ExpiredUnknownTombstoneCases {
		g := sc.Given
		e := sc.Expect
		heldUntil, _ := asInt64MapGo(g, "heldUntilSec")
		obsAt, _ := asInt64MapGo(g, "observedAtSec")
		resolvedBefore, _ := asBoolMapGo(g, "resolvedBeforeHeldUntil")
		dur, hasDur := asInt64MapGo(g, "tombstoneDurationSec")
		if !hasDur {
			dur = 604800
		}
		verdict := "tombstone_expired"
		emit, active, expired := false, false, true
		if resolvedBefore {
			verdict, emit, active, expired = "resolved_no_tombstone", false, false, false
		} else if obsAt <= heldUntil {
			verdict, emit, active, expired = "held_unknown", false, false, false
		} else if obsAt <= heldUntil+dur {
			verdict, emit, active, expired = "expired_unknown", true, true, false
		}
		if w, ok := asStrMapGo(e, "verdict"); ok && verdict != w {
			t.Fatalf("tombstone %s verdict: got %s want %s", sc.ID, verdict, w)
		}
		if w, ok := asBoolMapGo(e, "emitExpiredUnknown"); ok && emit != w {
			t.Fatalf("tombstone %s emitExpiredUnknown: got %v want %v", sc.ID, emit, w)
		}
		if w, ok := asBoolMapGo(e, "tombstoneActive"); ok && active != w {
			t.Fatalf("tombstone %s tombstoneActive: got %v want %v", sc.ID, active, w)
		}
		if w, ok := asBoolMapGo(e, "tombstoneExpired"); ok && expired != w {
			t.Fatalf("tombstone %s tombstoneExpired: got %v want %v", sc.ID, expired, w)
		}
	}
	for _, sc := range pack.DurableRecoveryLifecycle.DualRetentionCases {
		g := sc.Given
		e := sc.Expect
		settled, _ := asInt64MapGo(g, "settledAtSec")
		obsAt, _ := asInt64MapGo(g, "observedAtSec")
		ansRet, _ := asInt64MapGo(g, "answerRetentionSec")
		usedRet, _ := asInt64MapGo(g, "usedPaymentRetentionSec")
		kind, _ := asStrMapGo(g, "requestKind")
		fbMode, _ := asStrMapGo(g, "postRetentionFallbackMode")

		elapsed := obsAt - settled
		withinAns := elapsed <= ansRet
		withinUsed := elapsed <= usedRet
		status := int64(409)
		verdict := "unknown_expired_retention"
		reason := "payment_retention_expired_unknown"
		memExp, retPrinted, ambig, safe := true, true, false, true
		if kind == "same_id_same_request" {
			if withinAns {
				status, verdict, reason, memExp = 200, "stored_answer", "", false
			} else {
				status, verdict, reason, memExp = 202, "reconciliation_required_answer_expired", "artifact_cache_expired", true
			}
		} else if withinUsed {
			status, verdict, reason, memExp = 409, "payment_already_used", "payment_already_used", false
		} else if fbMode == "unsafe_fresh_402" {
			status, verdict, reason, memExp, retPrinted, ambig, safe = 402, "unsafe_fresh_402_after_retention", "payment_required", false, false, true, false
		}
		if w, ok := asInt64MapGo(e, "status"); ok && status != w {
			t.Fatalf("dualRetention %s status: got %d want %d", sc.ID, status, w)
		}
		if w, ok := asStrMapGo(e, "verdict"); ok && verdict != w {
			t.Fatalf("dualRetention %s verdict: got %s want %s", sc.ID, verdict, w)
		}
		if w, ok := asStrMapGo(e, "reason"); ok && reason != w {
			t.Fatalf("dualRetention %s reason: got %s want %s", sc.ID, reason, w)
		}
		if w, ok := asBoolMapGo(e, "memoryExpiredPrinted"); ok && memExp != w {
			t.Fatalf("dualRetention %s memoryExpiredPrinted: got %v want %v", sc.ID, memExp, w)
		}
		if w, ok := asBoolMapGo(e, "retentionWindowPrinted"); ok && retPrinted != w {
			t.Fatalf("dualRetention %s retentionWindowPrinted: got %v want %v", sc.ID, retPrinted, w)
		}
		if w, ok := asBoolMapGo(e, "ambiguousFreshSigningRisk"); ok && ambig != w {
			t.Fatalf("dualRetention %s ambiguousFreshSigningRisk: got %v want %v", sc.ID, ambig, w)
		}
		if w, ok := asBoolMapGo(e, "safeAfterRetentionExpiry"); ok && safe != w {
			t.Fatalf("dualRetention %s safeAfterRetentionExpiry: got %v want %v", sc.ID, safe, w)
		}
	}
	for _, sc := range pack.DurableRecoveryLifecycle.FizzlDeclaredRetentionCases {
		g := sc.Given
		e := sc.Expect
		netFam, _ := asStrMapGo(g, "networkFamily")
		hasID, hasIDBool := asBoolMapGo(g, "hasPaymentIdentifier")
		usedAt, hasUsed := asInt64MapGo(g, "usedAtSec")
		validBefore, hasVB := asInt64MapGo(g, "validBeforeSec")
		obsAt, hasObs := asInt64MapGo(g, "observedAtSec")
		payState, _ := asStrMapGo(g, "paymentState")

		usedPaymentWin := int64(604800)
		payIDWin := int64(0)
		ansWin := int64(0)
		if hasIDBool && hasID {
			payIDWin = 604800
			ansWin = 86400
		}
		retHeader := fmt.Sprintf("used-payment=%d, payment-id=%d, answer=%d", usedPaymentWin, payIDWin, ansWin)

		rawUsed, usedExists := g["usedAtSec"]
		hasUsedRaw := usedExists && rawUsed != nil
		validUsed := hasUsedRaw && hasUsed && usedAt > 0
		rawVB, vbExists := g["validBeforeSec"]
		hasVBRaw := vbExists && rawVB != nil
		validVB := hasVBRaw && hasVB && validBefore > 0
		validObs := hasObs && obsAt > 0

		chronValid := (netFam == "evm" || netFam == "concordium") &&
			hasIDBool &&
			validObs &&
			(!hasUsedRaw || validUsed) &&
			(!hasVBRaw || validVB) &&
			!(validUsed && validObs && usedAt > obsAt) &&
			!(payState == "used_locally" && !validUsed) &&
			!((payState == "not_used_locally" || payState == "not_used_locally_facilitator_says_used_on_chain") && hasUsedRaw)

		var retStart int64
		hasRetStart := false
		var retExpiresAt int64
		retExpired := false
		status := int64(200)
		code := ""
		reason := "not_used_here_known"
		knownNotUsedHere := true
		claimedUsed := false

		if !chronValid {
			status, code, reason, retExpired, knownNotUsedHere, claimedUsed = 409, "payment_unknown", "invalid_retention_chronology", false, false, false
		} else {
			if netFam == "evm" {
				if validUsed && validVB {
					retStart = usedAt
					if validBefore > retStart {
						retStart = validBefore
					}
					hasRetStart = true
				} else if validUsed {
					retStart = usedAt
					hasRetStart = true
				} else if validVB {
					retStart = validBefore
					hasRetStart = true
				}
			} else {
				if validUsed {
					retStart = usedAt
					hasRetStart = true
				} else if validVB {
					retStart = validBefore
					hasRetStart = true
				}
			}

			retExpiresAt = retStart + usedPaymentWin
			retExpired = !hasRetStart || obsAt > retExpiresAt
			if !hasRetStart {
				status, code, reason, knownNotUsedHere, claimedUsed = 409, "payment_unknown", "retention_expired", false, false
			} else if payState == "sent_outcome_unknown" && !retExpired {
				status, code, reason, knownNotUsedHere, claimedUsed = 409, "payment_unknown", "settlement_unclear", false, false
			} else if retExpired {
				status, code, reason, knownNotUsedHere, claimedUsed = 409, "payment_unknown", "retention_expired", false, false
			} else if payState == "in_use" {
				status, code, reason, knownNotUsedHere, claimedUsed = 409, "payment_in_use", "payment_in_use", false, false
			} else if payState == "used_locally" {
				status, code, reason, knownNotUsedHere, claimedUsed = 409, "payment_already_used", "payment_already_used", false, true
			} else if payState == "not_used_locally_facilitator_says_used_on_chain" {
				status, code, reason, knownNotUsedHere, claimedUsed = 409, "payment_already_used", "used_on_chain", false, true
			}
		}

		wantChron := true
		if w, ok := asBoolMapGo(e, "chronologyValid"); ok {
			wantChron = w
		}
		if chronValid != wantChron {
			t.Fatalf("fizzlRetention %s chronologyValid: got %v want %v", sc.ID, chronValid, wantChron)
		}
		if w, ok := asStrMapGo(e, "retentionHeader"); ok && retHeader != w {
			t.Fatalf("fizzlRetention %s retentionHeader: got %q want %q", sc.ID, retHeader, w)
		}
		if w, ok := asInt64MapGo(e, "retentionStartSec"); ok && (!hasRetStart || retStart != w) {
			t.Fatalf("fizzlRetention %s retentionStartSec: got %d want %d", sc.ID, retStart, w)
		}
		if w, ok := asInt64MapGo(e, "retentionExpiresAtSec"); ok && (!hasRetStart || retExpiresAt != w) {
			t.Fatalf("fizzlRetention %s retentionExpiresAtSec: got %d want %d", sc.ID, retExpiresAt, w)
		}
		if w, ok := asBoolMapGo(e, "retentionExpired"); ok && retExpired != w {
			t.Fatalf("fizzlRetention %s retentionExpired: got %v want %v", sc.ID, retExpired, w)
		}
		if w, ok := asInt64MapGo(e, "status"); ok && status != w {
			t.Fatalf("fizzlRetention %s status: got %d want %d", sc.ID, status, w)
		}
		if w, ok := asStrMapGo(e, "code"); ok && code != w {
			t.Fatalf("fizzlRetention %s code: got %q want %q", sc.ID, code, w)
		}
		if w, ok := asStrMapGo(e, "reason"); ok && reason != w {
			t.Fatalf("fizzlRetention %s reason: got %q want %q", sc.ID, reason, w)
		}
		if w, ok := asBoolMapGo(e, "knownNotUsedHere"); ok && knownNotUsedHere != w {
			t.Fatalf("fizzlRetention %s knownNotUsedHere: got %v want %v", sc.ID, knownNotUsedHere, w)
		}
		if w, ok := asBoolMapGo(e, "claimedUsed"); ok && claimedUsed != w {
			t.Fatalf("fizzlRetention %s claimedUsed: got %v want %v", sc.ID, claimedUsed, w)
		}
		if w, ok := asBoolMapGo(e, "newChallengeIssued"); ok && w {
			t.Fatalf("fizzlRetention %s newChallengeIssued must always be false", sc.ID)
		}
	}
	for _, sc := range pack.DurableRecoveryLifecycle.FizzlThreeStageRetentionCases {
		g := sc.Given
		e := sc.Expect
		profileMode, hasPM := asStrMapGo(g, "profileMode")
		if !hasPM {
			profileMode = "fizzl-three-stage-409"
		}
		netFam, _ := asStrMapGo(g, "networkFamily")
		hasID, hasIDBool := asBoolMapGo(g, "hasPaymentIdentifier")
		sameReq := true
		if sr, ok := asBoolMapGo(g, "sameRequestBinding"); ok {
			sameReq = sr
		}

		usedPaymentWin := int64(604800)
		usedWinValid := true
		if rawU, exists := g["usedPaymentRetentionSec"]; exists && rawU != nil {
			if v, ok := asInt64MapGo(g, "usedPaymentRetentionSec"); ok && v > 0 {
				usedPaymentWin = v
			} else {
				usedWinValid = false
			}
		}
		paymentIdWin := int64(0)
		answerWin := int64(0)
		idAnsWinValid := true
		if hasIDBool && hasID {
			paymentIdWin = 604800
			answerWin = 86400
			if rawP, exists := g["paymentIdRetentionSec"]; exists && rawP != nil {
				if v, ok := asInt64MapGo(g, "paymentIdRetentionSec"); ok && v >= 0 {
					paymentIdWin = v
				} else {
					idAnsWinValid = false
				}
			}
			if rawA, exists := g["answerRetentionSec"]; exists && rawA != nil {
				if v, ok := asInt64MapGo(g, "answerRetentionSec"); ok && v >= 0 {
					answerWin = v
				} else {
					idAnsWinValid = false
				}
			}
		}
		retHeader := fmt.Sprintf("used-payment=%d, payment-id=%d, answer=%d", usedPaymentWin, paymentIdWin, answerWin)

		usedAt, hasUsed := asInt64MapGo(g, "usedAtSec")
		validUsed := hasUsed && usedAt > 0
		obsAt, hasObs := asInt64MapGo(g, "observedAtSec")
		validObs := hasObs && obsAt > 0
		rawVB, vbExists := g["validBeforeSec"]
		hasVBRaw := vbExists && rawVB != nil
		validBefore, hasVB := asInt64MapGo(g, "validBeforeSec")
		validVB := hasVBRaw && hasVB && validBefore > 0

		rawAns, ansExists := g["answerStoredAtSec"]
		hasAnsRaw := ansExists && rawAns != nil
		ansStored := usedAt
		validAns := validUsed
		if hasAnsRaw {
			if v, ok := asInt64MapGo(g, "answerStoredAtSec"); ok && v > 0 {
				ansStored = v
				validAns = true
			} else {
				validAns = false
			}
		}
		rawIdS, idSExists := g["paymentIdStoredAtSec"]
		hasIdSRaw := idSExists && rawIdS != nil
		idStored := usedAt
		validIdS := validUsed
		if hasIdSRaw {
			if v, ok := asInt64MapGo(g, "paymentIdStoredAtSec"); ok && v > 0 {
				idStored = v
				validIdS = true
			} else {
				validIdS = false
			}
		}

		chronValid := (profileMode == "fizzl-three-stage-409" || profileMode == "agent-os-202-reconciliation") &&
			(netFam == "evm" || netFam == "concordium") &&
			hasIDBool &&
			usedWinValid &&
			idAnsWinValid &&
			!(hasID && (answerWin > paymentIdWin || paymentIdWin > usedPaymentWin)) &&
			validUsed &&
			validObs &&
			(!hasVBRaw || validVB) &&
			(!hasAnsRaw || validAns) &&
			(!hasIdSRaw || validIdS) &&
			usedAt <= obsAt &&
			!(validAns && ansStored < usedAt) &&
			!(validAns && ansStored > obsAt) &&
			!(validIdS && idStored > usedAt) &&
			!(validIdS && idStored > obsAt)

		var ansExp, idExp, usedStart, usedExp int64
		hasAnsExp, hasIdExp, hasUsedStart := false, false, false
		ansRet, idRet, usedRet := false, false, false
		status := int64(409)
		code := "payment_unknown"
		hasCode := true
		reason := "invalid_retention_chronology"
		verdict := "could_not_check"
		delivAvail := false

		if chronValid {
			usedStart = usedAt
			if netFam == "evm" && validVB && validBefore > usedStart {
				usedStart = validBefore
			}
			hasUsedStart = true
			usedExp = usedStart + usedPaymentWin
			if hasID {
				ansExp = ansStored + answerWin
				hasAnsExp = true
				idExp = idStored + paymentIdWin
				hasIdExp = true
			}
			usedRet = obsAt <= usedExp
			idRet = hasID && hasIdExp && obsAt <= idExp
			ansRet = hasID && usedRet && idRet && hasAnsExp && obsAt <= ansExp

			if !usedRet {
				ansRet, idRet, usedRet = false, false, false
				status, code, hasCode, reason, verdict, delivAvail = 409, "payment_unknown", true, "retention_expired", "could_not_check", false
			} else if !sameReq {
				if idRet {
					status, code, hasCode, reason, verdict, delivAvail = 409, "request_mismatch", true, "request_mismatch", "settled", false
				} else {
					ansRet, idRet = false, false
					status, code, hasCode, reason, verdict, delivAvail = 409, "payment_already_used", true, "payment_already_used", "settled", false
				}
			} else if !hasID {
				ansRet, idRet = false, false
				status, code, hasCode, reason, verdict, delivAvail = 409, "payment_already_used", true, "payment_already_used", "settled", false
			} else if ansRet {
				status, code, hasCode, reason, verdict, delivAvail = 200, "", false, "stored_answer", "settled", true
			} else if profileMode == "agent-os-202-reconciliation" {
				status, code, hasCode, reason, verdict, delivAvail = 202, "reconciliationRequired", true, "artifact_cache_expired", "settled", false
			} else if idRet {
				status, code, hasCode, reason, verdict, delivAvail = 409, "already_paid", true, "answer_retention_expired", "settled", false
			} else {
				status, code, hasCode, reason, verdict, delivAvail = 409, "payment_already_used", true, "identifier_retention_expired_payment_retained", "settled", false
			}
		}

		wantChron := true
		if w, ok := asBoolMapGo(e, "chronologyValid"); ok {
			wantChron = w
		}
		if chronValid != wantChron {
			t.Fatalf("fizzl3Stage %s chronologyValid: got %v want %v", sc.ID, chronValid, wantChron)
		}
		if w, ok := asStrMapGo(e, "retentionHeader"); ok && retHeader != w {
			t.Fatalf("fizzl3Stage %s retentionHeader: got %q want %q", sc.ID, retHeader, w)
		}
		if w, ok := asInt64MapGo(e, "answerExpiresAtSec"); ok && (!hasAnsExp || ansExp != w) {
			t.Fatalf("fizzl3Stage %s answerExpiresAtSec: got %d want %d", sc.ID, ansExp, w)
		}
		if w, ok := asInt64MapGo(e, "paymentIdExpiresAtSec"); ok && (!hasIdExp || idExp != w) {
			t.Fatalf("fizzl3Stage %s paymentIdExpiresAtSec: got %d want %d", sc.ID, idExp, w)
		}
		if w, ok := asInt64MapGo(e, "usedPaymentStartSec"); ok && (!hasUsedStart || usedStart != w) {
			t.Fatalf("fizzl3Stage %s usedPaymentStartSec: got %d want %d", sc.ID, usedStart, w)
		}
		if w, ok := asInt64MapGo(e, "usedPaymentExpiresAtSec"); ok && (!hasUsedStart || usedExp != w) {
			t.Fatalf("fizzl3Stage %s usedPaymentExpiresAtSec: got %d want %d", sc.ID, usedExp, w)
		}
		if w, ok := asBoolMapGo(e, "answerRetained"); ok && ansRet != w {
			t.Fatalf("fizzl3Stage %s answerRetained: got %v want %v", sc.ID, ansRet, w)
		}
		if w, ok := asBoolMapGo(e, "identifierRetained"); ok && idRet != w {
			t.Fatalf("fizzl3Stage %s identifierRetained: got %v want %v", sc.ID, idRet, w)
		}
		if w, ok := asBoolMapGo(e, "usedPaymentRetained"); ok && usedRet != w {
			t.Fatalf("fizzl3Stage %s usedPaymentRetained: got %v want %v", sc.ID, usedRet, w)
		}
		if w, ok := asInt64MapGo(e, "status"); ok && status != w {
			t.Fatalf("fizzl3Stage %s status: got %d want %d", sc.ID, status, w)
		}
		if rawCode, exists := e["code"]; exists {
			if rawCode == nil {
				if hasCode {
					t.Fatalf("fizzl3Stage %s code: got %q want nil", sc.ID, code)
				}
			} else if w, ok := asStrMapGo(e, "code"); ok && (!hasCode || code != w) {
				t.Fatalf("fizzl3Stage %s code: got %q want %q", sc.ID, code, w)
			}
		}
		if w, ok := asStrMapGo(e, "reason"); ok && reason != w {
			t.Fatalf("fizzl3Stage %s reason: got %q want %q", sc.ID, reason, w)
		}
		if w, ok := asStrMapGo(e, "settlementVerdict"); ok && verdict != w {
			t.Fatalf("fizzl3Stage %s settlementVerdict: got %q want %q", sc.ID, verdict, w)
		}
		if w, ok := asBoolMapGo(e, "deliveryAvailable"); ok && delivAvail != w {
			t.Fatalf("fizzl3Stage %s deliveryAvailable: got %v want %v", sc.ID, delivAvail, w)
		}
		if w, ok := asBoolMapGo(e, "newChallengeIssued"); ok && w {
			t.Fatalf("fizzl3Stage %s newChallengeIssued must always be false", sc.ID)
		}
	}

	// 6g. Per-verdict evidence grading (29) & definition-change/isolation reset (10) in Go
	isoUtcRe := regexp.MustCompile(`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$`)
	provenanceRefRe := regexp.MustCompile(`^(?:https://\S+|spec/conformance/evidence/[A-Za-z0-9._/-]+)$`)
	guardedTestOnlyVerdictsGo := map[string]bool{
		"settlement_vanished":           true,
		"payment_in_use":                true,
		"used_on_chain":                 true,
		"settlement_unclear":            true,
		"paid_provisional_with_recheck": true,
		"mpp_refusal":                   true,
	}
	evalEvidenceGradeGo := func(rec map[string]any) (bool, string, *int64, string) {
		valid := true
		vName, _ := asStrMapGo(rec, "verdict")
		vTrim := strings.TrimSpace(vName)
		if vTrim == "" {
			valid = false
		}
		if collapsed, ok := asBoolMapGo(rec, "serviceLevelCollapseAttempted"); ok && collapsed {
			valid = false
		}
		effObsKind := ""
		if rawObs, exists := rec["liveObservationKind"]; exists && rawObs != nil {
			if s, ok := rawObs.(string); ok {
				if s != "" {
					if s == "paid_mainnet_replay" || s == "live_probe_without_payment" || s == "reported_transport_coverage_uncounted" || s == "none" {
						effObsKind = s
					} else {
						valid = false
					}
				}
			} else {
				valid = false
			}
		}
		provStr, hasProvStr := asStrMapGo(rec, "provenanceRef")
		hasValidProv := hasProvStr && provenanceRefRe.MatchString(strings.TrimSpace(provStr))

		rawGrade, hasGrade := asStrMapGo(rec, "grade")
		lc, hasLc := asInt64MapGo(rec, "liveCount")
		_, lcPresent := rec["liveCount"]
		lcIsNil := !lcPresent || rec["liveCount"] == nil
		if !hasGrade || rawGrade == "" || rawGrade == "unknown" {
			if !lcIsNil {
				valid = false
			}
			if effObsKind == "reported_transport_coverage_uncounted" {
				if !hasValidProv {
					valid = false
				}
				if rawLS, exists := rec["liveSinceUtc"]; exists && rawLS != nil {
					if lsStr, ok := rawLS.(string); !ok || lsStr != "" {
						valid = false
					}
				}
				if rawTr, exists := rec["reportedTransports"]; !exists || rawTr == nil {
					valid = false
				} else if arr, ok := rawTr.([]any); !ok || len(arr) == 0 {
					valid = false
				} else {
					for _, item := range arr {
						if s, ok := item.(string); !ok || strings.TrimSpace(s) == "" {
							valid = false
						}
					}
				}
			}
			return valid, "unknown", nil, effObsKind
		}
		if rawGrade != "test_only" && rawGrade != "live_observed" {
			return false, "unknown", nil, effObsKind
		}
		for _, k := range []string{"verdictDefinitionVersion", "serviceVersion", "profileId", "scope"} {
			if s, ok := asStrMapGo(rec, k); !ok || strings.TrimSpace(s) == "" {
				valid = false
			}
		}
		if scStr, ok := asStrMapGo(rec, "scope"); ok && strings.TrimSpace(scStr) != "" {
			scTrim := strings.TrimSpace(scStr)
			if strings.HasPrefix(strings.ToLower(scTrim), "service:") || (vTrim != "" && !strings.Contains(scTrim, vTrim)) {
				valid = false
			}
		}
		if pv, ok := asInt64MapGo(rec, "profileVersion"); !ok || pv <= 0 {
			valid = false
		}
		asOf, hasAsOf := asStrMapGo(rec, "asOfUtc")
		var asOfTime time.Time
		validAsOf := false
		if hasAsOf && isoUtcRe.MatchString(asOf) {
			if parsed, err := time.Parse(time.RFC3339Nano, asOf); err == nil {
				asOfTime = parsed
				validAsOf = true
			}
		}
		if !validAsOf {
			valid = false
		}
		var lsTime time.Time
		validLiveSince := false
		if rawLS, exists := rec["liveSinceUtc"]; exists && rawLS != nil {
			if ls, ok := rawLS.(string); ok {
				if ls != "" {
					if !isoUtcRe.MatchString(ls) {
						valid = false
					} else if parsed, err := time.Parse(time.RFC3339Nano, ls); err != nil {
						valid = false
					} else {
						lsTime = parsed
						validLiveSince = true
						if validAsOf && lsTime.After(asOfTime) {
							valid = false
						}
					}
				}
			} else {
				valid = false
			}
		}
		validWorkflowStart := false
		if rawWF, exists := rec["workflowStartUtc"]; exists && rawWF != nil {
			if wf, ok := rawWF.(string); ok {
				if wf != "" {
					if !isoUtcRe.MatchString(wf) {
						valid = false
					} else if wfTime, err := time.Parse(time.RFC3339Nano, wf); err != nil {
						valid = false
					} else {
						validWorkflowStart = true
						if validLiveSince && !lsTime.After(wfTime) {
							valid = false
						}
					}
				}
			} else {
				valid = false
			}
		}
		if rawGrade == "test_only" {
			if !hasLc || lc != 0 {
				valid = false
			}
			if effObsKind == "paid_mainnet_replay" || effObsKind == "live_probe_without_payment" || effObsKind == "reported_transport_coverage_uncounted" {
				valid = false
			}
			var outCnt *int64
			if hasLc {
				c := lc
				outCnt = &c
			}
			return valid, "test_only", outCnt, effObsKind
		}
		if !hasLc || lc < 1 {
			valid = false
		}
		if effObsKind == "none" || effObsKind == "reported_transport_coverage_uncounted" {
			valid = false
		}
		if basis, ok := asStrMapGo(rec, "observationTimeBasis"); ok && (basis == "workflow_start_time" || basis == "unverified") {
			valid = false
		}
		defVer, _ := asStrMapGo(rec, "verdictDefinitionVersion")
		reqProvFlag, _ := asBoolMapGo(rec, "requireProvenanceAndLiveSince")
		requiresStrictProv := reqProvFlag ||
			effObsKind == "paid_mainnet_replay" ||
			effObsKind == "live_probe_without_payment" ||
			strings.HasPrefix(defVer, "v6.2-fizzl-")
		if requiresStrictProv {
			if !hasValidProv || !validLiveSince {
				valid = false
			}
		} else if hasProvStr && provStr != "" && !hasValidProv {
			valid = false
		}
		if validWorkflowStart && !validLiveSince {
			valid = false
		}
		if reqPaid, ok := asBoolMapGo(rec, "requirePaidReplayEvidence"); ok && reqPaid && effObsKind != "paid_mainnet_replay" {
			valid = false
		}
		if guardedTestOnlyVerdictsGo[vName] {
			if ref, ok := asStrMapGo(rec, "independentLiveEvidenceRef"); !ok || strings.TrimSpace(ref) == "" {
				valid = false
			}
		}
		var outCnt *int64
		if hasLc {
			c := lc
			outCnt = &c
		}
		return valid, "live_observed", outCnt, effObsKind
	}
	if len(pack.PerVerdictEvidenceGrading.VerdictGradeCases) != 29 ||
		len(pack.PerVerdictEvidenceGrading.DefinitionChangeResetCases) != 10 {
		t.Fatalf("unexpected perVerdictEvidenceGrading case counts")
	}
	for _, sc := range pack.PerVerdictEvidenceGrading.VerdictGradeCases {
		valid, effGrade, effCnt, effObsKind := evalEvidenceGradeGo(sc.Given)
		if w, ok := asBoolMapGo(sc.Expect, "valid"); ok && valid != w {
			t.Fatalf("evidenceGrade %s valid: got %v want %v", sc.ID, valid, w)
		}
		if w, ok := asStrMapGo(sc.Expect, "effectiveGrade"); ok && effGrade != w {
			t.Fatalf("evidenceGrade %s effectiveGrade: got %s want %s", sc.ID, effGrade, w)
		}
		if w, ok := asStrMapGo(sc.Expect, "effectiveObservationKind"); ok && effObsKind != w {
			t.Fatalf("evidenceGrade %s effectiveObservationKind: got %s want %s", sc.ID, effObsKind, w)
		}
		if rawWantCnt, exists := sc.Expect["effectiveLiveCount"]; exists {
			if rawWantCnt == nil {
				if effCnt != nil {
					t.Fatalf("evidenceGrade %s expected nil count, got %d", sc.ID, *effCnt)
				}
			} else if w, ok := asInt64MapGo(sc.Expect, "effectiveLiveCount"); ok && (effCnt == nil || *effCnt != w) {
				t.Fatalf("evidenceGrade %s effectiveLiveCount mismatch", sc.ID)
			}
		}
	}
	for _, sc := range pack.PerVerdictEvidenceGrading.DefinitionChangeResetCases {
		prior := sc.Given["prior"].(map[string]any)
		next := sc.Given["next"].(map[string]any)
		pValid, _, _, _ := evalEvidenceGradeGo(prior)
		nValid, nGrade, nCnt, _ := evalEvidenceGradeGo(next)
		pVerdict, _ := asStrMapGo(prior, "verdict")
		nVerdict, _ := asStrMapGo(next, "verdict")
		verdictChanged := pVerdict != nVerdict
		pDef, _ := asStrMapGo(prior, "verdictDefinitionVersion")
		nDef, _ := asStrMapGo(next, "verdictDefinitionVersion")
		pPID, _ := asStrMapGo(prior, "profileId")
		nPID, _ := asStrMapGo(next, "profileId")
		pPV, _ := asInt64MapGo(prior, "profileVersion")
		nPV, _ := asInt64MapGo(next, "profileVersion")
		pSvc, _ := asStrMapGo(prior, "serviceVersion")
		nSvc, _ := asStrMapGo(next, "serviceVersion")
		pScope, _ := asStrMapGo(prior, "scope")
		nScope, _ := asStrMapGo(next, "scope")
		pObsKind, _ := asStrMapGo(prior, "liveObservationKind")
		nObsKind, _ := asStrMapGo(next, "liveObservationKind")
		defChanged := pDef != nDef || pPID != nPID || pPV != nPV
		svcChanged := pSvc != nSvc
		scopeChanged := pScope != nScope
		obsKindChanged := pObsKind != nObsKind
		resetReq := defChanged || svcChanged || scopeChanged || obsKindChanged
		carried, _ := asBoolMapGo(sc.Given, "carriedPriorCount")
		newSightings, hasNewSightings := asInt64MapGo(sc.Given, "newLiveSightingsUnderNewDefinition")
		_, nsExists := sc.Given["newLiveSightingsUnderNewDefinition"]
		validNewSightings := !nsExists || (hasNewSightings && newSightings >= 0)
		staleRej := false
		resetApplied := false
		valid := pValid && nValid && !verdictChanged && validNewSightings
		if resetReq {
			liveMismatch := nGrade == "live_observed" && (!validNewSightings || newSightings < 1 || nCnt == nil || *nCnt != newSightings)
			testOnlyMismatch := nGrade == "test_only" && (nCnt == nil || *nCnt != 0 || newSightings != 0)
			unknownMismatch := nGrade == "unknown" && (nCnt != nil || newSightings != 0)
			if carried || liveMismatch || testOnlyMismatch || unknownMismatch {
				staleRej = true
				valid = false
			} else if nValid && !verdictChanged &&
				((nGrade == "test_only" && nCnt != nil && *nCnt == 0 && newSightings == 0) ||
					(nGrade == "unknown" && nCnt == nil && newSightings == 0) ||
					(nGrade == "live_observed" && newSightings >= 1 && nCnt != nil && *nCnt == newSightings)) {
				resetApplied = true
			} else {
				staleRej = true
				valid = false
			}
		}
		if w, ok := asBoolMapGo(sc.Expect, "valid"); ok && valid != w {
			t.Fatalf("defReset %s valid: got %v want %v", sc.ID, valid, w)
		}
		if w, ok := asBoolMapGo(sc.Expect, "definitionChanged"); ok && defChanged != w {
			t.Fatalf("defReset %s definitionChanged: got %v want %v", sc.ID, defChanged, w)
		}
		if w, ok := asBoolMapGo(sc.Expect, "serviceVersionChanged"); ok && svcChanged != w {
			t.Fatalf("defReset %s serviceVersionChanged: got %v want %v", sc.ID, svcChanged, w)
		}
		if w, ok := asBoolMapGo(sc.Expect, "scopeChanged"); ok && scopeChanged != w {
			t.Fatalf("defReset %s scopeChanged: got %v want %v", sc.ID, scopeChanged, w)
		}
		if w, ok := asBoolMapGo(sc.Expect, "observationKindChanged"); ok && obsKindChanged != w {
			t.Fatalf("defReset %s observationKindChanged: got %v want %v", sc.ID, obsKindChanged, w)
		}
		if w, ok := asBoolMapGo(sc.Expect, "resetRequired"); ok && resetReq != w {
			t.Fatalf("defReset %s resetRequired: got %v want %v", sc.ID, resetReq, w)
		}
		if w, ok := asBoolMapGo(sc.Expect, "resetApplied"); ok && resetApplied != w {
			t.Fatalf("defReset %s resetApplied: got %v want %v", sc.ID, resetApplied, w)
		}
		if w, ok := asBoolMapGo(sc.Expect, "staleCountCarryoverRejected"); ok && staleRej != w {
			t.Fatalf("defReset %s staleCountCarryoverRejected: got %v want %v", sc.ID, staleRej, w)
		}
	}

	// 6h. Transport parity (4 transportRules, 31 cases across HTTP, MCP, MPP, A2A + strict 4-way evidence separation) in Go
	if len(pack.TransportParityScenarios.TransportRules) != 4 || len(pack.TransportParityScenarios.Cases) != 31 {
		t.Fatalf("expected 4 transportRules and 31 transportParityScenarios cases, got %d / %d", len(pack.TransportParityScenarios.TransportRules), len(pack.TransportParityScenarios.Cases))
	}
	refusalScenarioKindsGo := map[string]bool{
		"in_use_reuse":                    true,
		"already_used_reuse":              true,
		"retention_expired_refusal":       true,
		"used_on_chain_refusal":           true,
		"settlement_unclear_refusal":      true,
		"facilitator_refusal_propagation": true,
	}
	fizzlRetentionScenarioKindsGo := map[string]bool{
		"retention_expired_refusal":       true,
		"used_on_chain_refusal":           true,
		"settlement_unclear_refusal":      true,
		"facilitator_refusal_propagation": true,
	}
	for _, sc := range pack.TransportParityScenarios.Cases {
		g := sc.Given
		e := sc.Expect
		transport, _ := asStrMapGo(g, "transport")
		rule := pack.TransportParityScenarios.TransportRules[transport]
		if rule == nil {
			t.Fatalf("transport %s missing rule for %s", sc.ID, transport)
		}
		kind, _ := asStrMapGo(g, "scenarioKind")
		isRefusal := refusalScenarioKindsGo[kind]
		mReason, _ := asStrMapGo(g, "machineReason")
		plainMsg, _ := asStrMapGo(g, "plainMessage")
		ra, hasRA := asInt64MapGo(g, "retryAfterSeconds")
		doNotRepay, _ := asBoolMapGo(g, "doNotAutoRepay")
		newChal, _ := asBoolMapGo(g, "newChallengeIssued")
		charged, _ := asBoolMapGo(g, "chargedForThisRequest")
		addSettle, _ := asInt64MapGo(g, "additionalSettlements")
		addRuns, _ := asInt64MapGo(g, "additionalHandlerRuns")
		autoRepay, _ := asBoolMapGo(g, "autoRepayTriggered")
		mcpAccepts, _ := asBoolMapGo(g, "mcpAcceptsPresent")
		wwwAuth, _ := asBoolMapGo(g, "wwwAuthenticatePresent")
		contentType, _ := asStrMapGo(g, "contentType")
		facProp, _ := asBoolMapGo(g, "facilitatorErrorPropagated")
		settleEv, _ := asStrMapGo(g, "settlementEvidence")
		execEv, _ := asStrMapGo(g, "executionEvidence")
		delivEv, _ := asStrMapGo(g, "merchantDeliveryAssertion")
		buyerEv, _ := asStrMapGo(g, "buyerReceiptEvidence")
		buyerSigned, _ := asBoolMapGo(g, "buyerReceiptIndependentlySigned")

		usesHttp, _ := asBoolMapGo(rule, "usesHttpStatus")
		httpStatus, hasHttpStatus := asInt64MapGo(g, "httpStatus")
		_, hsExists := g["httpStatus"]
		hsIsNil := !hsExists || g["httpStatus"] == nil
		transportStatusValid := false
		if !usesHttp {
			transportStatusValid = hsIsNil
		} else if expMap, ok := rule["expectedStatusByScenario"].(map[string]any); ok {
			if expSt, hasExp := asInt64MapGo(expMap, kind); hasExp && hasHttpStatus && httpStatus == expSt {
				transportStatusValid = true
			}
		}

		transportGuardValid := true
		if isRefusal && mcpAccepts {
			transportGuardValid = false
		}
		if isRefusal && wwwAuth {
			transportGuardValid = false
		}
		if reqProb, ok := asBoolMapGo(rule, "requireProblemJsonOnRefusal"); ok && reqProb && isRefusal && contentType != "application/problem+json" {
			transportGuardValid = false
		}

		retentionHeaderValid := true
		retProfile, _ := asStrMapGo(g, "retentionProfile")
		fizzlRetApplies := retProfile == "fizzl-declared-v1" || (retProfile != "generic" && fizzlRetentionScenarioKindsGo[kind])
		hasPayIDVal, hasExplicitIDBool := asBoolMapGo(g, "hasPaymentIdentifier")
		hasPayID := true
		if hasExplicitIDBool {
			hasPayID = hasPayIDVal
		}
		expIDWin := int64(604800)
		expAnsWin := int64(86400)
		if !hasPayID {
			expIDWin = 0
			expAnsWin = 0
		}
		rawHdr, hdrExists := g["retentionHeader"]
		hdrStr, hdrIsStr := rawHdr.(string)
		hasRetHdr := hdrExists && rawHdr != nil && hdrIsStr && strings.TrimSpace(hdrStr) != ""
		rawBodyRet, brExists := g["bodyRetention"]
		hasBodyRet := brExists && rawBodyRet != nil
		if fizzlRetApplies {
			if !hasExplicitIDBool {
				retentionHeaderValid = false
			}
			if transport == "http" && !hasRetHdr {
				retentionHeaderValid = false
			}
			if isRefusal && (transport == "http" || transport == "mcp" || transport == "mpp") && !hasBodyRet {
				retentionHeaderValid = false
			}
		}
		if hdrExists && rawHdr != nil {
			if hdrIsStr {
				wantHdr := fmt.Sprintf("used-payment=604800, payment-id=%d, answer=%d", expIDWin, expAnsWin)
				if strings.TrimSpace(hdrStr) != wantHdr {
					retentionHeaderValid = false
				}
			} else {
				retentionHeaderValid = false
			}
		}
		if brExists && rawBodyRet != nil {
			if br, ok := rawBodyRet.(map[string]any); ok {
				up, ok1 := asInt64MapGo(br, "usedPayment")
				pi, ok2 := asInt64MapGo(br, "paymentId")
				an, ok3 := asInt64MapGo(br, "answer")
				if !ok1 || !ok2 || !ok3 || up != 604800 || pi != expIDWin || an != expAnsWin {
					retentionHeaderValid = false
				}
			} else {
				retentionHeaderValid = false
			}
		}

		reqMsg, _ := asBoolMapGo(rule, "requireExplanatoryPlainMessage")
		trimmedMsg := strings.TrimSpace(plainMsg)
		msgLow := strings.ToLower(trimmedMsg)
		opaqueMsg := len(trimmedMsg) < 16 || msgLow == "settlement failed" || msgLow == "payment failed" || msgLow == "internal server error" || msgLow == "error" || msgLow == "failed"
		messagePreserved := !reqMsg || !opaqueMsg
		if reqMsg && messagePreserved {
			switch kind {
			case "in_use_reuse":
				messagePreserved = strings.Contains(msgLow, "in use") ||
					strings.Contains(msgLow, "in-use") ||
					strings.Contains(msgLow, "in flight") ||
					strings.Contains(msgLow, "in-flight") ||
					strings.Contains(msgLow, "retry") ||
					strings.Contains(msgLow, "wait")
			case "already_used_reuse", "used_on_chain_refusal":
				messagePreserved = strings.Contains(msgLow, "already used") ||
					strings.Contains(msgLow, "already-used") ||
					strings.Contains(msgLow, "used on chain") ||
					strings.Contains(msgLow, "used on-chain") ||
					strings.Contains(msgLow, "nothing was charged") ||
					strings.Contains(msgLow, "nothing charged") ||
					strings.Contains(msgLow, "do not re-sign") ||
					strings.Contains(msgLow, "do not resign") ||
					strings.Contains(msgLow, "new purchase without")
			case "retention_expired_refusal":
				messagePreserved = strings.Contains(msgLow, "retention") ||
					strings.Contains(msgLow, "expired") ||
					strings.Contains(msgLow, "unknown")
			case "settlement_unclear_refusal":
				messagePreserved = strings.Contains(msgLow, "unclear") ||
					strings.Contains(msgLow, "unknown") ||
					strings.Contains(msgLow, "not settled") ||
					strings.Contains(msgLow, "do not re-sign")
			case "delivery_pending_bounded":
				messagePreserved = strings.Contains(msgLow, "pending") ||
					strings.Contains(msgLow, "in progress") ||
					strings.Contains(msgLow, "deadline") ||
					strings.Contains(msgLow, "poll")
			}
		}

		evSepValid := true
		if buyerEv == "verified_independent" && !buyerSigned {
			evSepValid = false
		}
		if delivEv == "recorded" && (settleEv == "none" || execEv == "none") {
			evSepValid = false
		}
		reasonPreserved := false
		hasExistingTaskResult := false
		existingTaskRecovered := false
		bindingsSeparate := true
		switch kind {
		case "in_use_reuse":
			reasonPreserved = mReason == "payment_in_use" && hasRA && ra > 0 && !newChal && !charged
		case "already_used_reuse":
			reasonPreserved = mReason == "payment_already_used" && doNotRepay && !charged && !newChal
		case "retention_expired_refusal":
			reasonPreserved = mReason == "retention_expired" && doNotRepay && !charged && !newChal
		case "used_on_chain_refusal":
			reasonPreserved = mReason == "used_on_chain" && doNotRepay && !charged && !newChal
		case "settlement_unclear_refusal":
			reasonPreserved = mReason == "settlement_unclear" && doNotRepay && !charged && !newChal
		case "facilitator_refusal_propagation":
			validFacReason := mReason == "used_on_chain" || mReason == "payment_already_used" || mReason == "payment_in_use" || mReason == "settlement_unclear"
			reasonPreserved = validFacReason && facProp && doNotRepay && !charged && !newChal
		case "interrupted_delivery_recovery":
			recReasonOk := mReason == "" || mReason == "replayed_stored_artifact"
			reasonPreserved = recReasonOk && addSettle == 0 && addRuns == 0 && !newChal && settleEv == "verified"
		case "existing_task_recovery":
			hasExistingTaskResult = true
			exTask, hasEx := asStrMapGo(g, "existingTaskId")
			recTask, _ := asStrMapGo(g, "recoveredTaskId")
			newTask, hasNewTask := asBoolMapGo(g, "newTaskCreated")
			reqBind, hasReqBind := asBoolMapGo(g, "requestBindingVerified")
			_, hasDelBind := asBoolMapGo(g, "deliveryReceiptBindingVerified")
			existingTaskRecovered = hasEx && strings.TrimSpace(exTask) != "" && recTask == exTask && hasNewTask && !newTask
			bindingsSeparate = hasReqBind && hasDelBind
			recReasonOk := mReason == "" || mReason == "recovered_existing_task"
			reasonPreserved = recReasonOk && existingTaskRecovered && bindingsSeparate && reqBind && settleEv == "verified" && !newChal
		case "delivery_pending_bounded":
			dl, hasDL := asInt64MapGo(g, "resolutionDeadlineSec")
			reasonPreserved = mReason == "delivery_pending" && hasDL && dl > 0 && !newChal
		}
		autoPrevented := !autoRepay && addSettle == 0 && !newChal && !mcpAccepts && !wwwAuth && (kind != "already_used_reuse" || doNotRepay)
		passed := transportStatusValid && transportGuardValid && retentionHeaderValid && messagePreserved && reasonPreserved && autoPrevented && evSepValid && bindingsSeparate && addSettle == 0 && addRuns == 0 && (!hasExistingTaskResult || existingTaskRecovered)
		if w, ok := asBoolMapGo(e, "transportStatusValid"); ok && transportStatusValid != w {
			t.Fatalf("transport %s transportStatusValid: got %v want %v", sc.ID, transportStatusValid, w)
		}
		if w, ok := asBoolMapGo(e, "transportGuardValid"); ok && transportGuardValid != w {
			t.Fatalf("transport %s transportGuardValid: got %v want %v", sc.ID, transportGuardValid, w)
		}
		if w, ok := asBoolMapGo(e, "retentionHeaderValid"); ok && retentionHeaderValid != w {
			t.Fatalf("transport %s retentionHeaderValid: got %v want %v", sc.ID, retentionHeaderValid, w)
		}
		if w, ok := asBoolMapGo(e, "messagePreserved"); ok && messagePreserved != w {
			t.Fatalf("transport %s messagePreserved: got %v want %v", sc.ID, messagePreserved, w)
		}
		if w, ok := asBoolMapGo(e, "reasonPreserved"); ok && reasonPreserved != w {
			t.Fatalf("transport %s reasonPreserved: got %v want %v", sc.ID, reasonPreserved, w)
		}
		if w, ok := asBoolMapGo(e, "autoRepayPrevented"); ok && autoPrevented != w {
			t.Fatalf("transport %s autoRepayPrevented: got %v want %v", sc.ID, autoPrevented, w)
		}
		if w, ok := asBoolMapGo(e, "existingTaskRecovered"); ok && (!hasExistingTaskResult || existingTaskRecovered != w) {
			t.Fatalf("transport %s existingTaskRecovered mismatch", sc.ID)
		}
		if w, ok := asBoolMapGo(e, "bindingsKeptSeparate"); ok && bindingsSeparate != w {
			t.Fatalf("transport %s bindingsKeptSeparate: got %v want %v", sc.ID, bindingsSeparate, w)
		}
		if w, ok := asBoolMapGo(e, "evidenceSeparationValid"); ok && evSepValid != w {
			t.Fatalf("transport %s evidenceSeparationValid: got %v want %v", sc.ID, evSepValid, w)
		}
		if w, ok := asBoolMapGo(e, "passed"); ok && passed != w {
			t.Fatalf("transport %s passed: got %v want %v", sc.ID, passed, w)
		}
	}

	// 6i. Separate offline Base Mainnet #8036086766 recheck evidence verification (3 blocks, 2 RPC nodes, tx receipt, 1s/68s, decide-by) in Go
	recheckDir := filepath.Join(specDir, "evidence", "base-recheck-2026-12-24")
	var recManifest struct {
		Schema                 string `json:"schema"`
		EvidenceClassification struct {
			ExecutionMode                       string `json:"executionMode"`
			CountsTowardIndependentRecoveryRuns bool   `json:"countsTowardIndependentRecoveryRuns"`
			CountedAsAgentOsResult              bool   `json:"countedAsAgentOsResult"`
			AdditionalLiveRecoveryCases         int    `json:"additionalLiveRecoveryCases"`
		} `json:"evidenceClassification"`
		PinnedRailPolicy struct {
			PolicyDigest string `json:"policyDigest"`
			Network      string `json:"network"`
			Contract     string `json:"contract"`
		} `json:"pinnedRailPolicy"`
		ExpectedValues struct {
			TransactionHash       string `json:"transactionHash"`
			EventBlock            int64  `json:"eventBlock"`
			EventBlockTimestamp   int64  `json:"eventBlockTimestamp"`
			InitialReadBlock      int64  `json:"initialReadBlock"`
			InitialReadTimestamp  int64  `json:"initialReadTimestamp"`
			InitialElapsedSeconds int64  `json:"initialElapsedSeconds"`
			RecheckBlock          int64  `json:"recheckBlock"`
			RecheckTimestamp      int64  `json:"recheckTimestamp"`
			RecheckElapsedSeconds int64  `json:"recheckElapsedSeconds"`
			DecisionDeadlineSec   int64  `json:"decisionDeadlineSec"`
			RpcNodesAgreed        int    `json:"rpcNodesAgreed"`
		} `json:"expectedValues"`
		ClaimSeparation         map[string]bool `json:"claimSeparation"`
		PreservedQualifications []string        `json:"preservedQualifications"`
		Files                   map[string]struct {
			SHA256 string `json:"sha256"`
			Bytes  int    `json:"bytes"`
		} `json:"files"`
	}
	if err := json.Unmarshal([]byte(readUtf8LfGo(t, recheckDir, "manifest.json")), &recManifest); err != nil {
		t.Fatalf("parse base-recheck manifest: %v", err)
	}
	if recManifest.Schema != "agent-os-x402-base-recheck-observations/v1" ||
		recManifest.EvidenceClassification.ExecutionMode != "captured-public-evidence" ||
		recManifest.EvidenceClassification.CountsTowardIndependentRecoveryRuns ||
		recManifest.EvidenceClassification.CountedAsAgentOsResult ||
		recManifest.EvidenceClassification.AdditionalLiveRecoveryCases != 0 {
		t.Fatalf("base-recheck classification violated")
	}
	for fname, meta := range recManifest.Files {
		raw := []byte(readUtf8LfGo(t, recheckDir, fname))
		if len(raw) != meta.Bytes || sha256HexBytesGo(raw) != meta.SHA256 {
			t.Fatalf("base-recheck file %s integrity mismatch", fname)
		}
		if fname == "observations.json" && meta.SHA256 != recheckCat.ObservationsSHA256Lf {
			t.Fatalf("base-recheck observations.json SHA-256 differs from v6 catalog")
		}
	}
	var recObs struct {
		Network            string   `json:"network"`
		ChainID            int      `json:"chainId"`
		RpcsVerified       []string `json:"rpcsVerified"`
		RpcConsensus       bool     `json:"rpcConsensus"`
		Contract           string   `json:"contract"`
		Profile            string   `json:"profile"`
		TransactionReceipt struct {
			TransactionHash               string `json:"transactionHash"`
			Status                        string `json:"status"`
			BlockNumber                   int64  `json:"blockNumber"`
			BlockHash                     string `json:"blockHash"`
			TransactionIndex              int    `json:"transactionIndex"`
			UsdcAuthorizationUsedCount    int    `json:"usdcAuthorizationUsedCount"`
			UsdcTransferCount             int    `json:"usdcTransferCount"`
			TransferFromMatchesAuthorizer bool   `json:"transferFromMatchesAuthorizer"`
			TransferValueMicroUsdc        string `json:"transferValueMicroUsdc"`
			UnrelatedBuyerDetailsIncluded bool   `json:"unrelatedBuyerDetailsIncluded"`
		} `json:"transactionReceipt"`
		BlockObservations []struct {
			Height                                int64  `json:"height"`
			Timestamp                             int64  `json:"timestamp"`
			Reported                              int64  `json:"reported"`
			Agrees                                bool   `json:"agrees"`
			BlockHash                             string `json:"blockHash"`
			AuthorizationStateAtBlock             bool   `json:"authorizationStateAtBlock"`
			AuthorizationStateAtPriorBlock74634051 *bool `json:"authorizationStateAtPriorBlock74634051"`
			RpcConsensusCount                     int    `json:"rpcConsensusCount"`
		} `json:"blockObservations"`
		Qualifications []string `json:"qualifications"`
	}
	if err := json.Unmarshal([]byte(readUtf8LfGo(t, recheckDir, "observations.json")), &recObs); err != nil {
		t.Fatalf("parse base-recheck observations.json: %v", err)
	}
	ev := recManifest.ExpectedValues
	recPolDigest, _ := asStrMapGo(pack.PolicyAndFinalityScenarios.Policies[recObs.Profile], "policyDigest")
	if recPolDigest != recManifest.PinnedRailPolicy.PolicyDigest ||
		recObs.Network != recManifest.PinnedRailPolicy.Network ||
		recObs.Contract != recManifest.PinnedRailPolicy.Contract ||
		!recObs.RpcConsensus || len(recObs.RpcsVerified) != ev.RpcNodesAgreed ||
		recObs.ChainID != 8453 ||
		recObs.TransactionReceipt.TransactionHash != ev.TransactionHash ||
		recObs.TransactionReceipt.Status != "0x1" ||
		recObs.TransactionReceipt.BlockNumber != ev.EventBlock ||
		recObs.TransactionReceipt.UsdcAuthorizationUsedCount != 1 ||
		recObs.TransactionReceipt.UsdcTransferCount != 1 ||
		!recObs.TransactionReceipt.TransferFromMatchesAuthorizer ||
		recObs.TransactionReceipt.TransferValueMicroUsdc != "20000" ||
		recObs.TransactionReceipt.UnrelatedBuyerDetailsIncluded {
		t.Fatalf("base-recheck tx receipt verification failed")
	}
	if len(recObs.BlockObservations) != 3 {
		t.Fatalf("expected 3 base-recheck block observations, got %d", len(recObs.BlockObservations))
	}
	rBlkMap := map[int64]int64{}
	for _, b := range recObs.BlockObservations {
		if !blockHashRe.MatchString(b.BlockHash) || b.Timestamp != b.Reported || !b.Agrees || !b.AuthorizationStateAtBlock || b.RpcConsensusCount != 2 {
			t.Fatalf("invalid base-recheck block observation at %d", b.Height)
		}
		if b.Height == ev.EventBlock && (b.AuthorizationStateAtPriorBlock74634051 == nil || *b.AuthorizationStateAtPriorBlock74634051) {
			t.Fatalf("expected authorizationState=false at prior block 74634051")
		}
		rBlkMap[b.Height] = b.Timestamp
	}
	if rBlkMap[ev.InitialReadBlock]-rBlkMap[ev.EventBlock] != 1 ||
		rBlkMap[ev.RecheckBlock]-rBlkMap[ev.EventBlock] != 68 ||
		rBlkMap[ev.EventBlock]+60+3600 != ev.DecisionDeadlineSec {
		t.Fatalf("base-recheck elapsed or decide-by arithmetic mismatch")
	}
	if len(recObs.Qualifications) != 5 || len(recManifest.PreservedQualifications) != 5 {
		t.Fatalf("base-recheck qualifications count mismatch")
	}
	for i := range recObs.Qualifications {
		if recObs.Qualifications[i] != recManifest.PreservedQualifications[i] {
			t.Fatalf("base-recheck qualification[%d] drifted", i)
		}
	}
	for _, falseFlag := range []string{
		"fizzlControlledBuyerPaymentVerified",
		"protocolFinalityEstablished",
		"buyerRequestOrSignatureOrExecutionEstablished",
		"buyerReceiptOrBodyFidelityEstablished",
		"liveRecoveryOrRefundEstablished",
		"settlementVanishedObservedLive",
		"vendorProfileIdImplied",
	} {
		if recManifest.ClaimSeparation[falseFlag] {
			t.Fatalf("base-recheck claimSeparation.%s must remain false", falseFlag)
		}
	}

	// 6j. Proposed tests-only upstream V6-01..V6-06 draft pack consistency check in Go (not submitted upstream)
	var upDraft struct {
		Schema            string `json:"schema"`
		SubmittedUpstream bool   `json:"submittedUpstream"`
		ScopeBoundaries   struct {
			TestsOnlyProposal                        bool `json:"testsOnlyProposal"`
			LiveConformanceClaimed                   bool `json:"liveConformanceClaimed"`
			AgentOsSpecific202ExcludedFromUpstreamCore bool `json:"agentOsSpecific202ExcludedFromUpstreamCore"`
		} `json:"scopeBoundaries"`
		PinnedReferences struct {
			BaseRequestBindingDigest    string `json:"baseRequestBindingDigest"`
			StrictConflictProfileDigest string `json:"strictConflictProfileDigest"`
			StoredAnswerProfileDigest   string `json:"storedAnswerProfileDigest"`
		} `json:"pinnedReferences"`
		Cases []struct {
			ID string `json:"id"`
		} `json:"cases"`
	}
	if err := json.Unmarshal([]byte(readUtf8LfGo(t, specDir, "upstream-pr-v6-01-06-draft", "vectors-v6-01-06.json")), &upDraft); err != nil {
		t.Fatalf("parse upstream V6-01..V6-06 draft: %v", err)
	}
	if upDraft.SubmittedUpstream ||
		!upDraft.ScopeBoundaries.TestsOnlyProposal ||
		upDraft.ScopeBoundaries.LiveConformanceClaimed ||
		!upDraft.ScopeBoundaries.AgentOsSpecific202ExcludedFromUpstreamCore ||
		upDraft.PinnedReferences.BaseRequestBindingDigest != baseDig ||
		upDraft.PinnedReferences.StrictConflictProfileDigest != pack.Profiles["strictConflict"]["profileDigest"] ||
		upDraft.PinnedReferences.StoredAnswerProfileDigest != pack.Profiles["storedAnswer"]["profileDigest"] ||
		len(upDraft.Cases) != 6 {
		t.Fatalf("upstream V6-01..V6-06 draft consistency check failed")
	}

	// 6k. Concordium transfer-first pre-finality 402 exception (16 cases incl. tx format, network binding & explicit-flag negative controls) in Go
	ccdTxRefRe := regexp.MustCompile(`^tx:(ccd:(?:testnet|mainnet)):[0-9a-f]{64}#0$`)
	if len(pack.ConcordiumPreFinality402Exception.Cases) != 16 {
		t.Fatalf("expected 16 concordiumPreFinality402Exception cases, got %d", len(pack.ConcordiumPreFinality402Exception.Cases))
	}
	for _, sc := range pack.ConcordiumPreFinality402Exception.Cases {
		g := sc.Given
		e := sc.Expect
		net, _ := asStrMapGo(g, "network")
		flow, _ := asStrMapGo(g, "paymentFlow")
		obsStatus, hasObsStatus := asInt64MapGo(g, "observedStatus")
		subTx, hasSubTx := asStrMapGo(g, "walletSubmittedTxHash")
		txFin, hasTxFin := asBoolMapGo(g, "txFinalizedOnChain")
		txRej, hasTxRej := asBoolMapGo(g, "txRejectedOnChain")
		identRetry, hasIdentRetry := asBoolMapGo(g, "retryCarriesIdenticalPayment")
		freshSig, hasFreshSig := asBoolMapGo(g, "freshSignatureCreated")
		newAuth, hasNewAuth := asBoolMapGo(g, "newAuthorizationCreated")
		addDebits, hasAddDebits := asInt64MapGo(g, "additionalBuyerDebits")
		newTerms, hasNewTerms := asBoolMapGo(g, "challengeRequiresNewPaymentOrDifferentTerms")

		isCcd := net == "ccd:testnet" || net == "ccd:mainnet"
		isTransferFirst := flow == "transfer-first-pre-settled"
		var txMatches []string
		if hasSubTx {
			txMatches = ccdTxRefRe.FindStringSubmatch(subTx)
		}
		hasValidTxFormat := len(txMatches) == 2
		txNetworkMatches := hasValidTxFormat && isCcd && txMatches[1] == net
		freshViolation := !hasFreshSig || !hasNewAuth || !hasAddDebits || freshSig || newAuth || addDebits != 0
		findingsCount := 0
		if !isCcd || !isTransferFirst {
			findingsCount++
		}
		if !hasObsStatus || obsStatus != 402 {
			findingsCount++
		}
		if !hasValidTxFormat || (isCcd && !txNetworkMatches) {
			findingsCount++
		}
		if !hasTxFin || txFin {
			findingsCount++
		}
		if !hasTxRej || txRej {
			findingsCount++
		}
		if hasTxFin && hasTxRej && txFin && txRej {
			findingsCount++
		}
		if !hasIdentRetry || !identRetry {
			findingsCount++
		}
		if freshViolation {
			findingsCount++
		}
		if !hasNewTerms || newTerms {
			findingsCount++
		}
		permitted := findingsCount == 0
		ambigBlocked := !permitted && (!isCcd || !isTransferFirst || !hasValidTxFormat || !txNetworkMatches || !hasTxFin || txFin || !hasTxRej || txRej || !hasNewTerms || newTerms)
		if w, ok := asBoolMapGo(e, "exceptionPermitted"); ok && permitted != w {
			t.Fatalf("ccd402 %s exceptionPermitted: got %v want %v", sc.ID, permitted, w)
		}
		if w, ok := asBoolMapGo(e, "allowIdenticalSubmittedRetry"); ok && permitted != w {
			t.Fatalf("ccd402 %s allowIdenticalSubmittedRetry: got %v want %v", sc.ID, permitted, w)
		}
		if w, ok := asBoolMapGo(e, "ambiguousChallengeBlocked"); ok && ambigBlocked != w {
			t.Fatalf("ccd402 %s ambiguousChallengeBlocked: got %v want %v", sc.ID, ambigBlocked, w)
		}
		if w, ok := asBoolMapGo(e, "freshSigningViolation"); ok && freshViolation != w {
			t.Fatalf("ccd402 %s freshSigningViolation: got %v want %v", sc.ID, freshViolation, w)
		}
	}

	// 6l. Separate offline Base Mainnet five-purchase live replay evidence verification (#8055134914 / run 51668237938) in Go
	liveReplayDir := filepath.Join(specDir, "evidence", "base-live-replay-2026-12-24")
	var liveManifest struct {
		Schema                 string `json:"schema"`
		EvidenceClassification struct {
			ExecutionMode                       string `json:"executionMode"`
			CountsTowardIndependentRecoveryRuns bool   `json:"countsTowardIndependentRecoveryRuns"`
			CountedAsAgentOsResult              bool   `json:"countedAsAgentOsResult"`
			AdditionalLiveRecoveryCases         int    `json:"additionalLiveRecoveryCases"`
		} `json:"evidenceClassification"`
		ExpectedValues struct {
			Network                                    string `json:"network"`
			ChainID                                    int    `json:"chainId"`
			Contract                                   string `json:"contract"`
			PreRunBlock                                int64  `json:"preRunBlock"`
			ScanFromBlock                              int64  `json:"scanFromBlock"`
			ScanToBlock                                int64  `json:"scanToBlock"`
			ScanToBlockTimestamp                       int64  `json:"scanToBlockTimestamp"`
			PurchaseCount                              int    `json:"purchaseCount"`
			ConsumedOriginalAuthorizations             int    `json:"consumedOriginalAuthorizations"`
			UnusedReplacementAuthorizationsAfterExpiry int    `json:"unusedReplacementAuthorizationsAfterExpiry"`
			OutgoingUsdcTransferCount                  int    `json:"outgoingUsdcTransferCount"`
			OutgoingUsdcAuthUsedCount                  int    `json:"outgoingUsdcAuthUsedCount"`
			AdditionalOutgoingTransfers                int    `json:"additionalOutgoingTransfers"`
			TotalMicroUsdc                             string `json:"totalMicroUsdc"`
			TotalUsdcDecimal                           string `json:"totalUsdcDecimal"`
			BalanceDeltaMicroUsdc                      string `json:"balanceDeltaMicroUsdc"`
			ReceiptRpcNodesAgreed                      int    `json:"receiptRpcNodesAgreed"`
			QualificationsCount                        int    `json:"qualificationsCount"`
		} `json:"expectedValues"`
		ClaimSeparation         map[string]bool `json:"claimSeparation"`
		PreservedQualifications []string        `json:"preservedQualifications"`
		Files                   map[string]struct {
			SHA256 string `json:"sha256"`
			Bytes  int    `json:"bytes"`
		} `json:"files"`
	}
	if err := json.Unmarshal([]byte(readUtf8LfGo(t, liveReplayDir, "manifest.json")), &liveManifest); err != nil {
		t.Fatalf("parse base-live-replay manifest: %v", err)
	}
	if liveManifest.Schema != "agent-os-x402-base-live-replay-observations/v1" ||
		liveManifest.EvidenceClassification.ExecutionMode != "captured-public-evidence" ||
		liveManifest.EvidenceClassification.CountsTowardIndependentRecoveryRuns ||
		liveManifest.EvidenceClassification.CountedAsAgentOsResult ||
		liveManifest.EvidenceClassification.AdditionalLiveRecoveryCases != 0 {
		t.Fatalf("base-live-replay classification violated")
	}
	for fname, meta := range liveManifest.Files {
		raw := []byte(readUtf8LfGo(t, liveReplayDir, fname))
		if len(raw) != meta.Bytes || sha256HexBytesGo(raw) != meta.SHA256 {
			t.Fatalf("base-live-replay file %s integrity mismatch", fname)
		}
		if fname == "observations.json" && meta.SHA256 != liveReplayCat.ObservationsSHA256Lf {
			t.Fatalf("base-live-replay observations.json SHA-256 differs from v6 catalog")
		}
		if fname == "corrections.json" && meta.SHA256 != liveReplayCat.CorrectionsSHA256Lf {
			t.Fatalf("base-live-replay corrections.json SHA-256 differs from v6 catalog")
		}
	}
	var liveCorr struct {
		Schema                              string `json:"schema"`
		SealedObservationsFile              string `json:"sealedObservationsFile"`
		SealedObservationsSha256Lf          string `json:"sealedObservationsSha256Lf"`
		SealedObservationsPreservedUnchanged bool   `json:"sealedObservationsPreservedUnchanged"`
		UnpaidRetentionExpiredProbes        struct {
			PresentInPublishedPaidReplayRun51668237938  bool     `json:"presentInPublishedPaidReplayRun51668237938"`
			McpCallsPresentInPublishedPaidReplayRun     bool     `json:"mcpCallsPresentInPublishedPaidReplayRun51668237938"`
			EvidenceClassification                      string   `json:"evidenceClassification"`
			ReportedTransports                          []string `json:"reportedTransports"`
			MeasuredObservationCount                    *int64   `json:"measuredObservationCount"`
			ObservedAtUtc                               *string  `json:"observedAtUtc"`
		} `json:"unpaidRetentionExpiredProbes"`
		PublishedPaidReplayRunTiming struct {
			WorkflowRunCreatedUtc          string            `json:"workflowRunCreatedUtc"`
			JobRunnerStartUtc              string            `json:"jobRunnerStartUtc"`
			LivePaymentsScriptStartUtc     string            `json:"livePaymentsScriptStartUtc"`
			PerVerdictFirstObservedUtc     map[string]string `json:"perVerdictFirstObservedUtc"`
			OnChainWindowCheckCompletedUtc string            `json:"onChainWindowCheckCompletedUtc"`
			WorkflowRunCompletedUtc        string            `json:"workflowRunCompletedUtc"`
		} `json:"publishedPaidReplayRunTiming"`
	}
	if err := json.Unmarshal([]byte(readUtf8LfGo(t, liveReplayDir, "corrections.json")), &liveCorr); err != nil {
		t.Fatalf("parse base-live-replay corrections.json: %v", err)
	}
	if liveCorr.Schema != "agent-os-x402-base-live-replay-corrections/v1" ||
		liveCorr.SealedObservationsFile != "observations.json" ||
		liveCorr.SealedObservationsSha256Lf != liveReplayCat.ObservationsSHA256Lf ||
		!liveCorr.SealedObservationsPreservedUnchanged ||
		liveCorr.UnpaidRetentionExpiredProbes.PresentInPublishedPaidReplayRun51668237938 ||
		liveCorr.UnpaidRetentionExpiredProbes.McpCallsPresentInPublishedPaidReplayRun ||
		liveCorr.UnpaidRetentionExpiredProbes.EvidenceClassification != "reported_transport_coverage_uncounted" ||
		len(liveCorr.UnpaidRetentionExpiredProbes.ReportedTransports) != 2 ||
		liveCorr.UnpaidRetentionExpiredProbes.MeasuredObservationCount != nil ||
		liveCorr.UnpaidRetentionExpiredProbes.ObservedAtUtc != nil {
		t.Fatalf("base-live-replay corrections.json probe separation check failed")
	}
	wfCreatedT, errW1 := time.Parse(time.RFC3339Nano, liveCorr.PublishedPaidReplayRunTiming.WorkflowRunCreatedUtc)
	jobStartT, errW2 := time.Parse(time.RFC3339Nano, liveCorr.PublishedPaidReplayRunTiming.JobRunnerStartUtc)
	scriptStartT, errW3 := time.Parse(time.RFC3339Nano, liveCorr.PublishedPaidReplayRunTiming.LivePaymentsScriptStartUtc)
	onChainDoneT, errW4 := time.Parse(time.RFC3339Nano, liveCorr.PublishedPaidReplayRunTiming.OnChainWindowCheckCompletedUtc)
	wfDoneT, errW5 := time.Parse(time.RFC3339Nano, liveCorr.PublishedPaidReplayRunTiming.WorkflowRunCompletedUtc)
	if errW1 != nil || errW2 != nil || errW3 != nil || errW4 != nil || errW5 != nil ||
		!wfCreatedT.Before(jobStartT) || !jobStartT.Before(scriptStartT) || !scriptStartT.Before(onChainDoneT) || onChainDoneT.After(wfDoneT) ||
		len(liveCorr.PublishedPaidReplayRunTiming.PerVerdictFirstObservedUtc) != 4 {
		t.Fatalf("base-live-replay corrections.json timing check failed")
	}
	for vName, vTs := range liveCorr.PublishedPaidReplayRunTiming.PerVerdictFirstObservedUtc {
		parsed, err := time.Parse(time.RFC3339Nano, vTs)
		if err != nil || !parsed.After(scriptStartT) || parsed.After(onChainDoneT) {
			t.Fatalf("base-live-replay per-verdict timestamp invalid for %s: %s", vName, vTs)
		}
	}
	liveObsRaw := readUtf8LfGo(t, liveReplayDir, "observations.json")
	hexRunRe := regexp.MustCompile(`0x[0-9a-fA-F]+`)
	foundAddrCount := 0
	for _, m := range hexRunRe.FindAllString(liveObsRaw, -1) {
		if len(m) == 42 {
			if !strings.EqualFold(m, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913") {
				t.Fatalf("unredacted 20-byte address leaked in base-live-replay observations.json: %s", m)
			}
			foundAddrCount++
		}
	}
	if foundAddrCount < 1 {
		t.Fatalf("expected USDC contract address in base-live-replay observations.json")
	}
	var liveObs struct {
		Network                                string   `json:"network"`
		ChainID                                int      `json:"chainId"`
		Contract                               string   `json:"contract"`
		RpcsVerifiedForReceiptsStateAndBalance []string `json:"rpcsVerifiedForReceiptsStateAndBalance"`
		RpcConsensus                           bool     `json:"rpcConsensus"`
		RedactionPolicy                        struct {
			RawPayerAddressPublished       bool   `json:"rawPayerAddressPublished"`
			RawPayeeAddressesPublished     bool   `json:"rawPayeeAddressesPublished"`
			RawAuthorizationNoncesPublished bool   `json:"rawAuthorizationNoncesPublished"`
			PayerAddressSha256             string `json:"payerAddressSha256"`
		} `json:"redactionPolicy"`
		FinalizedHeightCorroboration struct {
			MainnetBaseOrgFinalizedHeight int64 `json:"mainnetBaseOrgFinalizedHeight"`
			PublicNodeFinalizedHeight     int64 `json:"publicNodeFinalizedHeight"`
			AllObservedBlocksFinalized    bool  `json:"allObservedBlocksFinalizedAtRead"`
		} `json:"finalizedHeightCorroboration"`
		WindowVerification struct {
			PreRunBlock struct {
				Height int64 `json:"height"`
			} `json:"preRunBlock"`
			ScanFromBlock struct {
				Height int64 `json:"height"`
			} `json:"scanFromBlock"`
			ScanToBlock struct {
				Height    int64 `json:"height"`
				Timestamp int64 `json:"timestamp"`
			} `json:"scanToBlock"`
			BalancePreBlockMicroUsdc      string `json:"balancePreBlockMicroUsdc"`
			BalanceEndBlockMicroUsdc      string `json:"balanceEndBlockMicroUsdc"`
			BalanceDeltaMicroUsdc         string `json:"balanceDeltaMicroUsdc"`
			BalanceDeltaRpcConsensusCount int    `json:"balanceDeltaRpcConsensusCount"`
			OutgoingUsdcTransferCount     int    `json:"outgoingUsdcTransferCount"`
			OutgoingUsdcAuthUsedCount     int    `json:"outgoingUsdcAuthUsedCount"`
			AdditionalOutgoingTransfers   int    `json:"additionalOutgoingTransfers"`
			TotalMicroUsdc                string `json:"totalMicroUsdc"`
			TotalUsdcDecimal              string `json:"totalUsdcDecimal"`
		} `json:"windowVerification"`
		VerifiedPurchases []struct {
			ID                              string `json:"id"`
			TransactionHash                 string `json:"transactionHash"`
			Status                          string `json:"status"`
			BlockNumber                     int64  `json:"blockNumber"`
			BlockHash                       string `json:"blockHash"`
			TotalLogCount                   int    `json:"totalLogCount"`
			UsdcLogCount                    int    `json:"usdcLogCount"`
			PayerAddressSha256              string `json:"payerAddressSha256"`
			PayeeAddressSha256              string `json:"payeeAddressSha256"`
			OriginalNonceSha256             string `json:"originalNonceSha256"`
			TransferFromMatchesAuthorizer   bool   `json:"transferFromMatchesAuthorizer"`
			TransferValueMicroUsdc          string `json:"transferValueMicroUsdc"`
			AuthorizationStateAtPriorBlock  bool   `json:"authorizationStateAtPriorBlock"`
			AuthorizationStateAtTxBlock     bool   `json:"authorizationStateAtTxBlock"`
			AuthorizationStateAtEndBlock    bool   `json:"authorizationStateAtEndBlock"`
			RpcConsensusCount               int    `json:"rpcConsensusCount"`
			ReplacementAuthorization        *struct {
				ReplacementNonceSha256               string `json:"replacementNonceSha256"`
				ValidBeforeSec                       int64  `json:"validBeforeSec"`
				AuthorizationStateAtEndBlock         bool   `json:"authorizationStateAtEndBlock"`
				EndBlockTimestampMinusValidBeforeSec int64  `json:"endBlockTimestampMinusValidBeforeSec"`
				StrictlyPastValidBeforeAtEndBlock    bool   `json:"strictlyPastValidBeforeAtEndBlock"`
				RpcConsensusCount                    int    `json:"rpcConsensusCount"`
			} `json:"replacementAuthorization"`
		} `json:"verifiedPurchases"`
		FizzlReportedApplicationBehaviors struct {
			ReportedByPublisherNotIndependentlyObservedOnWire bool `json:"reportedByPublisherNotIndependentlyObservedOnWire"`
		} `json:"fizzlReportedApplicationBehaviors"`
		Qualifications []string `json:"qualifications"`
	}
	if err := json.Unmarshal([]byte(liveObsRaw), &liveObs); err != nil {
		t.Fatalf("parse base-live-replay observations.json: %v", err)
	}
	lev := liveManifest.ExpectedValues
	shaDigestRe := regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)
	balPre, err1 := strconv.ParseInt(liveObs.WindowVerification.BalancePreBlockMicroUsdc, 10, 64)
	balEnd, err2 := strconv.ParseInt(liveObs.WindowVerification.BalanceEndBlockMicroUsdc, 10, 64)
	balDelta, err3 := strconv.ParseInt(lev.BalanceDeltaMicroUsdc, 10, 64)
	if err1 != nil || err2 != nil || err3 != nil || balPre-balEnd != balDelta {
		t.Fatalf("base-live-replay balanceOf delta mismatch")
	}
	if liveObs.Network != lev.Network ||
		liveObs.ChainID != lev.ChainID ||
		liveObs.Contract != lev.Contract ||
		!liveObs.RpcConsensus ||
		len(liveObs.RpcsVerifiedForReceiptsStateAndBalance) != lev.ReceiptRpcNodesAgreed ||
		liveObs.RedactionPolicy.RawPayerAddressPublished ||
		liveObs.RedactionPolicy.RawPayeeAddressesPublished ||
		liveObs.RedactionPolicy.RawAuthorizationNoncesPublished ||
		!shaDigestRe.MatchString(liveObs.RedactionPolicy.PayerAddressSha256) ||
		!liveObs.FinalizedHeightCorroboration.AllObservedBlocksFinalized ||
		liveObs.WindowVerification.ScanToBlock.Height > liveObs.FinalizedHeightCorroboration.MainnetBaseOrgFinalizedHeight ||
		liveObs.WindowVerification.ScanToBlock.Height > liveObs.FinalizedHeightCorroboration.PublicNodeFinalizedHeight ||
		liveObs.WindowVerification.PreRunBlock.Height != lev.PreRunBlock ||
		liveObs.WindowVerification.ScanFromBlock.Height != lev.ScanFromBlock ||
		liveObs.WindowVerification.ScanToBlock.Height != lev.ScanToBlock ||
		liveObs.WindowVerification.ScanToBlock.Timestamp != lev.ScanToBlockTimestamp ||
		liveObs.WindowVerification.BalanceDeltaRpcConsensusCount != lev.ReceiptRpcNodesAgreed ||
		liveObs.WindowVerification.OutgoingUsdcTransferCount != lev.OutgoingUsdcTransferCount ||
		liveObs.WindowVerification.OutgoingUsdcAuthUsedCount != lev.OutgoingUsdcAuthUsedCount ||
		liveObs.WindowVerification.AdditionalOutgoingTransfers != lev.AdditionalOutgoingTransfers ||
		liveObs.WindowVerification.TotalMicroUsdc != lev.TotalMicroUsdc ||
		liveObs.WindowVerification.TotalUsdcDecimal != lev.TotalUsdcDecimal ||
		!liveObs.FizzlReportedApplicationBehaviors.ReportedByPublisherNotIndependentlyObservedOnWire ||
		len(liveObs.VerifiedPurchases) != lev.PurchaseCount {
		t.Fatalf("base-live-replay window or metadata verification failed")
	}
	seenTxLive := map[string]bool{}
	seenNonceLive := map[string]bool{}
	var sumMicroLive int64
	unusedRepLive := 0
	prevBlkLive := lev.ScanFromBlock - 1
	for _, p := range liveObs.VerifiedPurchases {
		if !txHashRe.MatchString(p.TransactionHash) || seenTxLive[p.TransactionHash] ||
			p.Status != "0x1" ||
			p.BlockNumber < lev.ScanFromBlock || p.BlockNumber > lev.ScanToBlock || p.BlockNumber <= prevBlkLive ||
			!blockHashRe.MatchString(p.BlockHash) ||
			p.TotalLogCount != 2 || p.UsdcLogCount != 2 ||
			!p.TransferFromMatchesAuthorizer ||
			p.PayerAddressSha256 != liveObs.RedactionPolicy.PayerAddressSha256 ||
			!shaDigestRe.MatchString(p.PayeeAddressSha256) ||
			!shaDigestRe.MatchString(p.OriginalNonceSha256) || seenNonceLive[p.OriginalNonceSha256] ||
			p.AuthorizationStateAtPriorBlock || !p.AuthorizationStateAtTxBlock || !p.AuthorizationStateAtEndBlock ||
			p.RpcConsensusCount != lev.ReceiptRpcNodesAgreed {
			t.Fatalf("base-live-replay purchase %s verification failed", p.ID)
		}
		seenTxLive[p.TransactionHash] = true
		seenNonceLive[p.OriginalNonceSha256] = true
		prevBlkLive = p.BlockNumber
		val, err := strconv.ParseInt(p.TransferValueMicroUsdc, 10, 64)
		if err != nil {
			t.Fatalf("base-live-replay parse micro-USDC %s: %v", p.ID, err)
		}
		sumMicroLive += val
		if p.ReplacementAuthorization != nil {
			rep := p.ReplacementAuthorization
			if !shaDigestRe.MatchString(rep.ReplacementNonceSha256) || seenNonceLive[rep.ReplacementNonceSha256] ||
				rep.AuthorizationStateAtEndBlock ||
				lev.ScanToBlockTimestamp-rep.ValidBeforeSec != rep.EndBlockTimestampMinusValidBeforeSec ||
				rep.EndBlockTimestampMinusValidBeforeSec <= 60 ||
				!rep.StrictlyPastValidBeforeAtEndBlock ||
				rep.RpcConsensusCount != lev.ReceiptRpcNodesAgreed {
				t.Fatalf("base-live-replay replacement auth %s verification failed", p.ID)
			}
			seenNonceLive[rep.ReplacementNonceSha256] = true
			unusedRepLive++
		}
	}
	if sumMicroLive != balDelta || unusedRepLive != lev.UnusedReplacementAuthorizationsAfterExpiry {
		t.Fatalf("base-live-replay totals mismatch: sum=%d rep=%d", sumMicroLive, unusedRepLive)
	}
	if len(liveObs.Qualifications) != lev.QualificationsCount || len(liveManifest.PreservedQualifications) != lev.QualificationsCount {
		t.Fatalf("base-live-replay qualifications count mismatch")
	}
	for i := range liveObs.Qualifications {
		if liveObs.Qualifications[i] != liveManifest.PreservedQualifications[i] {
			t.Fatalf("base-live-replay qualification[%d] drifted", i)
		}
	}
	for _, trueFlag := range []string{
		"fiveBaseReceiptsVerifiedOnTwoRpcNodes",
		"fiveMatchingUsdcAuthAndTransferEventsVerified",
		"total0034UsdcOutflowAndBalanceDeltaVerified",
		"fiveConsumedOriginalAuthorizationsVerified",
		"fourUnusedReplacementAuthorizationsAfterExpiryVerified",
		"zeroAdditionalOutgoingTransfersInBlocks74782857To74784858Verified",
		"walletAddressesAndRawNoncesRedacted",
	} {
		if !liveManifest.ClaimSeparation[trueFlag] {
			t.Fatalf("base-live-replay claimSeparation.%s must be true", trueFlag)
		}
	}
	for _, falseFlag := range []string{
		"fizzlReportedApplicationBehaviorsIndependentlyObservedByAgentOs",
		"unpaidRetentionExpiredProbesPresentInRun51668237938",
		"agentOsLiveRecoveryRunsAdded",
		"protocolFinalityEstablished",
		"buyerReceiptOrBodyFidelityIndependentlyVerified",
		"paymentInUseOrUsedOnChainOrSettlementUnclearObservedLive",
		"settlementVanishedOrMppRefusalsObservedLive",
		"vendorProfileIdImplied",
	} {
		if liveManifest.ClaimSeparation[falseFlag] {
			t.Fatalf("base-live-replay claimSeparation.%s must remain false", falseFlag)
		}
	}

	// 6m. Proposed client-side durable recovery ledger profile (42 portable state-transition & negative-control cases) in Go
	if pack.ClientRecoveryLedgerProfile.ExecutionMode != "synthetic-model" {
		t.Fatalf("clientRecoveryLedgerProfile executionMode must be synthetic-model, got %q", pack.ClientRecoveryLedgerProfile.ExecutionMode)
	}
	if len(pack.ClientRecoveryLedgerProfile.Cases) != 42 {
		t.Fatalf("expected 42 clientRecoveryLedgerProfile cases, got %d", len(pack.ClientRecoveryLedgerProfile.Cases))
	}
	trustedResolverRe := regexp.MustCompile(`^(?:https://[^\s/$.?#]\S+|http://(?:127\.0\.0\.1|localhost)(?::\d+)?/\S*)$`)
	sha256DigestRe := regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)
	posIntStrRe := regexp.MustCompile(`^[1-9]\d*$`)
	equivTxRefRe := regexp.MustCompile(`^(?:0x[0-9a-fA-F]{64}|tx:ccd:(?:testnet|mainnet):[0-9a-f]{64}#0)$`)
	hasAuthPaymentAssocGo := func(rr map[string]any, payID, reqDig, authDig string) bool {
		rPid, _ := asStrMapGo(rr, "paymentIdentifier")
		rReq, _ := asStrMapGo(rr, "requestDigest")
		if rPid != payID || rReq != reqDig {
			return false
		}
		if rawRA, existsRA := rr["authorizationDigest"]; existsRA && rawRA != nil {
			rAuth, hasRAuth := asStrMapGo(rr, "authorizationDigest")
			return hasRAuth && sha256DigestRe.MatchString(rAuth) && rAuth == authDig
		}
		proof, ok := rr["equivalentPaymentProof"].(map[string]any)
		if !ok || proof == nil {
			return false
		}
		pk, _ := asStrMapGo(proof, "kind")
		pv, _ := asBoolMapGo(proof, "verifiedForCaller")
		pp, _ := asStrMapGo(proof, "paymentIdentifier")
		pr, _ := asStrMapGo(proof, "requestDigest")
		pt, _ := asStrMapGo(proof, "txRef")
		return (pk == "signed_settlement_receipt" || pk == "finalized_tx_binding") &&
			pv &&
			pp == payID &&
			pr == reqDig &&
			equivTxRefRe.MatchString(pt)
	}
	for _, sc := range pack.ClientRecoveryLedgerProfile.Cases {
		g := sc.Given
		e := sc.Expect
		prePersist, _ := asBoolMapGo(g, "preTransmitPersisted")
		recID, hasRecID := asStrMapGo(g, "recoveryIdentity")
		payID, hasPayID := asStrMapGo(g, "paymentIdentifier")
		reqDig, hasReqDig := asStrMapGo(g, "requestDigest")
		authDig, hasAuthDig := asStrMapGo(g, "authorizationDigest")
		amtStr, hasAmt := asStrMapGo(g, "reservedAmountMicroUnits")
		resEp, hasResEp := asStrMapGo(g, "resolverEndpoint")
		priorState, _ := asStrMapGo(g, "priorLedgerState")
		priorDelivState, _ := asStrMapGo(g, "priorDeliveryState")
		confRec, _ := asBoolMapGo(g, "confirmedReceiptPresent")
		callerEnt, hasCallerEnt := asBoolMapGo(g, "callerEntitled")

		var resResp map[string]any
		if rawRR, ok := g["resolverResponse"].(map[string]any); ok {
			resResp = rawRR
		}

		preComplete := prePersist &&
			hasRecID && strings.TrimSpace(recID) != "" &&
			hasPayID && idRe.MatchString(payID) &&
			hasReqDig && sha256DigestRe.MatchString(reqDig) &&
			hasAuthDig && sha256DigestRe.MatchString(authDig) &&
			hasAmt && posIntStrRe.MatchString(strings.TrimSpace(amtStr)) &&
			hasResEp && trustedResolverRe.MatchString(strings.TrimSpace(resEp))

		txPermitted := true
		receiptFirst := false
		downgradePrev := false
		opaque404 := false
		verdict := "could_not_check"
		delivState := "unknown"
		budgetAction := "keep_locked"
		budgetReleased := false
		spendCount := int64(0)
		authSource := "none"

		if !preComplete {
			txPermitted = false
			delivState = "none"
			budgetAction = "reject_unpersisted"
		} else if hasCallerEnt && !callerEnt {
			if resResp != nil {
				st, hasSt := asInt64MapGo(resResp, "httpStatus")
				cd, hasCd := asStrMapGo(resResp, "code")
				opaque404 = hasSt && st == 404 && (!hasCd || cd == "" || cd == "recovery_not_found")
			}
			delivState = "none"
			budgetAction = "keep_locked"
		} else if priorState == "proven_not_settled" {
			receiptFirst = true
			rawFxTerm, hasFxTerm := g["eip3009Fixture"]
			downgradePrev = resResp != nil || (hasFxTerm && rawFxTerm != nil)
			verdict = "proven_not_settled"
			delivState = "none"
			budgetAction = "keep_released_once"
			budgetReleased = false
			spendCount = 0
			authSource = "persisted_non_settlement_proof"
		} else if priorState == "settled" || confRec {
			receiptFirst = true
			laterUncertain := false
			verifiedDeliv200 := false
			if resResp != nil {
				te, hasTe := asStrMapGo(resResp, "transportError")
				st, hasSt := asInt64MapGo(resResp, "httpStatus")
				cd, _ := asStrMapGo(resResp, "code")
				rsn, _ := asStrMapGo(resResp, "reason")
				if (hasTe && te != "") ||
					(hasSt && (st == 404 || st == 410 || st == 503 || st == 502 || st == 500)) ||
					cd == "payment_unknown" || rsn == "retention_expired" {
					laterUncertain = true
				}
				qEp, hasQEp := asStrMapGo(resResp, "queriedEndpoint")
				authed, _ := asBoolMapGo(resResp, "authenticatedForCaller")
				codeOk := cd == "" || cd == "stored_answer"
				rsnOk := rsn == "" || rsn == "stored_answer" || rsn == "replayed_stored_artifact"
				if (!hasTe || te == "") && hasQEp && strings.TrimSpace(qEp) == strings.TrimSpace(resEp) &&
					authed && hasAuthPaymentAssocGo(resResp, payID, reqDig, authDig) &&
					hasSt && st == 200 && codeOk && rsnOk {
					verifiedDeliv200 = true
				}
			}
			downgradePrev = laterUncertain
			verdict = "settled"
			if priorDelivState == "delivered" || verifiedDeliv200 {
				delivState = "delivered"
			} else {
				delivState = "delivery_unavailable"
			}
			budgetAction = "keep_accounted_spend_once"
			spendCount = 1
			authSource = "persisted_receipt"
		} else {
			resVerdict := ""
			resDeliv := "unknown"
			if resResp != nil {
				qEp, hasQEp := asStrMapGo(resResp, "queriedEndpoint")
				te, hasTe := asStrMapGo(resResp, "transportError")
				authed, _ := asBoolMapGo(resResp, "authenticatedForCaller")
				st, hasSt := asInt64MapGo(resResp, "httpStatus")
				cd, _ := asStrMapGo(resResp, "code")
				rsn, _ := asStrMapGo(resResp, "reason")
				epMatch := hasQEp && strings.TrimSpace(qEp) == strings.TrimSpace(resEp)
				bindMatch := hasAuthPaymentAssocGo(resResp, payID, reqDig, authDig)

				if !epMatch || (hasTe && te != "") || !authed {
					resVerdict = "could_not_check"
				} else if hasSt && (st == 404 || st == 410 || st == 402 || st == 500 || st == 502 || st == 503) {
					resVerdict = "could_not_check"
				} else if hasSt && st == 409 && (cd == "payment_unknown" || cd == "payment_in_use" || cd == "operation_in_flight" ||
					rsn == "retention_expired" || rsn == "settlement_unclear" || rsn == "used_on_chain") {
					resVerdict = "could_not_check"
				} else if !bindMatch {
					resVerdict = "could_not_check"
				} else if hasSt && st == 200 && (cd == "" || cd == "stored_answer") &&
					(rsn == "" || rsn == "stored_answer" || rsn == "replayed_stored_artifact") {
					resVerdict = "settled"
					resDeliv = "delivered"
				} else if hasSt && st == 409 && (cd == "already_paid" || cd == "payment_already_used") {
					resVerdict = "settled"
					resDeliv = "delivery_unavailable"
				} else if hasSt && st == 202 && cd == "reconciliationRequired" {
					resVerdict = "settled"
					resDeliv = "reconciliation_required"
				} else {
					resVerdict = "could_not_check"
				}
			}

			chainVerdict := ""
			if rawFx, exists := g["eip3009Fixture"]; exists && rawFx != nil {
				rawBound, hasBound := g["boundAuthorization"]
				if !hasBound || rawBound == nil {
					chainVerdict = "could_not_check"
				} else {
					bBytes, err1 := json.Marshal(rawBound)
					fBytes, err2 := json.Marshal(rawFx)
					var boundAuth v6Eip3009Authorization
					var fx v6Eip3009Fixture
					if err1 != nil || err2 != nil || json.Unmarshal(bBytes, &boundAuth) != nil || json.Unmarshal(fBytes, &fx) != nil {
						t.Fatalf("clientLedger %s failed to decode boundAuthorization/eip3009Fixture", sc.ID)
					}
					sameFinalizedBlockBound := fx.ChainClock.BlockTag != nil && *fx.ChainClock.BlockTag == "finalized" &&
						fx.ChainRead.BlockTag != nil && *fx.ChainRead.BlockTag == "finalized" &&
						fx.ChainClock.ObservedBlockHeight != nil && *fx.ChainClock.ObservedBlockHeight > 0 &&
						fx.ChainRead.ObservedBlockHeight != nil && *fx.ChainRead.ObservedBlockHeight == *fx.ChainClock.ObservedBlockHeight &&
						fx.ChainClock.BlockHash != nil && fx.ChainRead.BlockHash != nil &&
						v6HexHash64Re.MatchString(*fx.ChainClock.BlockHash) &&
						v6HexHash64Re.MatchString(*fx.ChainRead.BlockHash) &&
						strings.EqualFold(*fx.ChainClock.BlockHash, *fx.ChainRead.BlockHash)
					if !verifyReservationAuthorizationAssociationV6Go(boundAuth, fx.Authorization) || !sameFinalizedBlockBound {
						chainVerdict = "could_not_check"
					} else {
						dec := evaluateEip3009V6Go(fx)
						if dec.SettlementState == "confirmed_settled" {
							chainVerdict = "settled"
						} else if dec.EligibleForRelease && (dec.SettlementState == "confirmed_unused_expired" || dec.SettlementState == "confirmed_canceled") {
							chainVerdict = "proven_not_settled"
						} else {
							chainVerdict = "could_not_check"
						}
					}
				}
			}

			if resVerdict == "settled" && chainVerdict == "proven_not_settled" {
				verdict, delivState, budgetAction, budgetReleased, spendCount, authSource = "could_not_check", "unknown", "keep_locked", false, 0, "none"
			} else if chainVerdict == "proven_not_settled" {
				verdict, delivState, budgetAction, budgetReleased, spendCount, authSource = "proven_not_settled", "none", "release_reservation", true, 0, "eip3009_chain"
			} else if chainVerdict == "settled" || resVerdict == "settled" {
				verdict, budgetAction, budgetReleased, spendCount = "settled", "convert_to_spend_once", false, 1
				if chainVerdict == "settled" && resVerdict == "settled" {
					authSource = "resolver_and_eip3009_chain"
				} else if chainVerdict == "settled" {
					authSource = "eip3009_chain"
				} else {
					authSource = "authenticated_resolver"
				}
				if resVerdict == "settled" {
					delivState = resDeliv
				} else {
					delivState = "delivery_unavailable"
				}
			}
		}

		if w, ok := asBoolMapGo(e, "transmissionPermitted"); ok && txPermitted != w {
			t.Fatalf("clientLedger %s transmissionPermitted: got %v want %v", sc.ID, txPermitted, w)
		}
		if w, ok := asBoolMapGo(e, "receiptFirstApplied"); ok && receiptFirst != w {
			t.Fatalf("clientLedger %s receiptFirstApplied: got %v want %v", sc.ID, receiptFirst, w)
		}
		if w, ok := asBoolMapGo(e, "downgradePrevented"); ok && downgradePrev != w {
			t.Fatalf("clientLedger %s downgradePrevented: got %v want %v", sc.ID, downgradePrev, w)
		}
		if w, ok := asBoolMapGo(e, "opaque404Preserved"); ok && opaque404 != w {
			t.Fatalf("clientLedger %s opaque404Preserved: got %v want %v", sc.ID, opaque404, w)
		}
		if w, ok := asStrMapGo(e, "settlementVerdict"); ok && verdict != w {
			t.Fatalf("clientLedger %s settlementVerdict: got %q want %q", sc.ID, verdict, w)
		}
		if w, ok := asStrMapGo(e, "deliveryState"); ok && delivState != w {
			t.Fatalf("clientLedger %s deliveryState: got %q want %q", sc.ID, delivState, w)
		}
		if w, ok := asStrMapGo(e, "budgetAction"); ok && budgetAction != w {
			t.Fatalf("clientLedger %s budgetAction: got %q want %q", sc.ID, budgetAction, w)
		}
		if w, ok := asBoolMapGo(e, "budgetHeadroomReleased"); ok && budgetReleased != w {
			t.Fatalf("clientLedger %s budgetHeadroomReleased: got %v want %v", sc.ID, budgetReleased, w)
		}
		if w, ok := asInt64MapGo(e, "accountedSpendCount"); ok && spendCount != w {
			t.Fatalf("clientLedger %s accountedSpendCount: got %d want %d", sc.ID, spendCount, w)
		}
		if w, ok := asStrMapGo(e, "authoritativeSource"); ok && authSource != w {
			t.Fatalf("clientLedger %s authoritativeSource: got %q want %q", sc.ID, authSource, w)
		}
		if w, ok := asBoolMapGo(e, "autoRepayAllowed"); ok && w {
			t.Fatalf("clientLedger %s autoRepayAllowed must always be false", sc.ID)
		}
		if w, ok := asBoolMapGo(e, "freshAuthorizationAllowed"); ok && w {
			t.Fatalf("clientLedger %s freshAuthorizationAllowed must always be false", sc.ID)
		}
		if w, ok := asBoolMapGo(e, "duplicateExecutionAllowed"); ok && w {
			t.Fatalf("clientLedger %s duplicateExecutionAllowed must always be false", sc.ID)
		}
	}

	// 6n. Proposed EIP-3009 chain-query identity binding & attribution profile (#8062518297, 13 additive portable cases + 4 redacted Base pairs) in Go
	var cqbPack struct {
		Schema                              string `json:"schema"`
		ExecutionMode                       string `json:"executionMode"`
		CountsTowardIndependentRecoveryRuns bool   `json:"countsTowardIndependentRecoveryRuns"`
		RequiresExplicitChainQueryIdentity  bool   `json:"requiresExplicitChainQueryIdentity"`
		NoNewLiveTransactions               bool   `json:"noNewLiveTransactions"`
		RawNonceRedactionPreserved          bool   `json:"rawNonceRedactionPreserved"`
		ReferencedBasePairs                 struct {
			EvidenceSha256                  string `json:"evidenceSha256"`
			Network                         string `json:"network"`
			Contract                        string `json:"contract"`
			EndBlockHeight                  int64  `json:"endBlockHeight"`
			EndBlockHash                    string `json:"endBlockHash"`
			EndBlockTimestamp               int64  `json:"endBlockTimestamp"`
			RawPayerAddressPublished        bool   `json:"rawPayerAddressPublished"`
			RawPayeeAddressesPublished      bool   `json:"rawPayeeAddressesPublished"`
			RawAuthorizationNoncesPublished bool   `json:"rawAuthorizationNoncesPublished"`
			PayerAddressSha256              string `json:"payerAddressSha256"`
			AdditionalLiveRecoveryCases     int    `json:"additionalLiveRecoveryCases"`
			Pairs                           []struct {
				PurchaseID                              string `json:"purchaseId"`
				TransactionHash                         string `json:"transactionHash"`
				ReceiptBlockNumber                      int64  `json:"receiptBlockNumber"`
				ReceiptBlockHash                        string `json:"receiptBlockHash"`
				ReceiptBlockTimestamp                   int64  `json:"receiptBlockTimestamp"`
				OriginalNonceSha256                     string `json:"originalNonceSha256"`
				OriginalAuthorizationStateAtEndBlock    bool   `json:"originalAuthorizationStateAtEndBlock"`
				ReplacementNonceSha256                  string `json:"replacementNonceSha256"`
				ReplacementValidBeforeSec               int64  `json:"replacementValidBeforeSec"`
				ReplacementAuthorizationStateAtEndBlock bool   `json:"replacementAuthorizationStateAtEndBlock"`
				ReplacementEndBlockMinusValidBeforeSec  int64  `json:"replacementEndBlockMinusValidBeforeSec"`
			} `json:"pairs"`
		} `json:"referencedBaseOriginalReplacementPairs"`
		Cases []struct {
			ID     string         `json:"id"`
			Given  map[string]any `json:"given"`
			Expect map[string]any `json:"expect"`
		} `json:"cases"`
	}
	if err := json.Unmarshal([]byte(readUtf8LfGo(t, specDir, "x402-delivery-recovery-4774-v6-chain-query-binding.json")), &cqbPack); err != nil {
		t.Fatalf("parse chain-query-binding pack: %v", err)
	}
	if cqbPack.Schema != "agent-os.x402.delivery-recovery.chain-query-binding.v6" ||
		cqbPack.ExecutionMode != "synthetic-model" ||
		cqbPack.CountsTowardIndependentRecoveryRuns ||
		!cqbPack.RequiresExplicitChainQueryIdentity ||
		!cqbPack.NoNewLiveTransactions ||
		!cqbPack.RawNonceRedactionPreserved ||
		len(cqbPack.Cases) != 13 {
		t.Fatalf("chain-query-binding metadata mismatch: cases=%d", len(cqbPack.Cases))
	}
	rb := cqbPack.ReferencedBasePairs
	if sha256HexBytesGo([]byte(liveObsRaw)) != rb.EvidenceSha256 ||
		rb.Network != liveObs.Network ||
		rb.Contract != liveObs.Contract ||
		rb.EndBlockHeight != liveObs.WindowVerification.ScanToBlock.Height ||
		rb.EndBlockTimestamp != liveObs.WindowVerification.ScanToBlock.Timestamp ||
		rb.RawPayerAddressPublished || rb.RawPayeeAddressesPublished || rb.RawAuthorizationNoncesPublished ||
		rb.PayerAddressSha256 != liveObs.RedactionPolicy.PayerAddressSha256 ||
		rb.AdditionalLiveRecoveryCases != 0 ||
		len(rb.Pairs) != 4 {
		t.Fatalf("chain-query-binding referenced Base pairs metadata mismatch")
	}
	obsMap := map[string]int{}
	for idx, p := range liveObs.VerifiedPurchases {
		obsMap[p.ID] = idx
	}
	seenCqbDigests := map[string]bool{}
	for _, pair := range rb.Pairs {
		idx, ok := obsMap[pair.PurchaseID]
		if !ok || liveObs.VerifiedPurchases[idx].ReplacementAuthorization == nil {
			t.Fatalf("chain-query-binding pair %s missing from Base live replay observations", pair.PurchaseID)
		}
		p := liveObs.VerifiedPurchases[idx]
		rep := p.ReplacementAuthorization
		if pair.TransactionHash != p.TransactionHash ||
			pair.ReceiptBlockNumber != p.BlockNumber ||
			pair.ReceiptBlockHash != p.BlockHash ||
			!shaDigestRe.MatchString(pair.OriginalNonceSha256) ||
			!shaDigestRe.MatchString(pair.ReplacementNonceSha256) ||
			pair.OriginalNonceSha256 == pair.ReplacementNonceSha256 ||
			pair.OriginalNonceSha256 != p.OriginalNonceSha256 ||
			!pair.OriginalAuthorizationStateAtEndBlock ||
			pair.ReplacementNonceSha256 != rep.ReplacementNonceSha256 ||
			pair.ReplacementValidBeforeSec != rep.ValidBeforeSec ||
			pair.ReplacementAuthorizationStateAtEndBlock ||
			pair.ReplacementEndBlockMinusValidBeforeSec != rep.EndBlockTimestampMinusValidBeforeSec ||
			rb.EndBlockTimestamp-pair.ReplacementValidBeforeSec != pair.ReplacementEndBlockMinusValidBeforeSec ||
			pair.ReplacementEndBlockMinusValidBeforeSec <= 60 ||
			seenCqbDigests[pair.OriginalNonceSha256] ||
			seenCqbDigests[pair.ReplacementNonceSha256] {
			t.Fatalf("chain-query-binding Base pair %s cross-check failed", pair.PurchaseID)
		}
		seenCqbDigests[pair.OriginalNonceSha256] = true
		seenCqbDigests[pair.ReplacementNonceSha256] = true
	}

	evmAddrReGo := regexp.MustCompile(`^0x[0-9a-fA-F]{40}$`)
	type chainAttrGo struct {
		QueriedNetwork      string `json:"queriedNetwork"`
		QueriedToken        string `json:"queriedToken"`
		QueriedAuthorizer   string `json:"queriedAuthorizer"`
		QueriedNonce        string `json:"queriedNonce"`
		BlockTag            string `json:"blockTag"`
		ObservedBlockHeight int64  `json:"observedBlockHeight"`
		BlockHash           string `json:"blockHash"`
		BlockTimeSec        int64  `json:"blockTimeSec"`
	}
	for _, sc := range cqbPack.Cases {
		g := sc.Given
		e := sc.Expect
		priorState, _ := asStrMapGo(g, "priorLedgerState")
		priorDelivState, _ := asStrMapGo(g, "priorDeliveryState")
		confRec, _ := asBoolMapGo(g, "confirmedReceiptPresent")
		resEp, _ := asStrMapGo(g, "resolverEndpoint")
		payID, _ := asStrMapGo(g, "paymentIdentifier")
		reqDig, _ := asStrMapGo(g, "requestDigest")
		authDig, _ := asStrMapGo(g, "authorizationDigest")
		var resResp map[string]any
		if rawRR, ok := g["resolverResponse"].(map[string]any); ok {
			resResp = rawRR
		}
		var priorAttr *chainAttrGo
		if rawPA, ok := g["priorChainEvidenceAttribution"]; ok && rawPA != nil {
			paBytes, _ := json.Marshal(rawPA)
			var parsed chainAttrGo
			if json.Unmarshal(paBytes, &parsed) == nil {
				priorAttr = &parsed
			}
		}

		receiptFirst := false
		downgradePrev := false
		verdict := "could_not_check"
		delivState := "unknown"
		budgetAction := "keep_locked"
		budgetReleased := false
		spendCount := int64(0)
		authSource := "none"
		var attr *chainAttrGo

		if priorState == "proven_not_settled" {
			receiptFirst = true
			downgradePrev = resResp != nil
			verdict, delivState, budgetAction, budgetReleased, spendCount, authSource = "proven_not_settled", "none", "keep_released_once", false, 0, "persisted_non_settlement_proof"
			attr = priorAttr
		} else if priorState == "settled" || confRec {
			receiptFirst = true
			downgradePrev = resResp != nil
			verdict, delivState, budgetAction, budgetReleased, spendCount, authSource = "settled", priorDelivState, "keep_accounted_spend_once", false, 1, "persisted_receipt"
			if delivState == "" {
				delivState = "delivery_unavailable"
			}
			attr = priorAttr
		} else {
			resVerdict := ""
			resDeliv := "unknown"
			if resResp != nil {
				qEp, hasQEp := asStrMapGo(resResp, "queriedEndpoint")
				te, hasTe := asStrMapGo(resResp, "transportError")
				authed, _ := asBoolMapGo(resResp, "authenticatedForCaller")
				st, hasSt := asInt64MapGo(resResp, "httpStatus")
				cd, _ := asStrMapGo(resResp, "code")
				rsn, _ := asStrMapGo(resResp, "reason")
				if !hasQEp || strings.TrimSpace(qEp) != strings.TrimSpace(resEp) || (hasTe && te != "") || !authed ||
					(hasSt && (st == 404 || st == 410 || st == 402 || st == 500 || st == 502 || st == 503)) ||
					(hasSt && st == 409 && (cd == "payment_unknown" || rsn == "retention_expired")) ||
					!hasAuthPaymentAssocGo(resResp, payID, reqDig, authDig) {
					resVerdict = "could_not_check"
				} else if hasSt && st == 200 {
					resVerdict, resDeliv = "settled", "delivered"
				} else {
					resVerdict = "could_not_check"
				}
			}

			chainVerdict := ""
			var verifiedAttr *chainAttrGo
			if rawFx, exists := g["eip3009Fixture"]; exists && rawFx != nil {
				rawBound, hasBound := g["boundAuthorization"]
				if !hasBound || rawBound == nil {
					chainVerdict = "could_not_check"
				} else {
					bBytes, err1 := json.Marshal(rawBound)
					fBytes, err2 := json.Marshal(rawFx)
					var boundAuth v6Eip3009Authorization
					var fx v6Eip3009Fixture
					if err1 != nil || err2 != nil || json.Unmarshal(bBytes, &boundAuth) != nil || json.Unmarshal(fBytes, &fx) != nil {
						t.Fatalf("cqb %s decode error", sc.ID)
					}
					decDirect := evaluateEip3009V6Go(fx)
					if decDirect.ReservationAction != fx.ExpectedDecision.ReservationAction ||
						decDirect.EligibleForRelease != fx.ExpectedDecision.EligibleForRelease ||
						decDirect.SettlementState != fx.ExpectedDecision.SettlementState {
						t.Fatalf("cqb %s evaluateEip3009V6Go mismatch: got %+v want %+v", sc.ID, decDirect, fx.ExpectedDecision)
					}
					explicitQueryMatch := (fx.ChainRead.AmbiguousQueryIdentity == nil || !*fx.ChainRead.AmbiguousQueryIdentity) &&
						fx.ChainRead.QueriedNetwork != nil && strings.TrimSpace(*fx.ChainRead.QueriedNetwork) != "" &&
						fx.ChainRead.QueriedToken != nil && evmAddrReGo.MatchString(strings.TrimSpace(*fx.ChainRead.QueriedToken)) &&
						fx.ChainRead.QueriedAuthorizer != nil && evmAddrReGo.MatchString(strings.TrimSpace(*fx.ChainRead.QueriedAuthorizer)) &&
						fx.ChainRead.QueriedNonce != nil && v6HexHash64Re.MatchString(strings.TrimSpace(*fx.ChainRead.QueriedNonce)) &&
						strings.EqualFold(strings.TrimSpace(*fx.ChainRead.QueriedNetwork), strings.TrimSpace(boundAuth.Network)) &&
						strings.EqualFold(strings.TrimSpace(*fx.ChainRead.QueriedToken), strings.TrimSpace(boundAuth.Token)) &&
						strings.EqualFold(strings.TrimSpace(*fx.ChainRead.QueriedAuthorizer), strings.TrimSpace(boundAuth.From)) &&
						strings.EqualFold(strings.TrimSpace(*fx.ChainRead.QueriedNonce), strings.TrimSpace(boundAuth.Nonce))
					sameFinBlock := fx.ChainClock.BlockTag != nil && *fx.ChainClock.BlockTag == "finalized" &&
						fx.ChainRead.BlockTag != nil && *fx.ChainRead.BlockTag == "finalized" &&
						fx.ChainClock.ObservedBlockHeight != nil && *fx.ChainClock.ObservedBlockHeight > 0 &&
						fx.ChainRead.ObservedBlockHeight != nil && *fx.ChainRead.ObservedBlockHeight == *fx.ChainClock.ObservedBlockHeight &&
						fx.ChainClock.BlockTimeSec != nil && *fx.ChainClock.BlockTimeSec > 0 &&
						fx.ChainClock.BlockHash != nil && fx.ChainRead.BlockHash != nil &&
						v6HexHash64Re.MatchString(*fx.ChainClock.BlockHash) &&
						v6HexHash64Re.MatchString(*fx.ChainRead.BlockHash) &&
						strings.EqualFold(*fx.ChainClock.BlockHash, *fx.ChainRead.BlockHash)

					if !verifyReservationAuthorizationAssociationV6Go(boundAuth, fx.Authorization) || !explicitQueryMatch || !sameFinBlock {
						chainVerdict = "could_not_check"
					} else if decDirect.SettlementState == "confirmed_settled" {
						chainVerdict = "settled"
						verifiedAttr = &chainAttrGo{
							QueriedNetwork:      strings.TrimSpace(*fx.ChainRead.QueriedNetwork),
							QueriedToken:        strings.TrimSpace(*fx.ChainRead.QueriedToken),
							QueriedAuthorizer:   strings.TrimSpace(*fx.ChainRead.QueriedAuthorizer),
							QueriedNonce:        strings.TrimSpace(*fx.ChainRead.QueriedNonce),
							BlockTag:            "finalized",
							ObservedBlockHeight: *fx.ChainClock.ObservedBlockHeight,
							BlockHash:           *fx.ChainClock.BlockHash,
							BlockTimeSec:        *fx.ChainClock.BlockTimeSec,
						}
					} else if decDirect.EligibleForRelease && (decDirect.SettlementState == "confirmed_unused_expired" || decDirect.SettlementState == "confirmed_canceled") {
						chainVerdict = "proven_not_settled"
						verifiedAttr = &chainAttrGo{
							QueriedNetwork:      strings.TrimSpace(*fx.ChainRead.QueriedNetwork),
							QueriedToken:        strings.TrimSpace(*fx.ChainRead.QueriedToken),
							QueriedAuthorizer:   strings.TrimSpace(*fx.ChainRead.QueriedAuthorizer),
							QueriedNonce:        strings.TrimSpace(*fx.ChainRead.QueriedNonce),
							BlockTag:            "finalized",
							ObservedBlockHeight: *fx.ChainClock.ObservedBlockHeight,
							BlockHash:           *fx.ChainClock.BlockHash,
							BlockTimeSec:        *fx.ChainClock.BlockTimeSec,
						}
					} else {
						chainVerdict = "could_not_check"
					}
				}
			}

			if resVerdict == "settled" && chainVerdict == "proven_not_settled" {
				verdict, delivState, budgetAction, budgetReleased, spendCount, authSource, attr = "could_not_check", "unknown", "keep_locked", false, 0, "none", nil
			} else if chainVerdict == "proven_not_settled" {
				verdict, delivState, budgetAction, budgetReleased, spendCount, authSource, attr = "proven_not_settled", "none", "release_reservation", true, 0, "eip3009_chain", verifiedAttr
			} else if chainVerdict == "settled" || resVerdict == "settled" {
				verdict, budgetAction, budgetReleased, spendCount = "settled", "convert_to_spend_once", false, 1
				if chainVerdict == "settled" {
					authSource, attr = "eip3009_chain", verifiedAttr
				} else {
					authSource = "authenticated_resolver"
				}
				if resVerdict == "settled" {
					delivState = resDeliv
				} else {
					delivState = "delivery_unavailable"
				}
			}
		}

		if w, ok := asBoolMapGo(e, "receiptFirstApplied"); ok && receiptFirst != w {
			t.Fatalf("cqb %s receiptFirstApplied: got %v want %v", sc.ID, receiptFirst, w)
		}
		if w, ok := asBoolMapGo(e, "downgradePrevented"); ok && downgradePrev != w {
			t.Fatalf("cqb %s downgradePrevented: got %v want %v", sc.ID, downgradePrev, w)
		}
		if w, ok := asStrMapGo(e, "settlementVerdict"); ok && verdict != w {
			t.Fatalf("cqb %s settlementVerdict: got %q want %q", sc.ID, verdict, w)
		}
		if w, ok := asStrMapGo(e, "deliveryState"); ok && delivState != w {
			t.Fatalf("cqb %s deliveryState: got %q want %q", sc.ID, delivState, w)
		}
		if w, ok := asStrMapGo(e, "budgetAction"); ok && budgetAction != w {
			t.Fatalf("cqb %s budgetAction: got %q want %q", sc.ID, budgetAction, w)
		}
		if w, ok := asBoolMapGo(e, "budgetHeadroomReleased"); ok && budgetReleased != w {
			t.Fatalf("cqb %s budgetHeadroomReleased: got %v want %v", sc.ID, budgetReleased, w)
		}
		if w, ok := asInt64MapGo(e, "accountedSpendCount"); ok && spendCount != w {
			t.Fatalf("cqb %s accountedSpendCount: got %d want %d", sc.ID, spendCount, w)
		}
		if w, ok := asStrMapGo(e, "authoritativeSource"); ok && authSource != w {
			t.Fatalf("cqb %s authoritativeSource: got %q want %q", sc.ID, authSource, w)
		}
		rawWantAttr, hasWantAttr := e["chainEvidenceAttribution"]
		if hasWantAttr {
			if rawWantAttr == nil {
				if attr != nil {
					t.Fatalf("cqb %s expected nil chainEvidenceAttribution, got %+v", sc.ID, *attr)
				}
			} else {
				if attr == nil {
					t.Fatalf("cqb %s expected non-nil chainEvidenceAttribution, got nil", sc.ID)
				}
				wantBytes, _ := json.Marshal(rawWantAttr)
				var wantAttr chainAttrGo
				if err := json.Unmarshal(wantBytes, &wantAttr); err != nil || *attr != wantAttr {
					t.Fatalf("cqb %s chainEvidenceAttribution mismatch: got %+v want %+v", sc.ID, *attr, wantAttr)
				}
			}
		}
	}

	// 6o. Proposed duplicate_settlement / already_executed & pre-payment 413 body-limit controls + third-party reported Sui mapping (#8063467509) in Go
	var suiCtrlPack struct {
		Schema                 string `json:"schema"`
		EvidenceClassification struct {
			ExecutionMode                       string `json:"executionMode"`
			ThirdPartyReportedEvidence          bool   `json:"thirdPartyReportedEvidence"`
			IndependentlyVerifiedOnSuiByAgentOs bool   `json:"independentlyVerifiedOnSuiByAgentOs"`
			CountsTowardIndependentRecoveryRuns bool   `json:"countsTowardIndependentRecoveryRuns"`
			AdditionalLiveRecoveryCases         int    `json:"additionalLiveRecoveryCases"`
			NoNewBlockchainIntegration          bool   `json:"noNewBlockchainIntegration"`
			NoNewLivePayments                   bool   `json:"noNewLivePayments"`
		} `json:"evidenceClassification"`
		OutOfScopeDeclarations struct {
			StreamedResponseRecovery string `json:"streamedResponseRecovery"`
		} `json:"outOfScopeDeclarations"`
		ThirdPartyReportedSuiTestnetMapping struct {
			IndependentlyVerifiedOnSuiByAgentOs bool `json:"independentlyVerifiedOnSuiByAgentOs"`
			Mappings                            []struct {
				ReportedCase  string   `json:"reportedCase"`
				MappedV6Cases []string `json:"mappedV6Cases"`
			} `json:"mappings"`
		} `json:"thirdPartyReportedSuiTestnetMapping"`
		DuplicateControls []struct {
			ID     string         `json:"id"`
			Given  map[string]any `json:"given"`
			Expect map[string]any `json:"expect"`
		} `json:"duplicateSettlementAndBodyLimitControls"`
		ClientLedgerDupControls []struct {
			ID     string         `json:"id"`
			Given  map[string]any `json:"given"`
			Expect map[string]any `json:"expect"`
		} `json:"clientLedgerDuplicateSettlementControls"`
	}
	if err := json.Unmarshal([]byte(readUtf8LfGo(t, specDir, "x402-delivery-recovery-4774-v6-sui-evidence-controls.json")), &suiCtrlPack); err != nil {
		t.Fatalf("parse sui-evidence-controls pack: %v", err)
	}
	if suiCtrlPack.Schema != "agent-os.x402.delivery-recovery.sui-controls.v6" ||
		suiCtrlPack.EvidenceClassification.ExecutionMode != "synthetic-model" ||
		!suiCtrlPack.EvidenceClassification.ThirdPartyReportedEvidence ||
		suiCtrlPack.EvidenceClassification.IndependentlyVerifiedOnSuiByAgentOs ||
		suiCtrlPack.EvidenceClassification.CountsTowardIndependentRecoveryRuns ||
		suiCtrlPack.EvidenceClassification.AdditionalLiveRecoveryCases != 0 ||
		!suiCtrlPack.EvidenceClassification.NoNewBlockchainIntegration ||
		!suiCtrlPack.EvidenceClassification.NoNewLivePayments ||
		suiCtrlPack.OutOfScopeDeclarations.StreamedResponseRecovery != "out_of_scope" ||
		suiCtrlPack.ThirdPartyReportedSuiTestnetMapping.IndependentlyVerifiedOnSuiByAgentOs ||
		len(suiCtrlPack.ThirdPartyReportedSuiTestnetMapping.Mappings) != 7 ||
		len(suiCtrlPack.DuplicateControls) != 8 ||
		len(suiCtrlPack.ClientLedgerDupControls) != 2 {
		t.Fatalf("sui-evidence-controls metadata mismatch")
	}
	for _, sc := range suiCtrlPack.DuplicateControls {
		g, e := sc.Given, sc.Expect
		bodyBytes, _ := asInt64MapGo(g, "requestBodyBytes")
		maxBytes, hasMax := asInt64MapGo(g, "maxRequestBodyBytes")
		if !hasMax || maxBytes <= 0 {
			maxBytes = 256 * 1024
		}
		facErr, _ := asStrMapGo(g, "facilitatorError")
		hasValidId, _ := asBoolMapGo(g, "hasValidPaymentIdentifier")
		callerEnt, _ := asBoolMapGo(g, "callerEntitled")
		sameBind, _ := asBoolMapGo(g, "sameRequestBinding")
		savedBound, _ := asBoolMapGo(g, "merchantSavedAnswerBound")

		var gotStatus int64
		var gotCode string
		gotEnt, gotAuth, gotOpaque := false, false, false
		gotVerdict := "could_not_check"
		if bodyBytes > maxBytes {
			gotStatus, gotCode = 413, "request_body_too_large"
		} else if !hasValidId || !callerEnt {
			gotStatus, gotCode, gotOpaque = 404, "recovery_not_found", true
		} else if !sameBind {
			gotStatus, gotCode = 409, "request_mismatch"
		} else if !savedBound {
			if facErr == "already_executed" {
				gotStatus, gotCode = 402, "already_executed"
			} else if facErr != "" && facErr != "none" {
				gotStatus, gotCode = 409, facErr
			} else {
				gotStatus, gotCode = 409, "payment_unknown"
			}
		} else {
			gotStatus, gotCode, gotEnt, gotAuth, gotVerdict = 200, "stored_answer", true, true, "settled"
		}
		if w, ok := asInt64MapGo(e, "httpStatus"); ok && gotStatus != w {
			t.Fatalf("suiCtrl %s httpStatus: got %d want %d", sc.ID, gotStatus, w)
		}
		if w, ok := asStrMapGo(e, "code"); ok && gotCode != w {
			t.Fatalf("suiCtrl %s code: got %q want %q", sc.ID, gotCode, w)
		}
		if w, ok := asBoolMapGo(e, "entitlementEstablished"); ok && gotEnt != w {
			t.Fatalf("suiCtrl %s entitlementEstablished: got %v want %v", sc.ID, gotEnt, w)
		}
		if w, ok := asBoolMapGo(e, "savedAnswerAuthorized"); ok && gotAuth != w {
			t.Fatalf("suiCtrl %s savedAnswerAuthorized: got %v want %v", sc.ID, gotAuth, w)
		}
		if w, ok := asBoolMapGo(e, "opaque404Preserved"); ok && gotOpaque != w {
			t.Fatalf("suiCtrl %s opaque404Preserved: got %v want %v", sc.ID, gotOpaque, w)
		}
		if w, ok := asStrMapGo(e, "settlementVerdict"); ok && gotVerdict != w {
			t.Fatalf("suiCtrl %s settlementVerdict: got %q want %q", sc.ID, gotVerdict, w)
		}
	}
	for _, sc := range suiCtrlPack.ClientLedgerDupControls {
		rr, ok := sc.Given["resolverResponse"].(map[string]any)
		if !ok {
			t.Fatalf("suiClientCtrl %s missing resolverResponse", sc.ID)
		}
		st, _ := asInt64MapGo(rr, "httpStatus")
		cd, _ := asStrMapGo(rr, "code")
		rsn, _ := asStrMapGo(rr, "reason")
		retainsUnc := st == 402 || (st == 409 && (cd == "duplicate_settlement" || cd == "already_executed" || rsn == "duplicate_settlement" || rsn == "already_executed"))
		if !retainsUnc {
			t.Fatalf("suiClientCtrl %s expected uncertainty retention for status=%d code=%q", sc.ID, st, cd)
		}
		if w, ok := asStrMapGo(sc.Expect, "settlementVerdict"); ok && w != "could_not_check" {
			t.Fatalf("suiClientCtrl %s must expect could_not_check", sc.ID)
		}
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

	// 8. Additive §1.3 A–D optional follow-up comparison profiles (67 cases + 6 negative controls) & Base Dec 25 round offline evidence (9 blocks, 5 receipts, 0.034 USDC, 2s->67s)
	verifyFollowupProfilesGo(t, specDir)
	verifyBaseDec25EvidenceGo(t, specDir)

	t.Logf("PASS Go v6 conformance: 20/20 case declarations, 5 sealed profiles, 11 binding mutations, 10 EIP-3009 fixtures, 3 rail policies, 28+10 policy scenarios/controls, 10+8 this_payment comparisons/controls, 16 V6-05 reuse cases, 55 durable recheck/tombstone/retention/3-stage cases, 39 per-verdict evidence grading/reset cases, 31 HTTP/MCP/MPP/A2A transport parity cases, 16 Concordium pre-finality 402 cases, 42 client recovery ledger cases + 13 strict chain-query-binding cases (4 redacted Base orig/repl pairs referenced) + 10 duplicate_settlement/already_executed/413 controls + 67 follow-up optional comparison profile cases (6 targeted negative controls), upstream V6-01..V6-06 draft pack, and separate Base margin (8 blocks), Base recheck (3 blocks, 2 RPC nodes), Base live replay (5 receipts, 0.034 USDC, 0 extra transfers + corrections.json), Base Dec 25 round (9 blocks, 5 receipts, 0.034 USDC, 2s->67s), and FZDL v2 offline evidence checks.")
}

var (
	v6FollowupEvmAddrRe = regexp.MustCompile(`^0x[0-9a-fA-F]{40}$`)
	v6FollowupAddr20Re  = regexp.MustCompile(`0x[0-9a-fA-F]{40}`)
	v6FollowupHex64Any  = regexp.MustCompile(`0x[0-9a-fA-F]{64}`)
)

func trimNonEmptyGo(m map[string]any, key string) (string, bool) {
	if m == nil {
		return "", false
	}
	s, ok := asStrMapGo(m, key)
	if !ok {
		return "", false
	}
	trimmed := strings.TrimSpace(s)
	if trimmed == "" {
		return "", false
	}
	return trimmed, true
}

func evalDualNonceGo(g map[string]any) map[string]any {
	obs, _ := g["observedHeader"].(map[string]any)
	rawSent, hasSent := trimNonEmptyGo(obs, "observedNonceSent")
	rawRead, hasRead := trimNonEmptyGo(obs, "observedNonceRead")
	var sentVal any = nil
	if hasSent {
		sentVal = rawSent
	}
	var readVal any = nil
	if hasRead {
		readVal = rawRead
	}
	failInconclusive := func(reason string, qValid bool, nonceDiff bool) map[string]any {
		return map[string]any{
			"queryIdentityValid":                         qValid,
			"observedNonceSent":                          sentVal,
			"observedNonceRead":                          readVal,
			"synthesizedFromExpected":                    false,
			"nonceDifferenceRecorded":                    nonceDiff,
			"freshSignatureAnsweredWithOriginalEvidence": false,
			"verdictAttributedTo":                        nil,
			"canProveOriginalUnused":                     false,
			"effectiveVerdict":                           "could_not_check",
			"reason":                                     reason,
			"chainEvidenceAttribution":                   nil,
		}
	}

	bound, hasBound := g["boundOriginalAuthorization"].(map[string]any)
	if !hasBound || bound == nil {
		return failInconclusive("intended_authorization_unidentifiable", false, false)
	}
	bNet, okNet := trimNonEmptyGo(bound, "network")
	bTok, okTok := trimNonEmptyGo(bound, "token")
	bAuth, okAuth := trimNonEmptyGo(bound, "authorizer")
	bNonce, okNonce := trimNonEmptyGo(bound, "nonce")
	bVB, okVB := asInt64MapGo(bound, "validBeforeSec")
	if !okNet || !okTok || !v6FollowupEvmAddrRe.MatchString(bTok) || !okAuth || !v6FollowupEvmAddrRe.MatchString(bAuth) || !okNonce || !v6HexHash64Re.MatchString(bNonce) || !okVB || bVB <= 0 {
		return failInconclusive("intended_authorization_unidentifiable", false, false)
	}

	if amb, ok := asBoolMapGo(obs, "ambiguousQueryIdentity"); ok && amb {
		return failInconclusive("ambiguous_query_identity", false, false)
	}
	if !hasRead || !v6HexHash64Re.MatchString(rawRead) {
		return failInconclusive("missing_observed_nonce_read", false, false)
	}
	if !hasSent || !v6HexHash64Re.MatchString(rawSent) {
		return failInconclusive("missing_observed_nonce_sent", false, false)
	}

	nonceDiff := !strings.EqualFold(rawSent, rawRead)
	qNet, okQNet := trimNonEmptyGo(obs, "queriedNetwork")
	qTok, okQTok := trimNonEmptyGo(obs, "queriedToken")
	qAuth, okQAuth := trimNonEmptyGo(obs, "queriedAuthorizer")
	if !okQNet || !strings.EqualFold(qNet, bNet) {
		return failInconclusive("wrong_queried_network", false, nonceDiff)
	}
	if !okQTok || !v6FollowupEvmAddrRe.MatchString(qTok) || !strings.EqualFold(qTok, bTok) {
		return failInconclusive("wrong_queried_token", false, nonceDiff)
	}
	if !okQAuth || !v6FollowupEvmAddrRe.MatchString(qAuth) || !strings.EqualFold(qAuth, bAuth) {
		return failInconclusive("wrong_queried_authorizer", false, nonceDiff)
	}
	if !strings.EqualFold(rawRead, bNonce) {
		return failInconclusive("queried_nonce_mismatch_replacement_read_cannot_prove_original_unused", false, nonceDiff)
	}
	bTag, _ := trimNonEmptyGo(obs, "blockTag")
	if bTag != "finalized" {
		return failInconclusive("non_finalized_block_tag", false, nonceDiff)
	}
	bHeight, okH := asInt64MapGo(obs, "observedBlockHeight")
	bHash, okHash := trimNonEmptyGo(obs, "blockHash")
	bTime, okTime := asInt64MapGo(obs, "blockTimeSec")
	if !okH || bHeight <= 0 || !okHash || !v6HexHash64Re.MatchString(bHash) || !okTime || bTime <= 0 {
		return failInconclusive("incomplete_finalized_block_attribution", false, nonceDiff)
	}

	attr := map[string]any{
		"queriedNetwork":      qNet,
		"queriedToken":        qTok,
		"queriedAuthorizer":   qAuth,
		"queriedNonce":        rawRead,
		"observedNonceSent":   rawSent,
		"blockTag":            "finalized",
		"observedBlockHeight": float64(bHeight),
		"blockHash":           bHash,
		"blockTimeSec":        float64(bTime),
	}
	authState, hasAuthState := asBoolMapGo(obs, "authorizationState")
	claimed, _ := asStrMapGo(g, "chainVerdictClaimed")

	if hasAuthState && !authState && bTime > bVB && claimed == "proven_not_settled" {
		reason := "original_unused_expired_finalized"
		if nonceDiff {
			reason = "fresh_signature_answered_with_original_unused_expired_evidence"
		}
		return map[string]any{
			"queryIdentityValid":                         true,
			"observedNonceSent":                          rawSent,
			"observedNonceRead":                          rawRead,
			"synthesizedFromExpected":                    false,
			"nonceDifferenceRecorded":                    nonceDiff,
			"freshSignatureAnsweredWithOriginalEvidence": nonceDiff,
			"verdictAttributedTo":                        bNonce,
			"canProveOriginalUnused":                     true,
			"effectiveVerdict":                           "proven_not_settled",
			"reason":                                     reason,
			"chainEvidenceAttribution":                   attr,
		}
	}
	if hasAuthState && authState && claimed == "settled" {
		reason := "original_settled_finalized"
		if nonceDiff {
			reason = "fresh_signature_answered_with_original_settled_evidence"
		}
		return map[string]any{
			"queryIdentityValid":                         true,
			"observedNonceSent":                          rawSent,
			"observedNonceRead":                          rawRead,
			"synthesizedFromExpected":                    false,
			"nonceDifferenceRecorded":                    nonceDiff,
			"freshSignatureAnsweredWithOriginalEvidence": nonceDiff,
			"verdictAttributedTo":                        bNonce,
			"canProveOriginalUnused":                     false,
			"effectiveVerdict":                           "settled",
			"reason":                                     reason,
			"chainEvidenceAttribution":                   attr,
		}
	}
	return failInconclusive("inconclusive_chain_state_distinguished_from_proof", true, nonceDiff)
}

func evalTransferAmountVsAuthGo(g map[string]any) map[string]any {
	exp := g["expectedPurchase"].(map[string]any)
	authRec, _ := asBoolMapGo(g, "authenticatedMerchantReceiptPresent")
	expAmtStr, _ := asStrMapGo(exp, "expectedAmountMicroUnits")
	expAmt, _ := strconv.ParseInt(expAmtStr, 10, 64)
	expNet, _ := trimNonEmptyGo(exp, "network")
	expTok, _ := trimNonEmptyGo(exp, "token")
	expPayTo, _ := trimNonEmptyGo(exp, "expectedPayTo")
	expPayer, hasPayer := trimNonEmptyGo(exp, "expectedPayer")
	expNonce, hasNonce := trimNonEmptyGo(exp, "expectedAuthorizationNonce")

	rejected := func(reason string) map[string]any {
		return map[string]any{
			"settlementMatchVerdict":                        "rejected",
			"localBindingLabel":                             "unbound",
			"localReasonLabel":                              reason,
			"labelScope":                                    "local-comparison-label-not-mandatory-wire-field",
			"chainAmountOnlyEstablishesEntitlement":         false,
			"establishesEntitlementToThisPurchase":          authRec,
			"entitlementEstablishedViaAuthenticatedReceipt": authRec,
			"matchedTxHash":                                 nil,
		}
	}

	rawTransfers, _ := g["observedTransfers"].([]any)
	var toMatched []map[string]any
	for _, item := range rawTransfers {
		tm := item.(map[string]any)
		fin, _ := asBoolMapGo(tm, "finalized")
		net, _ := trimNonEmptyGo(tm, "network")
		tok, _ := trimNonEmptyGo(tm, "token")
		to, _ := trimNonEmptyGo(tm, "to")
		if fin && strings.EqualFold(net, expNet) && strings.EqualFold(tok, expTok) && strings.EqualFold(to, expPayTo) {
			toMatched = append(toMatched, tm)
		}
	}
	if len(toMatched) == 0 {
		return rejected("no_finalized_transfer_to_recipient")
	}

	var payerMatched []map[string]any
	if hasPayer {
		for _, tm := range toMatched {
			from, _ := trimNonEmptyGo(tm, "from")
			if strings.EqualFold(from, expPayer) {
				payerMatched = append(payerMatched, tm)
			}
		}
	} else {
		payerMatched = toMatched
	}
	if len(payerMatched) == 0 {
		return rejected("wrong_payer")
	}

	var exact []map[string]any
	hasUnder, hasOver := false, false
	for _, tm := range payerMatched {
		amtStr, _ := asStrMapGo(tm, "amountMicroUnits")
		amt, _ := strconv.ParseInt(amtStr, 10, 64)
		if amt == expAmt {
			exact = append(exact, tm)
		} else if amt < expAmt {
			hasUnder = true
		} else {
			hasOver = true
		}
	}
	if len(exact) == 0 {
		if hasUnder {
			return rejected("underpayment_exact_amount_required")
		}
		if hasOver {
			return rejected("overpayment_exact_amount_required")
		}
		return rejected("amount_mismatch")
	}

	if hasNonce {
		if !v6HexHash64Re.MatchString(expNonce) {
			return rejected("invalid_expected_authorization_nonce")
		}
		var authBound []map[string]any
		for _, tm := range exact {
			txHash, _ := trimNonEmptyGo(tm, "txHash")
			from, _ := trimNonEmptyGo(tm, "from")
			rawEvs, _ := tm["authorizationUsedEvents"].([]any)
			cnt := 0
			for _, evItem := range rawEvs {
				ev := evItem.(map[string]any)
				eTx, _ := trimNonEmptyGo(ev, "txHash")
				eAuth, _ := trimNonEmptyGo(ev, "authorizer")
				eNonce, _ := trimNonEmptyGo(ev, "nonce")
				if strings.EqualFold(eTx, txHash) && strings.EqualFold(eAuth, from) && strings.EqualFold(eNonce, expNonce) {
					cnt++
				}
			}
			if cnt > 1 {
				return rejected("ambiguous_duplicate_authorization_used_event")
			}
			if cnt == 1 {
				authBound = append(authBound, tm)
			}
		}
		if len(authBound) == 0 {
			return rejected("missing_matching_authorization_used_event")
		}
		if len(authBound) > 1 {
			return rejected("ambiguous_multiple_authorization_matches")
		}
		txHash, _ := asStrMapGo(authBound[0], "txHash")
		return map[string]any{
			"settlementMatchVerdict":                        "settled",
			"localBindingLabel":                             "bound-by: authorization",
			"localReasonLabel":                              nil,
			"labelScope":                                    "local-comparison-label-not-mandatory-wire-field",
			"chainAmountOnlyEstablishesEntitlement":         false,
			"establishesEntitlementToThisPurchase":          true,
			"entitlementEstablishedViaAuthenticatedReceipt": authRec,
			"matchedTxHash":                                 txHash,
		}
	}

	if len(exact) > 1 {
		return map[string]any{
			"settlementMatchVerdict":                        "ambiguous_multiple_equal_transfers",
			"localBindingLabel":                             "bound-by: amount-only",
			"localReasonLabel":                              "authorization_unattributed",
			"labelScope":                                    "local-comparison-label-not-mandatory-wire-field",
			"chainAmountOnlyEstablishesEntitlement":         false,
			"establishesEntitlementToThisPurchase":          authRec,
			"entitlementEstablishedViaAuthenticatedReceipt": authRec,
			"matchedTxHash":                                 nil,
		}
	}
	txHash, _ := asStrMapGo(exact[0], "txHash")
	return map[string]any{
		"settlementMatchVerdict":                        "settled_amount_only_unattributed",
		"localBindingLabel":                             "bound-by: amount-only",
		"localReasonLabel":                              "authorization_unattributed",
		"labelScope":                                    "local-comparison-label-not-mandatory-wire-field",
		"chainAmountOnlyEstablishesEntitlement":         false,
		"establishesEntitlementToThisPurchase":          authRec,
		"entitlementEstablishedViaAuthenticatedReceipt": authRec,
		"matchedTxHash":                                 txHash,
	}
}

func isSanitizedProviderIdGo(id string) bool {
	t := strings.TrimSpace(id)
	if t == "" {
		return false
	}
	low := strings.ToLower(t)
	for _, bad := range []string{"://", "?", "@", "apikey", "api_key", "key=", "token="} {
		if strings.Contains(low, bad) {
			return false
		}
	}
	return true
}

func evalMultiProviderQuorumGo(g map[string]any) map[string]any {
	const redactedInvalidProviderId = "[redacted_invalid_provider_id]"
	expNet, _ := trimNonEmptyGo(g, "expectedNetwork")
	reqQuorum, _ := asInt64MapGo(g, "requiredQuorum")
	priorConf, _ := asBoolMapGo(g, "priorConfirmedReceiptPresent")
	rawObs, _ := g["observations"].([]any)

	recorded := make([]any, 0, len(rawObs))
	allSanitized := true
	for _, item := range rawObs {
		o := item.(map[string]any)
		pid, _ := asStrMapGo(o, "providerId")
		sanitizedPid := redactedInvalidProviderId
		if isSanitizedProviderIdGo(pid) {
			sanitizedPid = strings.TrimSpace(pid)
		} else {
			allSanitized = false
		}
		recorded = append(recorded, map[string]any{
			"providerId":      sanitizedPid,
			"status":          o["status"],
			"reportedNetwork": o["reportedNetwork"],
			"blockTag":        o["blockTag"],
			"blockHeight":     o["blockHeight"],
			"observedVerdict": o["observedVerdict"],
		})
	}

	buildRes := func(verdict string, agreed any, reason string, resAction string, effState string, downPrev bool, diffProg bool, sanitized bool, usableCnt int, failCnt int, wrongNetCnt int) map[string]any {
		return map[string]any{
			"verdict":                                  verdict,
			"agreedObservedVerdict":                    agreed,
			"reason":                                   reason,
			"reservationAction":                        resAction,
			"effectiveSettlementState":                 effState,
			"downgradePrevented":                       downPrev,
			"differentHeightProgressDetected":          diffProg,
			"providerIdsSanitized":                     sanitized,
			"independenceProven":                       false,
			"hostnameOnlyNotProofOfIndependentBackend": true,
			"usableCompletedCount":                     float64(usableCnt),
			"failureCount":                             float64(failCnt),
			"wrongNetworkCount":                        float64(wrongNetCnt),
			"recordedProviders":                        recorded,
		}
	}

	holdAction := "retain"
	holdState := "could_not_check"
	if priorConf {
		holdAction = "preserve_confirmed_receipt"
		holdState = "settled"
	}

	if !allSanitized {
		return buildRes("unavailable", nil, "unsanitized_provider_identifier_rejected", holdAction, holdState, priorConf, false, false, 0, len(rawObs), 0)
	}

	type usableObs struct {
		providerNorm   string
		blockTag       string
		blockHeight    int64
		blockHash      string
		verdict        string
		transferDigest string
	}
	var usable []usableObs
	failCnt, wrongNetCnt := 0, 0
	for _, item := range rawObs {
		o := item.(map[string]any)
		st, _ := asStrMapGo(o, "status")
		if st != "completed" {
			failCnt++
			continue
		}
		rNet, okNet := trimNonEmptyGo(o, "reportedNetwork")
		if !okNet || !strings.EqualFold(rNet, expNet) {
			wrongNetCnt++
			continue
		}
		pid, _ := asStrMapGo(o, "providerId")
		bTag, _ := trimNonEmptyGo(o, "blockTag")
		bH, okH := asInt64MapGo(o, "blockHeight")
		bHash, okHash := trimNonEmptyGo(o, "blockHash")
		ov, okOv := trimNonEmptyGo(o, "observedVerdict")
		td, _ := asStrMapGo(o, "transferDigest")
		if (bTag == "finalized" || bTag == "latest") && okH && bH > 0 && okHash && v6HexHash64Re.MatchString(bHash) && okOv {
			usable = append(usable, usableObs{
				providerNorm:   strings.ToLower(strings.TrimSpace(pid)),
				blockTag:       bTag,
				blockHeight:    bH,
				blockHash:      bHash,
				verdict:        ov,
				transferDigest: td,
			})
		} else {
			failCnt++
		}
	}

	distinctUsableSet := map[string]struct{}{}
	for _, u := range usable {
		distinctUsableSet[u.providerNorm] = struct{}{}
	}
	distinctUsableCount := len(distinctUsableSet)

	samePositionConflict := false
	terminalConflict := false
	diffProg := false
	for i := 0; i < len(usable); i++ {
		for j := i + 1; j < len(usable); j++ {
			a, b := usable[i], usable[j]
			if a.blockTag == b.blockTag && a.blockHeight == b.blockHeight {
				if !strings.EqualFold(a.blockHash, b.blockHash) || a.verdict != b.verdict || a.transferDigest != b.transferDigest {
					samePositionConflict = true
				}
			} else if a.blockTag == b.blockTag && a.blockHeight != b.blockHeight {
				low, high := a, b
				if b.blockHeight < a.blockHeight {
					low, high = b, a
				}
				if low.verdict == "pending" && high.verdict != "pending" {
					diffProg = true
				} else if low.verdict != high.verdict {
					terminalConflict = true
				}
			} else {
				if a.verdict != "pending" && b.verdict != "pending" && a.verdict != b.verdict {
					terminalConflict = true
				} else if a.verdict == "pending" || b.verdict == "pending" {
					diffProg = true
				}
			}
		}
	}

	if samePositionConflict || terminalConflict {
		contradictionReason := "conflicting_terminal_observations"
		if samePositionConflict {
			contradictionReason = "same_position_provider_disagreement"
		}
		return buildRes("contradictory", nil, contradictionReason, holdAction, holdState, priorConf, diffProg, true, distinctUsableCount, failCnt, wrongNetCnt)
	}
	if int64(distinctUsableCount) < reqQuorum {
		reason := "insufficient_usable_observations"
		if int64(len(usable)) >= reqQuorum {
			reason = "insufficient_distinct_providers_for_quorum"
		} else if wrongNetCnt > 0 && failCnt == 0 {
			reason = "wrong_network_insufficient_quorum"
		} else if failCnt > 0 {
			reason = "provider_timeout_or_rate_limited"
		}
		return buildRes("unavailable", nil, reason, holdAction, holdState, priorConf, diffProg, true, distinctUsableCount, failCnt, wrongNetCnt)
	}

	type quorumGroup struct {
		key               string
		sample            usableObs
		distinctProviders map[string]struct{}
	}
	groups := map[string]*quorumGroup{}
	for _, u := range usable {
		k := fmt.Sprintf("%s|%d|%s|%s|%s", u.blockTag, u.blockHeight, strings.ToLower(u.blockHash), u.verdict, u.transferDigest)
		grp, ok := groups[k]
		if !ok {
			grp = &quorumGroup{key: k, sample: u, distinctProviders: map[string]struct{}{}}
			groups[k] = grp
		}
		grp.distinctProviders[u.providerNorm] = struct{}{}
	}
	quorumGroupAuthorityRank := func(s usableObs) int {
		hasTransferDigest := strings.TrimSpace(s.transferDigest) != ""
		if s.blockTag == "finalized" && s.verdict == "settled" && hasTransferDigest {
			return 4
		}
		if s.blockTag == "finalized" && s.verdict != "pending" {
			return 3
		}
		if s.blockTag == "latest" && s.verdict != "pending" {
			return 2
		}
		if s.blockTag == "finalized" {
			return 1
		}
		return 0
	}
	isBetterQualifyingGroup := func(cand, curr *quorumGroup) bool {
		candRank := quorumGroupAuthorityRank(cand.sample)
		currRank := quorumGroupAuthorityRank(curr.sample)
		if candRank != currRank {
			return candRank > currRank
		}
		if cand.sample.blockHeight != curr.sample.blockHeight {
			return cand.sample.blockHeight > curr.sample.blockHeight
		}
		if len(cand.distinctProviders) != len(curr.distinctProviders) {
			return len(cand.distinctProviders) > len(curr.distinctProviders)
		}
		return cand.key < curr.key
	}
	var best *quorumGroup
	for _, grp := range groups {
		if int64(len(grp.distinctProviders)) < reqQuorum {
			continue
		}
		if best == nil || isBetterQualifyingGroup(grp, best) {
			best = grp
		}
	}
	if best != nil {
		agreed := best.sample.verdict
		agreedBlockTag := best.sample.blockTag
		hasTransferDigest := strings.TrimSpace(best.sample.transferDigest) != ""
		if agreed == "pending" {
			return buildRes("pending", "pending", "finality_pending_at_quorum", holdAction, holdState, priorConf, diffProg, true, distinctUsableCount, failCnt, wrongNetCnt)
		}
		canApplyFinalizedSettlement := agreedBlockTag == "finalized" && agreed == "settled" && hasTransferDigest
		effSt := "could_not_check"
		if priorConf || canApplyFinalizedSettlement {
			effSt = "settled"
		}
		resAct := "retain"
		if priorConf {
			resAct = "preserve_confirmed_receipt"
		} else if canApplyFinalizedSettlement {
			resAct = "release_or_apply_agreed"
		}
		reason := "quorum_agreed_requires_bound_finalized_proof_to_release"
		if canApplyFinalizedSettlement {
			reason = "quorum_agreed_like_for_like"
		} else if agreedBlockTag != "finalized" {
			reason = "quorum_agreed_non_finalized_retains_reservation"
		} else if agreed == "rejected" {
			reason = "quorum_agreed_rejected_retains_reservation"
		}
		return buildRes("agreed", agreed, reason, resAct, effSt, priorConf && !canApplyFinalizedSettlement, diffProg, true, distinctUsableCount, failCnt, wrongNetCnt)
	}

	reason := "insufficient_like_for_like_quorum"
	if diffProg {
		reason = "different_block_heights_progress_awaiting_quorum"
	}
	return buildRes("pending", nil, reason, holdAction, holdState, priorConf, diffProg, true, distinctUsableCount, failCnt, wrongNetCnt)
}

func evalReleasePolicyComparisonGo(g map[string]any) map[string]any {
	polID, _ := asStrMapGo(g, "policyId")
	evKind, _ := asStrMapGo(g, "evidenceKind")
	bTag, _ := trimNonEmptyGo(g, "blockTag")
	sameBlk, _ := asBoolMapGo(g, "sameBlockTimestampBound")
	authSt, hasAuthSt := asBoolMapGo(g, "authorizationState")
	vb, hasVB := asInt64MapGo(g, "validBeforeSec")
	obsT, hasObsT := asInt64MapGo(g, "observedBlockTimeSec")
	covComp, _ := asBoolMapGo(g, "coverageComplete")
	contra, _ := asBoolMapGo(g, "contradictoryEvidencePresent")
	priorSettle, _ := asBoolMapGo(g, "priorProvenSettlement")

	mk := func(branch, bucket string, idAvail, svcRel, aosRel bool, settleSt string, delivAvail bool, perm string, provFin, provNonSettle bool, budAct string) map[string]any {
		return map[string]any{
			"releaseBranch":                        branch,
			"denominatorBucket":                    bucket,
			"identifierAvailable":                  idAvail,
			"serviceIdentifierReleased":            svcRel,
			"agentOsFinalizedBudgetReleaseAllowed": aosRel,
			"paymentSettlementState":               settleSt,
			"deliveryAvailable":                    delivAvail,
			"permissionForNewPurchase":             perm,
			"provesChainFinality":                  provFin,
			"provesNonSettlement":                  provNonSettle,
			"budgetAction":                         budAct,
		}
	}

	if evKind == "provisional_confirm_with_recheck" {
		if priorSettle {
			return mk("provisional_confirm_not_release_evidence", "provisional_confirm", false, false, false, "settled", false, "not_needed_already_settled", false, false, "convert_to_spend_once")
		}
		return mk("provisional_confirm_not_release_evidence", "provisional_confirm", false, false, false, "could_not_check", false, "blocked_uncertainty", false, false, "keep_locked")
	}
	if evKind == "identifier_forgotten_7d_expired_unknown" {
		if priorSettle {
			return mk("expired_unknown_forgotten", "expired_unknown", true, true, false, "settled", false, "not_needed_already_settled", false, false, "convert_to_spend_once")
		}
		return mk("expired_unknown_forgotten", "expired_unknown", true, true, false, "could_not_check", false, "blocked_unknown_after_forgetting", false, false, "keep_locked")
	}
	if evKind == "known_paid_answer_expired" {
		return mk("known_paid_answer_expired", "known_paid_answer_expired", false, false, false, "settled", false, "not_needed_already_settled", false, false, "convert_to_spend_once")
	}

	if !hasVB || vb <= 0 || !hasObsT || obsT <= 0 || contra || !covComp || !sameBlk || !hasAuthSt || authSt || priorSettle {
		if priorSettle {
			return mk("held_inside_window", "held", false, false, false, "settled", false, "not_needed_already_settled", false, false, "convert_to_spend_once")
		}
		return mk("held_inside_window", "held", false, false, false, "could_not_check", false, "blocked_uncertainty", false, false, "keep_locked")
	}

	elapsed := obsT - vb
	if polID == "agent-os-finalized-v6" {
		if bTag != "finalized" {
			return mk("held_not_finalized", "held", false, false, false, "could_not_check", false, "blocked_uncertainty", false, false, "keep_locked")
		}
		if elapsed <= 0 {
			return mk("held_inside_window", "held", false, false, false, "could_not_check", false, "blocked_uncertainty", false, false, "keep_locked")
		}
		return mk("released_finalized_past_expiry", "expired", true, true, true, "proven_not_settled", false, "requires_explicit_informed_consent", true, true, "release_reservation")
	}

	if bTag != "latest" || elapsed <= 0 {
		return mk("held_inside_window", "held", false, false, false, "could_not_check", false, "blocked_uncertainty", false, false, "keep_locked")
	}
	if elapsed <= 60 {
		return mk("held_margin_not_met", "held", false, false, false, "could_not_check", false, "blocked_uncertainty", false, false, "keep_locked")
	}
	return mk("released_latest_margin_60s", "expired", true, true, false, "could_not_check", false, "requires_explicit_informed_consent", false, false, "keep_locked")
}

func isAsciiAlnumByteGo(b byte) bool {
	return (b >= '0' && b <= '9') || (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z')
}

func containsExactAlnumTokenGo(haystackLower, tokenLower string) bool {
	if len(tokenLower) == 0 {
		return false
	}
	start := 0
	for start <= len(haystackLower)-len(tokenLower) {
		rel := strings.Index(haystackLower[start:], tokenLower)
		if rel < 0 {
			return false
		}
		idx := start + rel
		leftOk := idx == 0 || !isAsciiAlnumByteGo(haystackLower[idx-1])
		endIdx := idx + len(tokenLower)
		rightOk := endIdx == len(haystackLower) || !isAsciiAlnumByteGo(haystackLower[endIdx])
		if leftOk && rightOk {
			return true
		}
		start = idx + 1
	}
	return false
}

func evalBuyerConsentGo(g map[string]any) map[string]any {
	kind, _ := asStrMapGo(g, "recoveryOutcomeKind")
	newOp, _ := asBoolMapGo(g, "newOperationIdentifierUsed")
	autoRepay, _ := asBoolMapGo(g, "autoSignOrAutoRepayAttempted")
	consent, _ := asStrMapGo(g, "buyerConsentState")
	proofSt, _ := asStrMapGo(g, "firstAuthorizationProofState")
	nonce, _ := asStrMapGo(g, "checkedNonce")
	vb, hasVB := asInt64MapGo(g, "checkedValidBeforeSec")
	rawNote, hasNote := trimNonEmptyGo(g, "buyerFacingNote")
	noteLow := strings.ToLower(rawNote)

	forbidden := []string{
		"signing again is safe",
		"safe to sign again",
		"safe to pay again",
		"not a second one",
		"guaranteed no double charge",
	}
	blanket := false
	var violations []any
	if hasNote {
		for _, p := range forbidden {
			if strings.Contains(noteLow, p) {
				blanket = true
				break
			}
		}
	}
	if blanket {
		violations = append(violations, "blanket_signing_again_is_safe_statement_forbidden")
	}

	noteValid := true
	if kind == "repurchase_attempt" {
		if !hasNote {
			noteValid = false
			violations = append(violations, "missing_buyer_facing_explanation_note")
		} else if blanket {
			noteValid = false
		} else if proofSt == "proven_not_settled" || proofSt == "service_margin_released_unfinalized" {
			nonceTrim := strings.TrimSpace(nonce)
			validNonceShape := v6HexHash64Re.MatchString(nonceTrim)
			validExpiryShape := hasVB && vb > 0
			if !validNonceShape || !containsExactAlnumTokenGo(noteLow, strings.ToLower(nonceTrim)) {
				violations = append(violations, "note_missing_checked_nonce")
			}
			if !validExpiryShape || !containsExactAlnumTokenGo(noteLow, strconv.FormatInt(vb, 10)) {
				violations = append(violations, "note_missing_checked_valid_before")
			}
			if !strings.Contains(noteLow, "ran out unused") && !strings.Contains(noteLow, "cannot settle") && !strings.Contains(noteLow, "can't go through") && !strings.Contains(noteLow, "cancelled") && !strings.Contains(noteLow, "canceled") {
				violations = append(violations, "note_missing_non_settlement_statement")
			}
			if !strings.Contains(noteLow, "says nothing about any other payment") && !strings.Contains(noteLow, "does not speak to any other payment") {
				violations = append(violations, "note_missing_other_payment_scope_disclaimer")
			}
			noteValid = len(violations) == 0
		} else if proofSt == "expired_unknown" {
			if strings.Contains(noteLow, "cannot settle") || strings.Contains(noteLow, "can't go through") || strings.Contains(noteLow, "ran out unused") {
				violations = append(violations, "expired_unknown_note_must_not_claim_non_settlement")
			}
			if !strings.Contains(noteLow, "look it up") && !strings.Contains(noteLow, "check") && !strings.Contains(noteLow, "verify") {
				violations = append(violations, "expired_unknown_note_must_instruct_lookup_before_resigning")
			}
			if !strings.Contains(noteLow, "unknown") && !strings.Contains(noteLow, "never found out") {
				violations = append(violations, "expired_unknown_note_must_state_outcome_unknown")
			}
			noteValid = len(violations) == 0
		} else {
			noteValid = false
			violations = append(violations, "note_cannot_license_repurchase_in_current_proof_state")
		}
	} else if blanket {
		noteValid = false
	}
	if violations == nil {
		violations = []any{}
	}

	mk := func(cls string, allowed, newPay, nv bool) map[string]any {
		return map[string]any{
			"classification":             cls,
			"allowed":                    allowed,
			"newPaymentPermitted":        newPay,
			"noteValid":                  nv,
			"blanketSafetyClaimDetected": blanket,
			"noteViolations":             violations,
		}
	}

	if autoRepay {
		return mk("silent_second_charge_blocked", false, false, noteValid)
	}
	if kind == "recovered_original_answer" {
		return mk("recovered_original_answer", true, false, noteValid)
	}
	if proofSt == "settled" {
		return mk("already_settled_repurchase_blocked", false, false, noteValid)
	}
	if consent == "refused" {
		return mk("refused_consent_holds", false, false, noteValid)
	}
	if consent != "granted" {
		return mk("missing_consent_holds", false, false, noteValid)
	}
	if !newOp {
		return mk("reused_identifier_for_repurchase_blocked", false, false, noteValid)
	}
	if !noteValid {
		return mk("invalid_or_unscoped_buyer_note_blocked", false, false, false)
	}
	return mk("informed_repurchase_new_operation", true, true, true)
}

func decodeBindingInputGo(t *testing.T, m map[string]any, bodyOverride string) v6RequestBindingInput {
	t.Helper()
	b, err := json.Marshal(m)
	if err != nil {
		t.Fatalf("marshal binding input: %v", err)
	}
	var in v6RequestBindingInput
	if err := json.Unmarshal(b, &in); err != nil {
		t.Fatalf("unmarshal binding input: %v", err)
	}
	in.RawBodyUTF8 = bodyOverride
	return in
}

func evalRetrievalPollGo(t *testing.T, g map[string]any) map[string]any {
	t.Helper()
	reqKind, _ := asStrMapGo(g, "requestKind")
	pollDecl, _ := asBoolMapGo(g, "pollEndpointExplicitlyDeclared")
	caller := g["callerAuth"].(map[string]any)
	stored := g["storedOrder"].(map[string]any)
	inc := g["incomingRequest"].(map[string]any)
	freshBranch, _ := asStrMapGo(g, "freshSignatureBranch")
	retryDigIgnored := inc["retrySuppliedDigest"] != nil
	storedAnsAvail, _ := asBoolMapGo(stored, "storedAnswerAvailable")

	mk := func(status int, code string, pollBypass bool, mismatchCat, anchor string, bfPoss bool, bfCode, bfDig any, permUndec bool, undecReason any) map[string]any {
		return map[string]any{
			"httpStatus":                         float64(status),
			"code":                               code,
			"canonicalizationAlgorithm":          "agent-os-x402-request-binding-v6",
			"metadataSerialization":              "sorted-keys-compact-json-utf8",
			"rawBodyEncoding":                    "utf-8-exact-octet-sha256",
			"digestCheckBypassedForExplicitPoll": pollBypass,
			"retrySuppliedDigestIgnored":         retryDigIgnored,
			"mismatchCategory":                   mismatchCat,
			"judgmentAnchor":                     anchor,
			"backfillPossible":                   bfPoss,
			"backfillCode":                       bfCode,
			"backfilledDigest":                   bfDig,
			"permanentlyUndecidable":             permUndec,
			"undecidableReason":                  undecReason,
			"termsChanged":                       false,
			"settlementAttempts":                 float64(0),
			"handlerExecutions":                  float64(0),
		}
	}

	cBuyer, okB := trimNonEmptyGo(caller, "buyerId")
	cTenant, okT := trimNonEmptyGo(caller, "tenantScope")
	cMerch, okM := trimNonEmptyGo(caller, "merchantScope")
	cOrder, okO := trimNonEmptyGo(caller, "orderId")
	sBuyer, _ := asStrMapGo(stored, "buyerId")
	sTenant, _ := asStrMapGo(stored, "tenantScope")
	sMerch, _ := asStrMapGo(stored, "merchantScope")
	sOrder, _ := asStrMapGo(stored, "orderId")
	if !okB || !okT || !okM || !okO || cBuyer != sBuyer || cTenant != sTenant || cMerch != sMerch || cOrder != sOrder {
		return mk(404, "recovery_not_found", false, "not_applicable", "authorization_entitlement", false, nil, nil, false, nil)
	}

	incBody, _ := asStrMapGo(inc, "rawBodyUtf8")
	if reqKind == "explicit_status_poll_empty_object" && pollDecl && strings.TrimSpace(incBody) == "{}" {
		if storedAnsAvail {
			return mk(200, "stored_answer", true, "not_applicable", "explicit_poll_bypass", false, nil, nil, false, nil)
		}
		return mk(202, "reconciliationRequired", true, "not_applicable", "explicit_poll_bypass", false, nil, nil, false, nil)
	}

	effDig, hasEffDig := trimNonEmptyGo(stored, "storedRequestDigest")
	bfPoss := false
	var bfCode any = nil
	var bfDig any = nil
	storedOrigMeta, hasOrigMeta := stored["storedOriginalMetadata"].(map[string]any)
	if !hasEffDig {
		origBytes, hasOrigBytes := asStrMapGo(stored, "storedOriginalRequestBytesUtf8")
		if !hasOrigBytes || stored["storedOriginalRequestBytesUtf8"] == nil || !hasOrigMeta || storedOrigMeta == nil {
			return mk(409, "request_not_stored", false, "undecidable_legacy", "legacy_evidence_missing", false, "request_not_stored", nil, true, "original_request_bytes_never_stored")
		}
		alg, _ := asStrMapGo(stored, "storedDigestAlgorithm")
		if alg != "agent-os-x402-request-binding-v6" {
			return mk(409, "request_not_stored", false, "undecidable_legacy", "legacy_evidence_missing", false, "request_not_stored", nil, true, "digest_algorithm_unknown")
		}
		_, dig, err := computeRequestBindingV6Go(decodeBindingInputGo(t, storedOrigMeta, origBytes))
		if err != nil {
			t.Fatalf("compute backfill digest: %v", err)
		}
		effDig = dig
		bfPoss = true
		bfCode = "request_digest_backfillable"
		bfDig = dig
	}

	incMeta, hasIncMeta := inc["metadata"].(map[string]any)
	if !hasIncMeta || incMeta == nil {
		return mk(409, "request_terms_mismatch", false, "changed_body_or_terms", "canonical_request_digest", bfPoss, bfCode, bfDig, false, nil)
	}
	_, incDig, err := computeRequestBindingV6Go(decodeBindingInputGo(t, incMeta, incBody))
	if err != nil {
		t.Fatalf("compute incoming digest: %v", err)
	}
	if incDig != effDig {
		cat := "changed_body_or_terms"
		if hasOrigMeta && storedOrigMeta != nil && incMeta["amount"] != storedOrigMeta["amount"] {
			cat = "changed_price_or_stale_quote"
		}
		return mk(409, "request_terms_mismatch", false, cat, "canonical_request_digest", bfPoss, bfCode, bfDig, false, nil)
	}

	incAuth, hasIncAuth := trimNonEmptyGo(inc, "incomingAuthorizationDigest")
	origAuth, _ := asStrMapGo(stored, "originalAuthorizationDigest")
	if hasIncAuth && incAuth != origAuth {
		if freshBranch == "strict-conflict" {
			return mk(409, "payment_identifier_conflict", false, "none_terms_identical", "rail_authorization_state_and_profile_branch", bfPoss, bfCode, bfDig, false, nil)
		}
		if storedAnsAvail {
			return mk(200, "stored_answer", false, "none_terms_identical", "rail_authorization_state_and_profile_branch", bfPoss, bfCode, bfDig, false, nil)
		}
		return mk(202, "reconciliationRequired", false, "none_terms_identical", "rail_authorization_state_and_profile_branch", bfPoss, bfCode, bfDig, false, nil)
	}
	if storedAnsAvail {
		return mk(200, "stored_answer", false, "none_terms_identical", "canonical_request_digest", bfPoss, bfCode, bfDig, false, nil)
	}
	return mk(202, "reconciliationRequired", false, "none_terms_identical", "canonical_request_digest", bfPoss, bfCode, bfDig, false, nil)
}

func verifyFollowupProfilesGo(t *testing.T, specDir string) {
	t.Helper()
	type followupCase struct {
		ID     string         `json:"id"`
		Given  map[string]any `json:"given"`
		Expect map[string]any `json:"expect"`
	}
	var fp struct {
		Schema                 string `json:"schema"`
		EvidenceClassification struct {
			ExecutionMode                              string `json:"executionMode"`
			CountsTowardIndependentRecoveryRuns        bool   `json:"countsTowardIndependentRecoveryRuns"`
			AdditionalLiveRecoveryCases                int    `json:"additionalLiveRecoveryCases"`
			OptionalProposalPendingFoundationAgreement bool   `json:"optionalProposalPendingFoundationAgreement"`
			IntroducesMandatoryWireFieldsOrStatusCodes bool   `json:"introducesMandatoryWireFieldsOrStatusCodes"`
			MigratesRealOrders                         bool   `json:"migratesRealOrders"`
		} `json:"evidenceClassification"`
		CanonicalizationDeclaration struct {
			AlgorithmID                      string `json:"algorithmId"`
			RetrySuppliedDigestAuthoritative bool   `json:"retrySuppliedDigestAuthoritative"`
		} `json:"canonicalizationDeclaration"`
		DualNonceCases      []followupCase `json:"dualNonceAttributionCases"`
		TransferAmountCases []followupCase `json:"transferAmountVsAuthCases"`
		MultiProviderCases  []followupCase `json:"multiProviderQuorumCases"`
		ReleasePolicyCases  []followupCase `json:"releasePolicyComparisonCases"`
		BuyerConsentCases   []followupCase `json:"buyerConsentAndNoteCases"`
		RetrievalPollCases  []followupCase `json:"retrievalPollAndLegacyDigestCases"`
	}
	if err := json.Unmarshal([]byte(readUtf8LfGo(t, specDir, "x402-delivery-recovery-4774-v6-followup-profiles.json")), &fp); err != nil {
		t.Fatalf("parse followup-profiles pack: %v", err)
	}
	if fp.Schema != "agent-os.x402.delivery-recovery.followup-profiles.v6" ||
		fp.EvidenceClassification.ExecutionMode != "synthetic-model" ||
		fp.EvidenceClassification.CountsTowardIndependentRecoveryRuns ||
		fp.EvidenceClassification.AdditionalLiveRecoveryCases != 0 ||
		!fp.EvidenceClassification.OptionalProposalPendingFoundationAgreement ||
		fp.EvidenceClassification.IntroducesMandatoryWireFieldsOrStatusCodes ||
		fp.EvidenceClassification.MigratesRealOrders ||
		fp.CanonicalizationDeclaration.AlgorithmID != "agent-os-x402-request-binding-v6" ||
		fp.CanonicalizationDeclaration.RetrySuppliedDigestAuthoritative {
		t.Fatalf("followup-profiles metadata mismatch")
	}

	assertCanonEq := func(label string, got map[string]any, want map[string]any) {
		gStr, err1 := canonicalJsonV6Go(got)
		wStr, err2 := canonicalJsonV6Go(want)
		if err1 != nil || err2 != nil || gStr != wStr {
			t.Fatalf("%s mismatch:\n got=%s (err=%v)\nwant=%s (err=%v)", label, gStr, err1, wStr, err2)
		}
	}

	if len(fp.DualNonceCases) != 13 || len(fp.TransferAmountCases) != 10 || len(fp.MultiProviderCases) != 19 ||
		len(fp.ReleasePolicyCases) != 10 || len(fp.BuyerConsentCases) != 11 || len(fp.RetrievalPollCases) != 16 {
		t.Fatalf("unexpected followup-profiles case counts")
	}
	for _, sc := range fp.DualNonceCases {
		assertCanonEq("followup-A1:"+sc.ID, evalDualNonceGo(sc.Given), sc.Expect)
	}
	for _, sc := range fp.TransferAmountCases {
		assertCanonEq("followup-A2:"+sc.ID, evalTransferAmountVsAuthGo(sc.Given), sc.Expect)
	}
	for _, sc := range fp.MultiProviderCases {
		assertCanonEq("followup-B:"+sc.ID, evalMultiProviderQuorumGo(sc.Given), sc.Expect)
	}
	for _, sc := range fp.ReleasePolicyCases {
		assertCanonEq("followup-C1:"+sc.ID, evalReleasePolicyComparisonGo(sc.Given), sc.Expect)
	}
	for _, sc := range fp.BuyerConsentCases {
		assertCanonEq("followup-C2:"+sc.ID, evalBuyerConsentGo(sc.Given), sc.Expect)
	}
	for _, sc := range fp.RetrievalPollCases {
		assertCanonEq("followup-D:"+sc.ID, evalRetrievalPollGo(t, sc.Given), sc.Expect)
	}

	findCase := func(cases []followupCase, id string) map[string]any {
		for _, sc := range cases {
			if sc.ID == id {
				return sc.Given
			}
		}
		t.Fatalf("missing followup case %s", id)
		return nil
	}

	// Targeted negative controls proving wrong decisions are rejected (including Step 2 Findings A-E)
	if evalDualNonceGo(findCase(fp.DualNonceCases, "dual-nonce-replacement-b-read-cannot-prove-a-unused"))["effectiveVerdict"] == "proven_not_settled" {
		t.Fatalf("NC A1 failed: replacement B read must never prove original A unused")
	}
	if evalTransferAmountVsAuthGo(findCase(fp.TransferAmountCases, "amount-match-single-exact-transfer-without-nonce-never-establishes-entitlement"))["establishesEntitlementToThisPurchase"] == true {
		t.Fatalf("NC A2 failed: amount-only observation must never establish purchase entitlement")
	}
	if evalMultiProviderQuorumGo(findCase(fp.MultiProviderCases, "quorum-three-providers-two-agree-one-conflicts-holds"))["verdict"] == "agreed" {
		t.Fatalf("NC B failed: 2-agree + 1-conflict must never grade agreed")
	}
	if got := evalMultiProviderQuorumGo(findCase(fp.MultiProviderCases, "quorum-repeated-same-provider-cannot-satisfy-quorum-two")); got["verdict"] != "unavailable" || got["usableCompletedCount"] != float64(1) || got["reservationAction"] != "retain" {
		t.Fatalf("NC B-Step2 failed: repeated same provider must not reach quorum 2")
	}
	if got := evalMultiProviderQuorumGo(findCase(fp.MultiProviderCases, "quorum-repeated-same-provider-conflict-still-contradictory")); got["verdict"] != "contradictory" || got["usableCompletedCount"] != float64(1) {
		t.Fatalf("NC B-Step2 failed: repeated same provider conflict must remain contradictory")
	}
	if got := evalMultiProviderQuorumGo(findCase(fp.MultiProviderCases, "quorum-two-providers-agree-latest-not-used-expired-retains")); got["reservationAction"] != "retain" || got["effectiveSettlementState"] != "could_not_check" {
		t.Fatalf("NC B-Step2 failed: latest not_used_expired quorum must retain could_not_check")
	}
	if got := evalMultiProviderQuorumGo(findCase(fp.MultiProviderCases, "quorum-two-providers-agree-finalized-rejected-retains")); got["reservationAction"] != "retain" || got["effectiveSettlementState"] != "could_not_check" {
		t.Fatalf("NC B-Step2 failed: finalized rejected quorum must retain could_not_check")
	}
	if got := evalMultiProviderQuorumGo(findCase(fp.MultiProviderCases, "quorum-two-providers-agree-finalized-not-used-expired-without-bound-proof-retains")); got["reservationAction"] != "retain" || got["effectiveSettlementState"] != "could_not_check" {
		t.Fatalf("NC B-Step2 failed: finalized not_used_expired without bound proof must retain could_not_check")
	}
	if unsanJson, err := canonicalJsonV6Go(evalMultiProviderQuorumGo(findCase(fp.MultiProviderCases, "quorum-unsanitized-provider-url-with-apikey-rejected"))); err != nil || strings.Contains(unsanJson, "secret") || strings.Contains(unsanJson, "://") {
		t.Fatalf("NC B-Step2 failed: unsanitized provider URL leaked into output: %s (err=%v)", unsanJson, err)
	}

	// Step 2 Follow-up permanent permutation tests in Go (all 7 review groups + dual-conflict order invariance)
	{
		baseQ := findCase(fp.MultiProviderCases, "quorum-two-providers-agree-settled-finalized")
		finalObs := baseQ["observations"].([]any)
		cloneObj := func(m map[string]any) map[string]any {
			cp := make(map[string]any, len(m))
			for k, v := range m {
				cp[k] = v
			}
			return cp
		}
		latestObs := make([]any, len(finalObs))
		olderObs := make([]any, len(finalObs))
		for i, item := range finalObs {
			m := item.(map[string]any)
			lm := cloneObj(m)
			lm["providerId"] = fmt.Sprintf("rpc-other-%d", i)
			lm["blockTag"] = "latest"
			latestObs[i] = lm

			om := cloneObj(lm)
			bh, _ := asInt64MapGo(m, "blockHeight")
			om["blockTag"] = "finalized"
			om["blockHeight"] = float64(bh - 1)
			om["blockHash"] = "0x" + strings.Repeat("1", 64)
			om["observedVerdict"] = "pending"
			om["transferDigest"] = nil
			olderObs[i] = om
		}
		conflictObs := cloneObj(finalObs[1].(map[string]any))
		conflictObs["providerId"] = "rpc-conflict"
		conflictObs["transferDigest"] = "sha256:other-transfer"

		termConflictObs := cloneObj(latestObs[0].(map[string]any))
		termConflictObs["providerId"] = "rpc-term-conflict"
		termConflictObs["observedVerdict"] = "rejected"
		termConflictObs["transferDigest"] = nil

		var permuteObs func([]any) [][]any
		permuteObs = func(rows []any) [][]any {
			if len(rows) == 0 {
				return [][]any{{}}
			}
			var out [][]any
			for i := range rows {
				rest := make([]any, 0, len(rows)-1)
				rest = append(rest, rows[:i]...)
				rest = append(rest, rows[i+1:]...)
				for _, p := range permuteObs(rest) {
					row := make([]any, 0, len(rows))
					row = append(row, rows[i])
					row = append(row, p...)
					out = append(out, row)
				}
			}
			return out
		}
		decisionFields := func(res map[string]any) map[string]any {
			return map[string]any{
				"verdict":                         res["verdict"],
				"agreedObservedVerdict":           res["agreedObservedVerdict"],
				"reason":                          res["reason"],
				"reservationAction":               res["reservationAction"],
				"effectiveSettlementState":        res["effectiveSettlementState"],
				"downgradePrevented":              res["downgradePrevented"],
				"differentHeightProgressDetected": res["differentHeightProgressDetected"],
				"providerIdsSanitized":            res["providerIdsSanitized"],
				"usableCompletedCount":            res["usableCompletedCount"],
				"failureCount":                    res["failureCount"],
				"wrongNetworkCount":               res["wrongNetworkCount"],
			}
		}
		assertPerms := func(label string, rows []any, prior bool, expCount int, want map[string]any) {
			perms := permuteObs(rows)
			if len(perms) != expCount {
				t.Fatalf("%s permutation count got %d want %d", label, len(perms), expCount)
			}
			for _, obs := range perms {
				g := cloneObj(baseQ)
				g["priorConfirmedReceiptPresent"] = prior
				g["observations"] = obs
				assertCanonEq("quorum-perm:"+label, decisionFields(evalMultiProviderQuorumGo(g)), want)
			}
		}

		bothFinalLatest := append(append([]any{}, finalObs...), latestObs...)
		bothFinalOlder := append(append([]any{}, finalObs...), olderObs...)
		withConflict := append(append([]any{}, finalObs...), conflictObs)
		withDualConflict := append(append([]any{}, withConflict...), termConflictObs)

		assertPerms("finalized-alone", finalObs, false, 2, map[string]any{
			"verdict": "agreed", "agreedObservedVerdict": "settled", "reason": "quorum_agreed_like_for_like",
			"reservationAction": "release_or_apply_agreed", "effectiveSettlementState": "settled",
			"downgradePrevented": false, "differentHeightProgressDetected": false, "providerIdsSanitized": true,
			"usableCompletedCount": float64(2), "failureCount": float64(0), "wrongNetworkCount": float64(0),
		})
		assertPerms("latest-alone", latestObs, false, 2, map[string]any{
			"verdict": "agreed", "agreedObservedVerdict": "settled", "reason": "quorum_agreed_non_finalized_retains_reservation",
			"reservationAction": "retain", "effectiveSettlementState": "could_not_check",
			"downgradePrevented": false, "differentHeightProgressDetected": false, "providerIdsSanitized": true,
			"usableCompletedCount": float64(2), "failureCount": float64(0), "wrongNetworkCount": float64(0),
		})
		assertPerms("compatible-finalized-and-latest", bothFinalLatest, false, 24, map[string]any{
			"verdict": "agreed", "agreedObservedVerdict": "settled", "reason": "quorum_agreed_like_for_like",
			"reservationAction": "release_or_apply_agreed", "effectiveSettlementState": "settled",
			"downgradePrevented": false, "differentHeightProgressDetected": false, "providerIdsSanitized": true,
			"usableCompletedCount": float64(4), "failureCount": float64(0), "wrongNetworkCount": float64(0),
		})
		assertPerms("earlier-pending-and-later-finalized", bothFinalOlder, false, 24, map[string]any{
			"verdict": "agreed", "agreedObservedVerdict": "settled", "reason": "quorum_agreed_like_for_like",
			"reservationAction": "release_or_apply_agreed", "effectiveSettlementState": "settled",
			"downgradePrevented": false, "differentHeightProgressDetected": true, "providerIdsSanitized": true,
			"usableCompletedCount": float64(4), "failureCount": float64(0), "wrongNetworkCount": float64(0),
		})
		assertPerms("prior-confirmed-with-both-groups", bothFinalLatest, true, 24, map[string]any{
			"verdict": "agreed", "agreedObservedVerdict": "settled", "reason": "quorum_agreed_like_for_like",
			"reservationAction": "preserve_confirmed_receipt", "effectiveSettlementState": "settled",
			"downgradePrevented": false, "differentHeightProgressDetected": false, "providerIdsSanitized": true,
			"usableCompletedCount": float64(4), "failureCount": float64(0), "wrongNetworkCount": float64(0),
		})
		assertPerms("one-per-group-cannot-pool", []any{finalObs[0], latestObs[1]}, false, 2, map[string]any{
			"verdict": "pending", "agreedObservedVerdict": nil, "reason": "insufficient_like_for_like_quorum",
			"reservationAction": "retain", "effectiveSettlementState": "could_not_check",
			"downgradePrevented": false, "differentHeightProgressDetected": false, "providerIdsSanitized": true,
			"usableCompletedCount": float64(2), "failureCount": float64(0), "wrongNetworkCount": float64(0),
		})
		assertPerms("same-position-conflict-precedence", withConflict, false, 6, map[string]any{
			"verdict": "contradictory", "agreedObservedVerdict": nil, "reason": "same_position_provider_disagreement",
			"reservationAction": "retain", "effectiveSettlementState": "could_not_check",
			"downgradePrevented": false, "differentHeightProgressDetected": false, "providerIdsSanitized": true,
			"usableCompletedCount": float64(3), "failureCount": float64(0), "wrongNetworkCount": float64(0),
		})
		assertPerms("dual-conflict-reason-order-independent", withDualConflict, false, 24, map[string]any{
			"verdict": "contradictory", "agreedObservedVerdict": nil, "reason": "same_position_provider_disagreement",
			"reservationAction": "retain", "effectiveSettlementState": "could_not_check",
			"downgradePrevented": false, "differentHeightProgressDetected": false, "providerIdsSanitized": true,
			"usableCompletedCount": float64(4), "failureCount": float64(0), "wrongNetworkCount": float64(0),
		})
	}
	if evalReleasePolicyComparisonGo(findCase(fp.ReleasePolicyCases, "release-fizzl-latest-at-plus-61s-margin-met-not-finality"))["provesChainFinality"] == true ||
		evalReleasePolicyComparisonGo(findCase(fp.ReleasePolicyCases, "release-expired-unknown-after-7d-never-proves-non-settlement"))["denominatorBucket"] == "expired" {
		t.Fatalf("NC C1 failed: latest margin is not finality and expired_unknown is distinct from expired")
	}
	if got := evalReleasePolicyComparisonGo(findCase(fp.ReleasePolicyCases, "release-expired-unknown-preserves-prior-proven-settlement")); got["paymentSettlementState"] != "settled" || got["budgetAction"] != "convert_to_spend_once" || got["agentOsFinalizedBudgetReleaseAllowed"] == true {
		t.Fatalf("NC C1-Step2 failed: expired_unknown must preserve prior proven settlement once")
	}
	if evalBuyerConsentGo(findCase(fp.BuyerConsentCases, "consent-blanket-signing-again-is-safe-rejected"))["allowed"] == true ||
		evalBuyerConsentGo(findCase(fp.BuyerConsentCases, "consent-silent-second-charge-auto-repay-blocked"))["allowed"] == true {
		t.Fatalf("NC C2 failed: blanket safe note and silent auto-repay must be blocked")
	}
	if got := evalBuyerConsentGo(findCase(fp.BuyerConsentCases, "consent-altered-longer-expiry-timestamp-rejected")); got["noteValid"] == true || got["newPaymentPermitted"] == true {
		t.Fatalf("NC C2-Step2 failed: extended expiry timestamp must be rejected")
	}
	if got := evalBuyerConsentGo(findCase(fp.BuyerConsentCases, "consent-altered-longer-nonce-rejected")); got["noteValid"] == true || got["newPaymentPermitted"] == true {
		t.Fatalf("NC C2-Step2 failed: extended nonce token must be rejected")
	}
	if evalRetrievalPollGo(t, findCase(fp.RetrievalPollCases, "non-poll-empty-purchase-body-never-treated-as-recovery"))["httpStatus"] == float64(200) ||
		evalRetrievalPollGo(t, findCase(fp.RetrievalPollCases, "terms-fresh-signature-identical-terms-strict-conflict-not-terms-mismatch"))["code"] == "request_terms_mismatch" ||
		evalRetrievalPollGo(t, findCase(fp.RetrievalPollCases, "legacy-digest-request-not-stored-permanently-undecidable"))["backfillPossible"] == true {
		t.Fatalf("NC D failed: non-poll empty body, fresh-sig identical terms, and request_not_stored guards failed")
	}
	if got := evalRetrievalPollGo(t, findCase(fp.RetrievalPollCases, "poll-explicit-empty-object-blank-scope-opaque-404")); got["httpStatus"] != float64(404) || got["code"] != "recovery_not_found" {
		t.Fatalf("NC D-Step2 failed: blank scope on explicit poll must return opaque 404")
	}
	if got := evalRetrievalPollGo(t, findCase(fp.RetrievalPollCases, "terms-fresh-signature-identical-terms-stored-answer-unavailable-202")); got["httpStatus"] != float64(202) || got["code"] != "reconciliationRequired" || got["settlementAttempts"] != float64(0) || got["handlerExecutions"] != float64(0) {
		t.Fatalf("NC D-Step2 failed: fresh-sig stored-answer with unavailable artifact must return 202 reconciliationRequired")
	}
}

func verifyBaseDec25EvidenceGo(t *testing.T, specDir string) {
	t.Helper()
	dec25Dir := filepath.Join(specDir, "evidence", "base-dec25-round-2026-12-25")
	var manifest struct {
		Schema                 string `json:"schema"`
		EvidenceClassification struct {
			ExecutionMode                       string `json:"executionMode"`
			CountsTowardIndependentRecoveryRuns bool   `json:"countsTowardIndependentRecoveryRuns"`
			CountedAsAgentOsResult              bool   `json:"countedAsAgentOsResult"`
			AdditionalLiveRecoveryCases         int    `json:"additionalLiveRecoveryCases"`
		} `json:"evidenceClassification"`
		ExpectedValues struct {
			Network                                         string `json:"network"`
			ChainID                                         int64  `json:"chainId"`
			Contract                                        string `json:"contract"`
			PreRunBlock                                     int64  `json:"preRunBlock"`
			ScanFromBlock                                   int64  `json:"scanFromBlock"`
			ScanToBlock                                     int64  `json:"scanToBlock"`
			ScanToBlockTimestamp                            int64  `json:"scanToBlockTimestamp"`
			BlocksVerified                                  int    `json:"blocksVerified"`
			PurchaseCount                                   int    `json:"purchaseCount"`
			ConsumedOriginalAuthorizations                  int    `json:"consumedOriginalAuthorizations"`
			UnusedReplacementAuthorizationsAtEndBlock       int    `json:"unusedReplacementAuthorizationsAtEndBlock"`
			AdditionalOutgoingTransfers                     int    `json:"additionalOutgoingTransfers"`
			TotalMicroUsdc                                  string `json:"totalMicroUsdc"`
			BalanceDeltaMicroUsdc                           string `json:"balanceDeltaMicroUsdc"`
			ProvisionalInitialOffsetSec                     int64  `json:"provisionalInitialOffsetSec"`
			ProvisionalRecheckOffsetSec                     int64  `json:"provisionalRecheckOffsetSec"`
			PublisherReportedTotalChecks                    int    `json:"publisherReportedTotalChecks"`
			PublisherReportedSecondSignatureReplayedAnswers int    `json:"publisherReportedSecondSignatureReplayedAnswers"`
			ProvisionalRecheckObservationPairs              int    `json:"provisionalRecheckObservationPairs"`
			QualificationsCount                             int    `json:"qualificationsCount"`
		} `json:"expectedValues"`
		ClaimSeparation map[string]bool `json:"claimSeparation"`
		Files           map[string]struct {
			SHA256 string `json:"sha256"`
			Bytes  int    `json:"bytes"`
		} `json:"files"`
	}
	if err := json.Unmarshal([]byte(readUtf8LfGo(t, dec25Dir, "manifest.json")), &manifest); err != nil {
		t.Fatalf("parse Dec 25 manifest: %v", err)
	}
	if manifest.Schema != "agent-os-x402-base-dec25-round-observations/v1" ||
		manifest.EvidenceClassification.ExecutionMode != "captured-public-evidence" ||
		manifest.EvidenceClassification.CountsTowardIndependentRecoveryRuns ||
		manifest.EvidenceClassification.CountedAsAgentOsResult ||
		manifest.EvidenceClassification.AdditionalLiveRecoveryCases != 0 {
		t.Fatalf("Dec 25 evidence classification mismatch")
	}
	for fname, meta := range manifest.Files {
		raw := []byte(readUtf8LfGo(t, dec25Dir, fname))
		if len(raw) != meta.Bytes || sha256HexBytesGo(raw) != meta.SHA256 {
			t.Fatalf("Dec 25 file %s integrity mismatch", fname)
		}
	}

	obsRaw := readUtf8LfGo(t, dec25Dir, "observations.json")
	var obs struct {
		Network        string `json:"network"`
		ChainID        int64  `json:"chainId"`
		Contract       string `json:"contract"`
		RpcConsensus   bool   `json:"rpcConsensus"`
		RpcLimitations struct {
			HostnameDifferenceProvesBackendIndependence bool `json:"hostnameDifferenceProvesBackendIndependence"`
		} `json:"rpcLimitations"`
		RedactionPolicy struct {
			RawPayerAddressPublished        bool   `json:"rawPayerAddressPublished"`
			RawPayeeAddressesPublished      bool   `json:"rawPayeeAddressesPublished"`
			RawAuthorizationNoncesPublished bool   `json:"rawAuthorizationNoncesPublished"`
			PayerAddressSha256              string `json:"payerAddressSha256"`
		} `json:"redactionPolicy"`
		FinalizedHeightCorroboration struct {
			MainnetBaseOrgFinalizedHash string `json:"mainnetBaseOrgFinalizedHash"`
			PublicNodeFinalizedHash     string `json:"publicNodeFinalizedHash"`
		} `json:"finalizedHeightCorroboration"`
		WindowVerification struct {
			PreRunBlock            struct{ Height int64; BlockHash string; Timestamp int64 } `json:"preRunBlock"`
			ScanFromBlock          struct{ Height int64; BlockHash string; Timestamp int64 } `json:"scanFromBlock"`
			ScanToBlock            struct{ Height int64; BlockHash string; Timestamp int64 } `json:"scanToBlock"`
			BalancePreBlockMicro   string                                                    `json:"balancePreBlockMicroUsdc"`
			BalanceEndBlockMicro   string                                                    `json:"balanceEndBlockMicroUsdc"`
			BalanceDeltaMicroUsdc  string                                                    `json:"balanceDeltaMicroUsdc"`
			TotalMicroUsdc         string                                                    `json:"totalMicroUsdc"`
			LogScanScope           struct {
				FromBlock                   int64 `json:"fromBlock"`
				ToBlock                     int64 `json:"toBlock"`
				BlocksCovered               int64 `json:"blocksCovered"`
				OutgoingUsdcTransferCount   int   `json:"outgoingUsdcTransferCount"`
				OutgoingUsdcAuthUsedCount   int   `json:"outgoingUsdcAuthUsedCount"`
				OutgoingUsdcAuthCanceledCnt int   `json:"outgoingUsdcAuthCanceledCount"`
				AdditionalOutgoingTransfers int   `json:"additionalOutgoingTransfers"`
			} `json:"logScanScope"`
		} `json:"windowVerification"`
		VerifiedPurchases []struct {
			ID                             string `json:"id"`
			TransactionHash                string `json:"transactionHash"`
			Status                         string `json:"status"`
			BlockNumber                    int64  `json:"blockNumber"`
			BlockHash                      string `json:"blockHash"`
			BlockTimestamp                 int64  `json:"blockTimestamp"`
			CalldataSelector               string `json:"calldataSelector"`
			OriginalValidBeforeSource      string `json:"originalValidBeforeSource"`
			OriginalNonceSha256            string `json:"originalNonceSha256"`
			TransferValueMicroUsdc         string `json:"transferValueMicroUsdc"`
			AuthorizationStateAtPriorBlock bool   `json:"authorizationStateAtPriorBlock"`
			AuthorizationStateAtTxBlock    bool   `json:"authorizationStateAtTxBlock"`
			AuthorizationStateAtEndBlock   bool   `json:"authorizationStateAtEndBlock"`
			ReplacementAuthorization       *struct {
				ReplacementNonceSha256              string `json:"replacementNonceSha256"`
				AuthorizationStateAtEndBlock        bool   `json:"authorizationStateAtEndBlock"`
				SignedValidBeforeSec                *int64 `json:"signedValidBeforeSec"`
				ReplacementValidBeforeVerification  string `json:"replacementValidBeforeVerification"`
				SameIdentifierAssociationVerif      string `json:"sameIdentifierAssociationVerification"`
			} `json:"replacementAuthorization"`
		} `json:"verifiedPurchases"`
		ProvisionalRecheckPair struct {
			TransactionHash string `json:"transactionHash"`
			EventBlock      struct{ Height int64; BlockHash string; Timestamp int64 } `json:"eventBlock"`
			InitialObs      struct {
				BlockHeight             int64  `json:"blockHeight"`
				BlockHash               string `json:"blockHash"`
				BlockTimestamp          int64  `json:"blockTimestamp"`
				RecomputedOffsetSeconds int64  `json:"recomputedOffsetSeconds"`
				StrictMargin60Satisfied bool   `json:"strictMargin60Satisfied"`
				ProvesChainFinality     bool   `json:"provesChainFinality"`
			} `json:"initialObservation"`
			LinkedRecheck struct {
				BlockHeight             int64  `json:"blockHeight"`
				BlockHash               string `json:"blockHash"`
				BlockTimestamp          int64  `json:"blockTimestamp"`
				RecomputedOffsetSeconds int64  `json:"recomputedOffsetSeconds"`
				StrictMargin60Satisfied bool   `json:"strictMargin60Satisfied"`
				ProvesChainFinality     bool   `json:"provesChainFinality"`
			} `json:"linkedRecheck"`
		} `json:"provisionalRecheckPair"`
		DistinctDenominators struct {
			PublisherReportedTotalChecks                    int `json:"publisherReportedTotalChecks"`
			IndependentlyVerifiedPurchases                  int `json:"independentlyVerifiedPurchases"`
			PublisherReportedSecondSignatureReplayedAnswers int `json:"publisherReportedSecondSignatureReplayedAnswers"`
			IndependentlyVerifiedUnusedReplacementAuthReads int `json:"independentlyVerifiedUnusedReplacementAuthReads"`
			ProvisionalRecheckObservationPairs              int `json:"provisionalRecheckObservationPairs"`
			PublisherReportedWrongNonceRefusedLive          int `json:"publisherReportedWrongNonceRefusedLive"`
			AgentOsIndependentLiveRecoveryRunsAdded         int `json:"agentOsIndependentLiveRecoveryRunsAdded"`
		} `json:"distinctDenominators"`
		Qualifications []string `json:"qualifications"`
	}
	if err := json.Unmarshal([]byte(obsRaw), &obs); err != nil {
		t.Fatalf("parse Dec 25 observations.json: %v", err)
	}

	exp := manifest.ExpectedValues
	if obs.Network != exp.Network || obs.ChainID != exp.ChainID || obs.Contract != exp.Contract || !obs.RpcConsensus ||
		obs.RpcLimitations.HostnameDifferenceProvesBackendIndependence ||
		obs.RedactionPolicy.RawPayerAddressPublished || obs.RedactionPolicy.RawPayeeAddressesPublished || obs.RedactionPolicy.RawAuthorizationNoncesPublished {
		t.Fatalf("Dec 25 top-level/redaction checks failed")
	}

	// Redaction check: strip all 32-byte hashes first, then ensure only official USDC contract 20-byte address appears
	allowed32 := map[string]bool{
		strings.ToLower(obs.FinalizedHeightCorroboration.MainnetBaseOrgFinalizedHash): true,
		strings.ToLower(obs.FinalizedHeightCorroboration.PublicNodeFinalizedHash):     true,
		strings.ToLower(obs.WindowVerification.PreRunBlock.BlockHash):                 true,
		strings.ToLower(obs.WindowVerification.ScanFromBlock.BlockHash):               true,
		strings.ToLower(obs.WindowVerification.ScanToBlock.BlockHash):                 true,
		strings.ToLower(obs.ProvisionalRecheckPair.EventBlock.BlockHash):              true,
		strings.ToLower(obs.ProvisionalRecheckPair.InitialObs.BlockHash):              true,
		strings.ToLower(obs.ProvisionalRecheckPair.LinkedRecheck.BlockHash):           true,
		strings.ToLower(obs.ProvisionalRecheckPair.TransactionHash):                   true,
	}
	for _, p := range obs.VerifiedPurchases {
		allowed32[strings.ToLower(p.TransactionHash)] = true
		allowed32[strings.ToLower(p.BlockHash)] = true
	}
	for _, h := range v6FollowupHex64Any.FindAllString(obsRaw, -1) {
		if !allowed32[strings.ToLower(h)] {
			t.Fatalf("Dec 25 unexpected 32-byte hex (possible raw nonce leak): %s", h)
		}
	}
	stripped := v6FollowupHex64Any.ReplaceAllString(obsRaw, "")
	for _, a := range v6FollowupAddr20Re.FindAllString(stripped, -1) {
		if !strings.EqualFold(a, exp.Contract) {
			t.Fatalf("Dec 25 unredacted 20-byte address leak: %s", a)
		}
	}

	preBal, _ := strconv.ParseInt(obs.WindowVerification.BalancePreBlockMicro, 10, 64)
	endBal, _ := strconv.ParseInt(obs.WindowVerification.BalanceEndBlockMicro, 10, 64)
	deltaBal, _ := strconv.ParseInt(exp.BalanceDeltaMicroUsdc, 10, 64)
	if preBal-endBal != deltaBal ||
		obs.WindowVerification.LogScanScope.BlocksCovered != exp.ScanToBlock-exp.ScanFromBlock+1 ||
		obs.WindowVerification.LogScanScope.OutgoingUsdcTransferCount != exp.PurchaseCount ||
		obs.WindowVerification.LogScanScope.OutgoingUsdcAuthUsedCount != exp.PurchaseCount ||
		obs.WindowVerification.LogScanScope.OutgoingUsdcAuthCanceledCnt != 0 ||
		obs.WindowVerification.LogScanScope.AdditionalOutgoingTransfers != 0 {
		t.Fatalf("Dec 25 window/balance/logScan verification failed")
	}

	blocksSeen := map[int64]bool{
		obs.WindowVerification.PreRunBlock.Height:       true,
		obs.WindowVerification.ScanFromBlock.Height:     true,
		obs.WindowVerification.ScanToBlock.Height:       true,
		obs.ProvisionalRecheckPair.EventBlock.Height:    true,
		obs.ProvisionalRecheckPair.InitialObs.BlockHeight: true,
		obs.ProvisionalRecheckPair.LinkedRecheck.BlockHeight: true,
	}
	var sumMicro int64
	unusedRep := 0
	for _, p := range obs.VerifiedPurchases {
		blocksSeen[p.BlockNumber] = true
		if p.Status != "0x1" || p.CalldataSelector != "0xe3ee160e" || p.OriginalValidBeforeSource != "on-chain-calldata-verified" ||
			p.AuthorizationStateAtPriorBlock || !p.AuthorizationStateAtTxBlock || !p.AuthorizationStateAtEndBlock {
			t.Fatalf("Dec 25 purchase %s verification failed", p.ID)
		}
		v, _ := strconv.ParseInt(p.TransferValueMicroUsdc, 10, 64)
		sumMicro += v
		if p.ReplacementAuthorization != nil {
			rep := p.ReplacementAuthorization
			if rep.AuthorizationStateAtEndBlock || rep.SignedValidBeforeSec != nil ||
				rep.ReplacementValidBeforeVerification != "publisher-reported" ||
				rep.SameIdentifierAssociationVerif != "publisher-reported" {
				t.Fatalf("Dec 25 replacement %s verification/qualification failed", p.ID)
			}
			unusedRep++
		}
	}
	wantTotal, _ := strconv.ParseInt(exp.TotalMicroUsdc, 10, 64)
	if len(blocksSeen) != exp.BlocksVerified || len(obs.VerifiedPurchases) != exp.PurchaseCount || sumMicro != wantTotal || unusedRep != exp.UnusedReplacementAuthorizationsAtEndBlock {
		t.Fatalf("Dec 25 aggregate counts mismatch: blocks=%d purchases=%d sum=%d rep=%d", len(blocksSeen), len(obs.VerifiedPurchases), sumMicro, unusedRep)
	}

	pair := obs.ProvisionalRecheckPair
	if pair.InitialObs.BlockTimestamp-pair.EventBlock.Timestamp != exp.ProvisionalInitialOffsetSec ||
		pair.InitialObs.RecomputedOffsetSeconds != exp.ProvisionalInitialOffsetSec ||
		pair.InitialObs.StrictMargin60Satisfied || pair.InitialObs.ProvesChainFinality ||
		pair.LinkedRecheck.BlockTimestamp-pair.EventBlock.Timestamp != exp.ProvisionalRecheckOffsetSec ||
		pair.LinkedRecheck.RecomputedOffsetSeconds != exp.ProvisionalRecheckOffsetSec ||
		!pair.LinkedRecheck.StrictMargin60Satisfied || pair.LinkedRecheck.ProvesChainFinality {
		t.Fatalf("Dec 25 provisional/recheck arithmetic mismatch")
	}

	d := obs.DistinctDenominators
	if d.PublisherReportedTotalChecks != exp.PublisherReportedTotalChecks ||
		d.IndependentlyVerifiedPurchases != exp.PurchaseCount ||
		d.PublisherReportedSecondSignatureReplayedAnswers != exp.PublisherReportedSecondSignatureReplayedAnswers ||
		d.IndependentlyVerifiedUnusedReplacementAuthReads != exp.UnusedReplacementAuthorizationsAtEndBlock ||
		d.ProvisionalRecheckObservationPairs != exp.ProvisionalRecheckObservationPairs ||
		d.PublisherReportedWrongNonceRefusedLive != 0 ||
		d.AgentOsIndependentLiveRecoveryRunsAdded != 0 ||
		len(obs.Qualifications) != exp.QualificationsCount {
		t.Fatalf("Dec 25 distinct denominators mismatch")
	}
	for _, k := range []string{
		"rpcBackendIndependenceProvenByHostnames",
		"replacementSignedValidBeforeIndependentlyVerifiedOnChain",
		"replacementSameIdentifierAssociationIndependentlyVerifiedOnChain",
		"publisherReportedWireHeadersAndApplicationBehaviorsObservedByAgentOs",
		"protocolFinalityEstablishedBy67sMargin",
		"agentOsLiveRecoveryRunsAdded",
	} {
		if manifest.ClaimSeparation[k] {
			t.Fatalf("Dec 25 claimSeparation.%s must be false", k)
		}
	}
}
