// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

package agentosbridgeconcordium

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"
	"unicode/utf16"
	"unicode/utf8"
)

// strictIJsonParser enforces RFC 8259 + RFC 7493 (I-JSON) + RFC 8785 rules:
// rejects malformed JSON, duplicate object keys (including \u-escaped equivalents),
// non-finite numbers (e.g. 1e400), unpaired UTF-16 surrogates, Unicode noncharacters
// (U+FDD0..U+FDEF, U+xxFFFE, U+xxFFFF), invalid \uXXXX escapes, and non-object roots.
type strictIJsonParser struct {
	src string
	pos int
}

func isIJsonNoncharacterGo(r rune) bool {
	return (r >= 0xFDD0 && r <= 0xFDEF) || (r&0xFFFE) == 0xFFFE
}

func isASCIIHexByte(b byte) bool {
	return (b >= '0' && b <= '9') || (b >= 'a' && b <= 'f') || (b >= 'A' && b <= 'F')
}

func (p *strictIJsonParser) skipWS() {
	for p.pos < len(p.src) {
		switch p.src[p.pos] {
		case ' ', '\t', '\n', '\r':
			p.pos++
		default:
			return
		}
	}
}

func (p *strictIJsonParser) parseHex4() (uint16, error) {
	if p.pos+4 > len(p.src) {
		return 0, errors.New("INVALID_JSON_SYNTAX: truncated \\uXXXX escape")
	}
	for i := 0; i < 4; i++ {
		if !isASCIIHexByte(p.src[p.pos+i]) {
			return 0, errors.New("INVALID_JSON_SYNTAX: invalid \\uXXXX hex digit")
		}
	}
	v, err := strconv.ParseUint(p.src[p.pos:p.pos+4], 16, 16)
	if err != nil {
		return 0, errors.New("INVALID_JSON_SYNTAX: invalid \\uXXXX hex")
	}
	p.pos += 4
	return uint16(v), nil
}

func (p *strictIJsonParser) parseString() (string, error) {
	if p.pos >= len(p.src) || p.src[p.pos] != '"' {
		return "", errors.New("INVALID_JSON_SYNTAX: expected '\"'")
	}
	p.pos++
	var b strings.Builder
	for p.pos < len(p.src) {
		ch := p.src[p.pos]
		if ch == '"' {
			p.pos++
			return b.String(), nil
		}
		if ch < 0x20 {
			return "", errors.New("INVALID_JSON_SYNTAX: unescaped control character")
		}
		if ch == '\\' {
			p.pos++
			if p.pos >= len(p.src) {
				return "", errors.New("INVALID_JSON_SYNTAX: truncated escape")
			}
			esc := p.src[p.pos]
			p.pos++
			switch esc {
			case '"':
				b.WriteByte('"')
			case '\\':
				b.WriteByte('\\')
			case '/':
				b.WriteByte('/')
			case 'b':
				b.WriteByte('\b')
			case 'f':
				b.WriteByte('\f')
			case 'n':
				b.WriteByte('\n')
			case 'r':
				b.WriteByte('\r')
			case 't':
				b.WriteByte('\t')
			case 'u':
				u1, err := p.parseHex4()
				if err != nil {
					return "", err
				}
				var decoded rune
				if u1 >= 0xD800 && u1 <= 0xDBFF {
					if p.pos+2 > len(p.src) || p.src[p.pos] != '\\' || p.src[p.pos+1] != 'u' {
						return "", errors.New("INVALID_IJSON_SURROGATE: unpaired high surrogate")
					}
					p.pos += 2
					u2, err := p.parseHex4()
					if err != nil {
						return "", err
					}
					if u2 < 0xDC00 || u2 > 0xDFFF {
						return "", errors.New("INVALID_IJSON_SURROGATE: invalid low surrogate")
					}
					decoded = utf16.DecodeRune(rune(u1), rune(u2))
				} else if u1 >= 0xDC00 && u1 <= 0xDFFF {
					return "", errors.New("INVALID_IJSON_SURROGATE: unpaired low surrogate")
				} else {
					decoded = rune(u1)
				}
				if isIJsonNoncharacterGo(decoded) {
					return "", fmt.Errorf("INVALID_IJSON_NONCHARACTER: U+%X forbidden by RFC 7493", decoded)
				}
				b.WriteRune(decoded)
			default:
				return "", errors.New("INVALID_JSON_SYNTAX: invalid escape sequence")
			}
			continue
		}
		r, size := utf8.DecodeRuneInString(p.src[p.pos:])
		if r == utf8.RuneError && size == 1 {
			return "", errors.New("INVALID_JSON_SYNTAX: invalid UTF-8 byte sequence")
		}
		if isIJsonNoncharacterGo(r) {
			return "", fmt.Errorf("INVALID_IJSON_NONCHARACTER: U+%X forbidden by RFC 7493", r)
		}
		b.WriteRune(r)
		p.pos += size
	}
	return "", errors.New("INVALID_JSON_SYNTAX: unterminated string")
}

func (p *strictIJsonParser) parseNumber() (float64, error) {
	start := p.pos
	if p.src[p.pos] == '-' {
		p.pos++
	}
	if p.pos >= len(p.src) {
		return 0, errors.New("INVALID_JSON_SYNTAX: incomplete number")
	}
	if p.src[p.pos] == '0' {
		p.pos++
	} else if p.src[p.pos] >= '1' && p.src[p.pos] <= '9' {
		p.pos++
		for p.pos < len(p.src) && p.src[p.pos] >= '0' && p.src[p.pos] <= '9' {
			p.pos++
		}
	} else {
		return 0, errors.New("INVALID_JSON_SYNTAX: invalid number")
	}
	if p.pos < len(p.src) && p.src[p.pos] == '.' {
		p.pos++
		if p.pos >= len(p.src) || p.src[p.pos] < '0' || p.src[p.pos] > '9' {
			return 0, errors.New("INVALID_JSON_SYNTAX: missing fraction digits")
		}
		for p.pos < len(p.src) && p.src[p.pos] >= '0' && p.src[p.pos] <= '9' {
			p.pos++
		}
	}
	if p.pos < len(p.src) && (p.src[p.pos] == 'e' || p.src[p.pos] == 'E') {
		p.pos++
		if p.pos < len(p.src) && (p.src[p.pos] == '+' || p.src[p.pos] == '-') {
			p.pos++
		}
		if p.pos >= len(p.src) || p.src[p.pos] < '0' || p.src[p.pos] > '9' {
			return 0, errors.New("INVALID_JSON_SYNTAX: missing exponent digits")
		}
		for p.pos < len(p.src) && p.src[p.pos] >= '0' && p.src[p.pos] <= '9' {
			p.pos++
		}
	}
	f, err := strconv.ParseFloat(p.src[start:p.pos], 64)
	if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
		return 0, errors.New("INVALID_IJSON_NUMBER: non-finite number")
	}
	if f == 0 {
		f = 0
	}
	return f, nil
}

func (p *strictIJsonParser) parseValue(depth int) (any, error) {
	if depth > 64 {
		return nil, errors.New("INVALID_IJSON_DEPTH")
	}
	p.skipWS()
	if p.pos >= len(p.src) {
		return nil, errors.New("INVALID_JSON_SYNTAX: unexpected EOF")
	}
	switch p.src[p.pos] {
	case '{':
		p.pos++
		p.skipWS()
		obj := map[string]any{}
		if p.pos < len(p.src) && p.src[p.pos] == '}' {
			p.pos++
			return obj, nil
		}
		for {
			p.skipWS()
			key, err := p.parseString()
			if err != nil {
				return nil, err
			}
			if _, dup := obj[key]; dup {
				return nil, fmt.Errorf("DUPLICATE_JSON_KEY: %q", key)
			}
			p.skipWS()
			if p.pos >= len(p.src) || p.src[p.pos] != ':' {
				return nil, errors.New("INVALID_JSON_SYNTAX: expected ':'")
			}
			p.pos++
			val, err := p.parseValue(depth + 1)
			if err != nil {
				return nil, err
			}
			obj[key] = val
			p.skipWS()
			if p.pos >= len(p.src) {
				return nil, errors.New("INVALID_JSON_SYNTAX: unterminated object")
			}
			if p.src[p.pos] == '}' {
				p.pos++
				return obj, nil
			}
			if p.src[p.pos] != ',' {
				return nil, errors.New("INVALID_JSON_SYNTAX: expected ',' or '}'")
			}
			p.pos++
		}
	case '[':
		p.pos++
		p.skipWS()
		arr := []any{}
		if p.pos < len(p.src) && p.src[p.pos] == ']' {
			p.pos++
			return arr, nil
		}
		for {
			v, err := p.parseValue(depth + 1)
			if err != nil {
				return nil, err
			}
			arr = append(arr, v)
			p.skipWS()
			if p.pos >= len(p.src) {
				return nil, errors.New("INVALID_JSON_SYNTAX: unterminated array")
			}
			if p.src[p.pos] == ']' {
				p.pos++
				return arr, nil
			}
			if p.src[p.pos] != ',' {
				return nil, errors.New("INVALID_JSON_SYNTAX: expected ',' or ']'")
			}
			p.pos++
		}
	case '"':
		return p.parseString()
	case 't':
		if strings.HasPrefix(p.src[p.pos:], "true") {
			p.pos += 4
			return true, nil
		}
		return nil, errors.New("INVALID_JSON_SYNTAX: invalid literal")
	case 'f':
		if strings.HasPrefix(p.src[p.pos:], "false") {
			p.pos += 5
			return false, nil
		}
		return nil, errors.New("INVALID_JSON_SYNTAX: invalid literal")
	case 'n':
		if strings.HasPrefix(p.src[p.pos:], "null") {
			p.pos += 4
			return nil, nil
		}
		return nil, errors.New("INVALID_JSON_SYNTAX: invalid literal")
	default:
		if p.src[p.pos] == '-' || (p.src[p.pos] >= '0' && p.src[p.pos] <= '9') {
			return p.parseNumber()
		}
		return nil, errors.New("INVALID_JSON_SYNTAX: unexpected token")
	}
}

func parseStrictIJsonObjectGo(raw string) (map[string]any, bool, error) {
	if strings.TrimSpace(raw) == "" {
		return map[string]any{}, true, nil
	}
	p := &strictIJsonParser{src: raw}
	val, err := p.parseValue(0)
	if err != nil {
		return nil, false, err
	}
	p.skipWS()
	if p.pos != len(p.src) {
		return nil, false, errors.New("INVALID_JSON_SYNTAX: trailing content")
	}
	obj, ok := val.(map[string]any)
	if !ok {
		return nil, false, errors.New("INVALID_JSON_SYNTAX: root must be object")
	}
	return obj, len(obj) == 0, nil
}

func lessUTF16(a, b string) bool {
	ua := utf16.Encode([]rune(a))
	ub := utf16.Encode([]rune(b))
	n := len(ua)
	if len(ub) < n {
		n = len(ub)
	}
	for i := 0; i < n; i++ {
		if ua[i] != ub[i] {
			return ua[i] < ub[i]
		}
	}
	return len(ua) < len(ub)
}

// marshalJcsStringGo implements RFC 8785 §3.2.2.2 without Go's HTML-escaping of &, <, >.
func marshalJcsStringGo(s string) string {
	var b strings.Builder
	b.WriteByte('"')
	for _, r := range s {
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
	return b.String()
}

// formatEcmaNumberGo implements RFC 8785 §3.2.2.3 (ECMAScript Number::toString) for finite float64.
func formatEcmaNumberGo(f float64) (string, error) {
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return "", errors.New("INVALID_IJSON_NUMBER")
	}
	if f == 0 {
		return "0", nil
	}
	neg := f < 0
	if neg {
		f = -f
	}
	// Shortest decimal scientific form from Go's Ryu/Grisu implementation: e.g. "1e-07", "1.23e+21"
	sci := strconv.FormatFloat(f, 'e', -1, 64)
	eIdx := strings.IndexByte(sci, 'e')
	mant := sci[:eIdx]
	exp, err := strconv.Atoi(sci[eIdx+1:])
	if err != nil {
		return "", err
	}
	digits := strings.ReplaceAll(mant, ".", "")
	digits = strings.TrimRight(digits, "0")
	if digits == "" {
		return "0", nil
	}
	k := len(digits)
	n := exp + 1

	var out string
	switch {
	case k <= n && n <= 21:
		out = digits + strings.Repeat("0", n-k)
	case 0 < n && n <= 21:
		out = digits[:n] + "." + digits[n:]
	case -6 < n && n <= 0:
		out = "0." + strings.Repeat("0", -n) + digits
	default:
		e := n - 1
		var sign string
		if e >= 0 {
			sign = "+"
		} else {
			sign = "-"
			e = -e
		}
		if k == 1 {
			out = fmt.Sprintf("%se%s%d", digits, sign, e)
		} else {
			out = fmt.Sprintf("%s.%se%s%d", digits[:1], digits[1:], sign, e)
		}
	}
	if neg {
		return "-" + out, nil
	}
	return out, nil
}

func canonicalizeJcsGo(v any) (string, error) {
	switch x := v.(type) {
	case nil:
		return "null", nil
	case bool:
		if x {
			return "true", nil
		}
		return "false", nil
	case float64:
		return formatEcmaNumberGo(x)
	case string:
		return marshalJcsStringGo(x), nil
	case []any:
		parts := make([]string, len(x))
		for i, item := range x {
			s, err := canonicalizeJcsGo(item)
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
		sort.Slice(keys, func(i, j int) bool { return lessUTF16(keys[i], keys[j]) })
		parts := make([]string, len(keys))
		for i, k := range keys {
			vs, err := canonicalizeJcsGo(x[k])
			if err != nil {
				return "", err
			}
			parts[i] = marshalJcsStringGo(k) + ":" + vs
		}
		return "{" + strings.Join(parts, ",") + "}", nil
	default:
		return "", fmt.Errorf("unsupported type %T", v)
	}
}

func computeJcsDigestGo(raw string) (string, string, bool, error) {
	obj, isEmpty, err := parseStrictIJsonObjectGo(raw)
	if err != nil {
		return "", "", false, err
	}
	canon, err := canonicalizeJcsGo(obj)
	if err != nil {
		return "", "", false, err
	}
	sum := sha256.Sum256([]byte(canon))
	return canon, "sha256:" + hex.EncodeToString(sum[:]), isEmpty, nil
}

func partitionErrorGo(paid []string, outcomes map[string][]string) string {
	buckets := []string{"delivered", "refunded", "pending", "unknown"}
	if len(outcomes) != len(buckets) {
		return "invalid-buckets"
	}
	payments := make(map[string]bool, len(paid))
	for _, id := range paid {
		if strings.TrimSpace(id) == "" {
			return "invalid-paid-id"
		}
		if payments[id] {
			return "duplicate-paid"
		}
		payments[id] = true
	}
	for _, id := range paid {
		if idx := strings.LastIndexByte(id, '#'); idx >= 0 && idx+1 < len(id) {
			suffix := id[idx+1:]
			allDigits := true
			for i := 0; i < len(suffix); i++ {
				if suffix[i] < '0' || suffix[i] > '9' {
					allDigits = false
					break
				}
			}
			if allDigits && payments[id[:idx]+"#tx"] {
				return "mixed-evidence"
			}
		}
	}
	seen := make(map[string]string, len(paid))
	for _, bucket := range buckets {
		ids, ok := outcomes[bucket]
		if !ok {
			return "invalid-buckets"
		}
		for _, id := range ids {
			if !payments[id] {
				return "unpaid"
			}
			if prev, exists := seen[id]; exists {
				if prev == bucket {
					return "duplicate-row"
				}
				return "overlap"
			}
			seen[id] = bucket
		}
	}
	if len(seen) == len(payments) {
		return "ok"
	}
	return "missing"
}

// Signed order is evidence from an isolated synthetic ledger, separate from
// evaluator claims and never offered as a live settlement receipt.
type orderWitness struct {
	Message, SignatureHex string
}

const orderWitnessKey = "3a36465d300663f6dfe0445f59edc0fb7d40e06abe2ed25bac9b0e797f0255c4"

func witnessTiming(t *testing.T, w *orderWitness, purchase, criteria, digest string) string {
	t.Helper()
	if w == nil {
		return "criteria_timing_unproven"
	}
	key, err := hex.DecodeString(orderWitnessKey)
	if err != nil {
		t.Fatal(err)
	}
	sig, err := hex.DecodeString(w.SignatureHex)
	if err != nil || !ed25519.Verify(key, []byte(w.Message), sig) {
		t.Fatal("invalid signed fixture sequence")
	}
	var domain, order, hash, artifact string
	var first, paid, delivered uint64
	fields := []any{&domain, &order, &hash, &artifact, &first, &paid, &delivered}
	var raw []json.RawMessage
	if json.Unmarshal([]byte(w.Message), &raw) != nil || len(raw) != len(fields) {
		t.Fatal("invalid sequence fields")
	}
	for i := range fields {
		if err := json.Unmarshal(raw[i], fields[i]); err != nil {
			t.Fatal(err)
		}
	}
	if domain != "x402-4774-offline-order/v1" || order != purchase || artifact != digest || first == 0 || paid == 0 || paid >= delivered {
		t.Fatal("wrong purchase or invalid event order")
	}
	if hash != criteria {
		return "criteria_hash_mismatch"
	}
	if first >= paid {
		return "criteria_timing_unproven"
	}
	return "verified_pre_payment"
}

func verifyAgentKoinEvidence(t *testing.T, raw json.RawMessage, record func(string)) int {
	t.Helper()
	var pack struct {
		Bundle struct {
			Payment    struct{ Network, Escrow, JobID, Asset, AmountAtomic, Status string }
			Commitment struct{ CriteriaUTF8, CriteriaHash, CriteriaContentDigest string }
			Delivery   struct{ BytesUTF8, SHA256Hex, ContentDigest string }
			Evaluation struct{ Verdict string }
		}
		Vectors []struct {
			ID, ExecutionStatus string
			OrderWitness        *orderWitness
			CriteriaOverride    *string
			Expected            struct{ Timing string }
		}
	}
	if err := json.Unmarshal(raw, &pack); err != nil {
		t.Fatal(err)
	}
	b := pack.Bundle
	p, c, d := b.Payment, b.Commitment, b.Delivery
	order := strings.Join([]string{p.Network, p.Escrow, p.JobID, p.Asset, p.AmountAtomic}, "/")
	check := func(text, hash, contentDigest string) {
		sum := sha256.Sum256([]byte(text))
		if "0x"+hex.EncodeToString(sum[:]) != hash || "sha-256=:"+base64.StdEncoding.EncodeToString(sum[:])+":" != contentDigest {
			t.Fatal("AgentKoin byte or Content-Digest mismatch")
		}
	}
	check(c.CriteriaUTF8, c.CriteriaHash, c.CriteriaContentDigest)
	check(d.BytesUTF8, d.SHA256Hex, d.ContentDigest)
	if p.Status != "confirmed_settled" || b.Evaluation.Verdict != "REJECT" {
		t.Fatal("expected independent rejection with valid delivery")
	}
	want := map[string]string{
		"agentkoin-offline-unwitnessed":               "criteria_timing_unproven",
		"agentkoin-offline-first-seen-after-delivery": "criteria_timing_unproven",
		"agentkoin-offline-pre-payment":               "verified_pre_payment",
		"agentkoin-offline-modified-criteria":         "criteria_hash_mismatch",
	}
	for _, row := range pack.Vectors {
		record(row.ID)
		hash := c.CriteriaHash
		if row.CriteriaOverride != nil {
			sum := sha256.Sum256([]byte(*row.CriteriaOverride))
			hash = "0x" + hex.EncodeToString(sum[:])
		}
		got := witnessTiming(t, row.OrderWitness, order, hash, d.SHA256Hex)
		if row.ExecutionStatus != "proposed-adapter" || got != row.Expected.Timing || got != want[row.ID] ||
			(row.OrderWitness == nil) != (row.ID == "agentkoin-offline-unwitnessed") {
			t.Fatalf("%s: unexpected witness result %s", row.ID, got)
		}
		delete(want, row.ID)
	}
	if len(want) != 0 {
		t.Fatalf("missing AgentKoin cases: %v", want)
	}
	return len(pack.Vectors)
}

func TestSharedX402PR4774DeliveryRecoveryVectors(t *testing.T) {
	fixturePath := filepath.Join("..", "..", "..", "spec", "conformance", "x402-delivery-recovery-4774-vectors.json")
	raw, err := os.ReadFile(fixturePath)
	if err != nil {
		t.Fatalf("failed to read shared x402#4774 fixture pack %s: %v", fixturePath, err)
	}
	type coverageRow struct {
		ID              string
		ExecutionStatus string
	}
	type coverageGroup struct {
		Vectors []coverageRow
	}
	var pack struct {
		Schema                string `json:"schema"`
		ProtocolSpecification struct {
			EvaluationOrder []string `json:"evaluationOrder"`
			LayerBoundary   struct {
				SettlementRecovery3848 struct {
					TransitionRequiresConfirmedSettlement bool `json:"transitionToDeliveryRecoveryRequiresConfirmedSettlement"`
				} `json:"settlementRecovery3848"`
				DeliveryRecovery4774 struct {
					RequiresIndependentlyEstablishedPayment bool `json:"requiresIndependentlyEstablishedPayment"`
				} `json:"deliveryRecovery4774"`
				EscrowAndIndependentEvaluation struct {
					CriteriaCommittedBeforePayment bool `json:"criteriaHashMustBeCommittedBeforePayment"`
					OutsideDeliveryRecovery        bool `json:"outsideDeliveryRecoveryExtension"`
				} `json:"escrowAndIndependentEvaluation"`
			} `json:"layerBoundary"`
			ErrorCodeTable []struct {
				CanonicalError       string `json:"canonicalError"`
				CompatibilityOnly    bool   `json:"compatibilityOnly"`
				LegacyRuntimeCode    string `json:"legacyRuntimeCode"`
				ProposedBindingField string `json:"proposedBindingField"`
				ProposedHTTPStatus   int    `json:"proposedHttpStatus"`
				RetryAfterPolicy     string `json:"retryAfterPolicy"`
			} `json:"errorCodeTable"`
		} `json:"protocolSpecification"`
		RecoveryPrivacyAndEntitlement coverageGroup
		DeliveryLeaseAndArtifactRace  coverageGroup
		RefundTwoPhaseAndIdempotency  coverageGroup
		PostDeliveryArtifactRepair    coverageGroup
		AgentKoinEvidence json.RawMessage
		SettlementRecoveryBoundary3848 struct {
			ReferenceEvidence struct {
				RecoverySpecVersion string
				Verify402Commit                         string `json:"verify402Commit"`
				ObservedInFlightToUnresolvedSeconds        int    `json:"observedInFlightToUnresolvedSeconds"`
				Unconditional409To503To202Allowed       bool   `json:"unconditional409To503To202Allowed"`
				TransitionTo202RequiresConfirmedPayment bool   `json:"transitionTo202RequiresConfirmedSettlement"`
			} `json:"referenceEvidence"`
			Vectors []struct {
				ID              string          `json:"id"`
				ExecutionStatus string          `json:"executionStatus"`
				Expected        json.RawMessage `json:"expected"`
			} `json:"vectors"`
		} `json:"settlementRecoveryBoundary3848"`
		PortableDeliveryEvidence struct {
			WitnessPublicKeyHex string
			Vectors []struct {
				ID                         string          `json:"id"`
				ExecutionStatus            string          `json:"executionStatus"`
				DeliverableUTF8            string          `json:"deliverableUtf8"`
				PrePaymentCriteriaInputs   []string        `json:"prePaymentCriteriaRawInputs"`
				CommittedCriteriaHash      string          `json:"committedCriteriaHash"`
				MutatedCriteriaRaw         string          `json:"mutatedCriteriaRaw"`
				SettledPaidIDs             []string        `json:"settledPaidIds"`
				EvidenceBundle             json.RawMessage `json:"evidenceBundle"`
				Expected                   json.RawMessage `json:"expected"`
			} `json:"vectors"`
		} `json:"portableDeliveryEvidence"`
		ClientObservations            struct {
			WireRefusal []coverageRow
			Partitions []struct {
				ID       string              `json:"id"`
				Paid     []string            `json:"paid"`
				Outcomes map[string][]string `json:"outcomes"`
				Expected string              `json:"expected"`
			} `json:"partitions"`
		} `json:"clientObservations"`
		CanonicalRequestDigests struct {
			Valid []struct {
				ID                     string   `json:"id"`
				ExecutionStatus        string   `json:"executionStatus"`
				RawInputs              []string `json:"rawInputs"`
				IsEmptyPoll            bool     `json:"isEmptyPoll"`
				ExpectedCanonicalJSON  string   `json:"expectedCanonicalJson"`
				ExpectedDigest         string   `json:"expectedDigest"`
				DistinctFromRawInput   string   `json:"distinctFromRawInput"`
				DistinctExpectedDigest string   `json:"distinctExpectedDigest"`
			} `json:"valid"`
			InvalidRawBodies []struct {
				ID                 string `json:"id"`
				ExecutionStatus    string `json:"executionStatus"`
				RawBody            string `json:"rawBody"`
				ExpectedErrorKind  string `json:"expectedErrorKind"`
				ExpectedHTTPStatus int    `json:"expectedHttpStatus"`
			} `json:"invalidRawBodies"`
		} `json:"canonicalRequestDigests"`
		RecoveryBindingAndConflict struct {
			Vectors []struct {
				ID              string          `json:"id"`
				ExecutionStatus string          `json:"executionStatus"`
				SchemeAdapter   json.RawMessage `json:"schemeAdapter"`
				Stored          json.RawMessage `json:"stored"`
				RecoveryRequest json.RawMessage `json:"recoveryRequest"`
				Expected        json.RawMessage `json:"expected"`
			} `json:"vectors"`
		} `json:"recoveryBindingAndConflict"`
		ConcordiumRecovery struct {
			Network, Asset, Payer, Source, ExecutionStatus, RequestUtf8, RequestDigest string
			Profiles                                                                   []struct {
				Mode, FeePayer, TxHash, PaidID, BytesUtf8, ResponseDigest string
			}
			Controls []coverageRow
		}
		FizzlEvidence struct {
			Credit  string
			Vectors []coverageRow
		}
		PlannedInteroperabilityRuns struct {
			Concordium struct {
				Network, ExecutionStatus, FixtureRevision string
				AdapterVersion                            any
				ExpectedRows                              []struct{ ID, SourceCase string }
				ActualResults                             []json.RawMessage
			}
			Hedera struct {
				ExecutionStatus       string `json:"executionStatus"`
				FixtureRevision       string `json:"fixtureRevision"`
				RunRecordRequirements struct {
					RequiredPreExecutionFields []string `json:"requiredPreExecutionFields"`
					PublishPerPaymentResults   bool     `json:"publishPerPaymentResultsIncludingDiscrepancies"`
					UseTestIdentifiersOnly     bool     `json:"useTestIdentifiersOnly"`
					ExcludeCredentials         bool     `json:"excludeCredentials"`
				} `json:"runRecordRequirements"`
				Schemes struct {
					NativeDirect struct {
						Status                       string   `json:"status"`
						SignedPreimageTarget         string   `json:"signedPreimageTarget"`
						SignedBodyRequiredFields     []string `json:"signedBodyRequiredFields"`
						ExcludedPostSubmissionFields []string `json:"excludedPostSubmissionFields"`
						VerifyPayerIndependently     bool     `json:"verifyPayerIndependently"`
						ConfirmedMultiNodeRecovery   struct {
							Status                             string `json:"status"`
							ConsensusRecordAuthoritative       bool   `json:"consensusRecordAuthoritative"`
							AllowedAlternateEnvelopeDiffField  string `json:"allowedAlternateEnvelopeDiffField"`
							PreserveSignedBodyDigestForEvid    bool   `json:"preserveSignedBodyDigestForEvidence"`
							IndependentBuyerEntitlementReq     bool   `json:"independentBuyerEntitlementRequired"`
							PaymentRelevantFieldsMustMatch     bool   `json:"paymentRelevantFieldsMustMatch"`
							TransactionIDAloneGrantsRights     bool   `json:"transactionIdAloneGrantsRecoveryRights"`
						} `json:"confirmedMultiNodeRecovery"`
					} `json:"hedera-native-direct"`
					Gateway struct {
						Status       string      `json:"status"`
						DigestInputs interface{} `json:"digestInputs"`
					} `json:"hedera-x402-gateway"`
				} `json:"schemes"`
				ExpectedRows  []json.RawMessage `json:"expectedRows"`
				ActualResults []json.RawMessage `json:"actualResults"`
			} `json:"hedera"`
			AgentKoin struct {
				ExecutionStatus       string `json:"executionStatus"`
				FixtureRevision       string `json:"fixtureRevision"`
				AdapterVersion        any    `json:"adapterVersion"`
				RunRecordRequirements struct {
					PublishPerPaymentResults bool `json:"publishPerPaymentResultsIncludingDiscrepancies"`
					UseTestIdentifiersOnly   bool `json:"useTestIdentifiersOnly"`
					ExcludeCredentials       bool `json:"excludeCredentials"`
				} `json:"runRecordRequirements"`
				ExpectedRows  []json.RawMessage `json:"expectedRows"`
				ActualResults []json.RawMessage `json:"actualResults"`
			} `json:"agentkoin"`
		} `json:"plannedInteroperabilityRuns"`
	}
	if err := json.Unmarshal(raw, &pack); err != nil {
		t.Fatalf("failed to parse x402#4774 fixture pack: %v", err)
	}
	if pack.Schema != "agent-os-x402-delivery-recovery-4774-vectors/v4" {
		t.Fatalf("unexpected schema: %s", pack.Schema)
	}
	if len(pack.ProtocolSpecification.EvaluationOrder) < 5 || len(pack.ProtocolSpecification.ErrorCodeTable) < 8 {
		t.Fatalf("expected protocolSpecification evaluationOrder and errorCodeTable (including legacy_recovery_reference_mismatch)")
	}
	foundLegacyCompat := false
	foundInFlightDelay := false
	foundUnresolvedOmit := false
	foundArtifactReqOmit := false
	for _, row := range pack.ProtocolSpecification.ErrorCodeTable {
		if row.CanonicalError == "legacy_recovery_reference_mismatch" && row.CompatibilityOnly && row.LegacyRuntimeCode == "RECOVERY_REFERENCE_MISMATCH" && row.ProposedBindingField == "settlementReference" && row.ProposedHTTPStatus == 409 {
			foundLegacyCompat = true
		}
		if row.CanonicalError == "operation_in_flight" {
			if row.ProposedHTTPStatus != 409 || row.RetryAfterPolicy != "must-include" {
				t.Fatal("409 operation_in_flight requires Retry-After")
			}
			foundInFlightDelay = true
		}
		if row.CanonicalError == "payment_unresolved" && row.ProposedHTTPStatus == 503 && row.RetryAfterPolicy == "must-omit" {
			foundUnresolvedOmit = true
		}
		if row.CanonicalError == "artifact_recovery_required" && row.ProposedHTTPStatus == 202 && row.RetryAfterPolicy == "must-omit" {
			foundArtifactReqOmit = true
		}
	}
	if !foundInFlightDelay {
		t.Fatal("missing operation_in_flight rule")
	}
	if !foundLegacyCompat || !foundUnresolvedOmit || !foundArtifactReqOmit {
		t.Fatalf("missing required errorCodeTable entries (legacy=%v unresolved=%v artifactReq=%v)", foundLegacyCompat, foundUnresolvedOmit, foundArtifactReqOmit)
	}
	lb := pack.ProtocolSpecification.LayerBoundary
	if !lb.SettlementRecovery3848.TransitionRequiresConfirmedSettlement || !lb.DeliveryRecovery4774.RequiresIndependentlyEstablishedPayment || !lb.EscrowAndIndependentEvaluation.CriteriaCommittedBeforePayment || !lb.EscrowAndIndependentEvaluation.OutsideDeliveryRecovery {
		t.Fatalf("protocolSpecification.layerBoundary invariants missing")
	}

	seenIDs := map[string]bool{}
	executed := []string{}
	recordID := func(id string) {
		if id == "" || seenIDs[id] {
			t.Fatalf("duplicate or empty vector id %q", id)
		}
		seenIDs[id] = true
	}

	if len(pack.CanonicalRequestDigests.Valid) < 8 || len(pack.CanonicalRequestDigests.InvalidRawBodies) < 11 {
		t.Fatalf("expected >=8 valid and >=11 invalid canonical vectors")
	}

	for _, vec := range pack.CanonicalRequestDigests.Valid {
		recordID(vec.ID)
		executed = append(executed, vec.ID)
		t.Run("valid/"+vec.ID, func(t *testing.T) {
			for _, input := range vec.RawInputs {
				canon, digest, isEmpty, err := computeJcsDigestGo(input)
				if err != nil {
					t.Fatalf("unexpected error for %s: %v", vec.ID, err)
				}
				if isEmpty != vec.IsEmptyPoll {
					t.Fatalf("%s: isEmpty=%v want %v", vec.ID, isEmpty, vec.IsEmptyPoll)
				}
				if canon != vec.ExpectedCanonicalJSON {
					t.Fatalf("%s: canonical=%s want %s", vec.ID, canon, vec.ExpectedCanonicalJSON)
				}
				if digest != vec.ExpectedDigest {
					t.Fatalf("%s: digest=%s want %s", vec.ID, digest, vec.ExpectedDigest)
				}
			}
			if vec.DistinctFromRawInput != "" {
				_, d2, _, err := computeJcsDigestGo(vec.DistinctFromRawInput)
				if err != nil {
					t.Fatalf("distinct input failed for %s: %v", vec.ID, err)
				}
				if d2 != vec.DistinctExpectedDigest || d2 == vec.ExpectedDigest {
					t.Fatalf("%s: distinct digest=%s want %s", vec.ID, d2, vec.DistinctExpectedDigest)
				}
			}
		})
	}

	for _, bad := range pack.CanonicalRequestDigests.InvalidRawBodies {
		recordID(bad.ID)
		executed = append(executed, bad.ID)
		t.Run("invalid/"+bad.ID, func(t *testing.T) {
			_, _, _, err := computeJcsDigestGo(bad.RawBody)
			if err == nil {
				t.Fatalf("%s: expected error %s, got nil", bad.ID, bad.ExpectedErrorKind)
			}
			if !strings.Contains(err.Error(), bad.ExpectedErrorKind) {
				t.Fatalf("%s: error=%q does not contain %q", bad.ID, err.Error(), bad.ExpectedErrorKind)
			}
		})
	}

	// Verify proposed scheme credential preimage digests AND Ed25519 signatures separately in Go.
	// Distinguishes digest recomputation from full cryptographic signature verification.
	foundCredVec := false
	digestVerifiedCount := 0
	signatureVerifiedCount := 0
	proposedAdapterCount := 0
	tsOnlySkippedCount := 0
	// Inventory the TS-only groups without claiming Go ran their HTTP assertions.
	for _, group := range [][]coverageRow{
		pack.ClientObservations.WireRefusal,
		pack.RecoveryPrivacyAndEntitlement.Vectors,
		pack.DeliveryLeaseAndArtifactRace.Vectors,
		pack.RefundTwoPhaseAndIdempotency.Vectors,
		pack.PostDeliveryArtifactRepair.Vectors,
	} {
		if len(group) == 0 {
			t.Fatal("missing TypeScript-only coverage group")
		}
		for _, row := range group {
			recordID(row.ID)
			if row.ExecutionStatus != "executable-ts" {
				t.Fatalf("unexpected scope for %q: %q", row.ID, row.ExecutionStatus)
			}
			tsOnlySkippedCount++
		}
	}
	foundSettlementVec := false
	for _, bv := range pack.RecoveryBindingAndConflict.Vectors {
		recordID(bv.ID)
		if bv.ExecutionStatus == "executable-ts" {
			tsOnlySkippedCount++
			continue
		}
		if bv.ExecutionStatus != "proposed-adapter" {
			t.Fatalf("unexpected executionStatus %q for %q", bv.ExecutionStatus, bv.ID)
		}
		proposedAdapterCount++
		if bv.ID == "signed-payment-credential-digest-mismatch-409" {
			foundCredVec = true
		} else if bv.ID == "settlement-reference-mismatch-409" {
			foundSettlementVec = true
		}
		var adapter struct {
			DomainSeparator  string   `json:"domainSeparator"`
			DigestAlgorithm  string   `json:"digestAlgorithm"`
			PublicTestKeyHex string   `json:"publicTestKeyHex"`
			ChangedField     string   `json:"changedSignedField"`
			ExcludedFields   []string `json:"excludedFieldsFromPreimage"`
		}
		if err := json.Unmarshal(bv.SchemeAdapter, &adapter); err != nil {
			t.Fatalf("parse schemeAdapter: %v", err)
		}
		pubBytes, err := hex.DecodeString(adapter.PublicTestKeyHex)
		if err != nil || len(pubBytes) != ed25519.PublicKeySize {
			t.Fatalf("invalid Ed25519 test public key: %v", err)
		}
		pubKey := ed25519.PublicKey(pubBytes)

		type credSide struct {
			SignedAuthorization         map[string]string `json:"signedAuthorization"`
			SignatureHex                string            `json:"signatureHex"`
			DigestAlgorithm             string            `json:"digestAlgorithm"`
			CredentialDigest            string            `json:"credentialDigest"`
			SettlementReference         string            `json:"settlementReference"`
			SuppliedSettlementReference string            `json:"suppliedSettlementReference"`
		}
		var stored, req credSide
		if err := json.Unmarshal(bv.Stored, &stored); err != nil {
			t.Fatalf("parse stored credential: %v", err)
		}
		if err := json.Unmarshal(bv.RecoveryRequest, &req); err != nil {
			t.Fatalf("parse req credential: %v", err)
		}
		// Enforce that excluded fields (txHash, paymentIdentifier, signatureHex) never enter signedAuthorization
		for _, excl := range adapter.ExcludedFields {
			if _, ok := stored.SignedAuthorization[excl]; ok {
				t.Fatalf("stored signedAuthorization must exclude %q", excl)
			}
			if _, ok := req.SignedAuthorization[excl]; ok {
				t.Fatalf("recoveryRequest signedAuthorization must exclude %q", excl)
			}
		}
		if len(stored.SignedAuthorization) != len(req.SignedAuthorization) {
			t.Fatalf("stored and recoveryRequest signedAuthorization key count mismatch: %d vs %d", len(stored.SignedAuthorization), len(req.SignedAuthorization))
		}
		diffFields := []string{}
		for k, v1 := range stored.SignedAuthorization {
			if v2, ok := req.SignedAuthorization[k]; !ok || v1 != v2 {
				diffFields = append(diffFields, k)
			}
		}
		if bv.ID == "settlement-reference-mismatch-409" {
			if len(diffFields) != 0 {
				t.Fatalf("settlement-reference-mismatch-409 must keep signedAuthorization unchanged, got diff %v", diffFields)
			}
			if stored.SettlementReference == "" || req.SuppliedSettlementReference == "" || stored.SettlementReference == req.SuppliedSettlementReference {
				t.Fatalf("settlement-reference-mismatch-409 must supply distinct settlement references")
			}
		} else if len(diffFields) != 1 || diffFields[0] != adapter.ChangedField {
			t.Fatalf("expected exactly one changed signed field %q, got %v", adapter.ChangedField, diffFields)
		}

		verifySide := func(label string, side credSide) string {
			rawAuth, err := json.Marshal(side.SignedAuthorization)
			if err != nil {
				t.Fatalf("%s: marshal auth: %v", label, err)
			}
			canon, _, _, err := computeJcsDigestGo(string(rawAuth))
			if err != nil {
				t.Fatalf("%s: canonicalize auth: %v", label, err)
			}
			preimage := []byte(adapter.DomainSeparator + canon)
			// 1. Digest recomputation check
			sum := sha256.Sum256(preimage)
			gotDigest := "sha256:" + hex.EncodeToString(sum[:])
			if gotDigest != side.CredentialDigest || side.DigestAlgorithm != "sha256" {
				t.Fatalf("%s: credentialDigest=%s want %s", label, gotDigest, side.CredentialDigest)
			}
			digestVerifiedCount++
			// 2. Independent Ed25519 signature verification check
			sigBytes, err := hex.DecodeString(side.SignatureHex)
			if err != nil || len(sigBytes) != ed25519.SignatureSize {
				t.Fatalf("%s: invalid signature hex: %v", label, err)
			}
			if !ed25519.Verify(pubKey, preimage, sigBytes) {
				t.Fatalf("%s: Ed25519 signature verification failed", label)
			}
			// Negative control: tampered preimage byte must fail verification
			tampered := append([]byte(nil), preimage...)
			tampered[len(tampered)-1] ^= 0xff
			if ed25519.Verify(pubKey, tampered, sigBytes) {
				t.Fatalf("%s: tampered preimage unexpectedly verified", label)
			}
			signatureVerifiedCount++
			return gotDigest
		}

		dStored := verifySide("stored", stored)
		dReq := verifySide("recoveryRequest", req)
		if bv.ID == "settlement-reference-mismatch-409" {
			if dStored != dReq {
				t.Fatalf("settlement-reference-mismatch-409 must keep credentialDigest equal")
			}
		} else if dStored == dReq {
			t.Fatalf("credential mismatch vector must have distinct digests")
		}
	}
	if !foundCredVec || !foundSettlementVec {
		t.Fatalf("expected both signed-payment-credential-digest-mismatch-409 and settlement-reference-mismatch-409 vectors")
	}

	// Validate #3848 <-> #4774 boundary vectors (proposed-adapter; never unconditional 409->503->202)
	ref3848 := pack.SettlementRecoveryBoundary3848.ReferenceEvidence
	if ref3848.Unconditional409To503To202Allowed || !ref3848.TransitionTo202RequiresConfirmedPayment || ref3848.RecoverySpecVersion != "0.11" || ref3848.Verify402Commit != "4c527c6" || ref3848.ObservedInFlightToUnresolvedSeconds != 606 {
		t.Fatalf("invalid settlementRecoveryBoundary3848 referenceEvidence: %+v", ref3848)
	}
	if len(pack.SettlementRecoveryBoundary3848.Vectors) < 22 {
		t.Fatalf("expected >=22 #3848 boundary vectors")
	}
	for _, bv := range pack.SettlementRecoveryBoundary3848.Vectors {
		recordID(bv.ID)
		if bv.ExecutionStatus != "proposed-adapter" {
			t.Fatalf("%s: expected proposed-adapter, got %q", bv.ID, bv.ExecutionStatus)
		}
		proposedAdapterCount++
	}

	// Independently bind each CCD purchase to its canonical event and original bytes.
	// Only TypeScript executes the transitions and verifies the Fizzl cosignature.
	ccd := pack.ConcordiumRecovery
	digest := func(s string) string { return fmt.Sprintf("sha256:%x", sha256.Sum256([]byte(s))) }
	if ccd.Network != "ccd:4221332d34e1694168c2a0c0b3fd0f27" || ccd.Asset != "CCD" || ccd.ExecutionStatus != "proposed-adapter" ||
		ccd.RequestDigest != digest(ccd.RequestUtf8) || ccd.Source != "settlementRecoveryBoundary3848.vectors" ||
		len(ccd.Profiles) != 2 || len(ccd.Controls) != 12 || len(pack.SettlementRecoveryBoundary3848.Vectors) != 22 {
		t.Fatal("incomplete CCD recovery matrix")
	}
	for i, profile := range ccd.Profiles {
		tx, err := hex.DecodeString(profile.TxHash)
		if err != nil || len(tx) != 32 || hex.EncodeToString(tx) != profile.TxHash ||
			profile.Mode != []string{"direct", "sponsored"}[i] || profile.FeePayer == "" || (profile.FeePayer == ccd.Payer) != (i == 0) ||
			profile.PaidID != "tx:"+ccd.Network+":"+profile.TxHash+"#0" || digest(profile.BytesUtf8) != profile.ResponseDigest {
			t.Fatalf("bad CCD payment or response binding for %s", profile.Mode)
		}
		for _, row := range pack.SettlementRecoveryBoundary3848.Vectors {
			recordID("ccd-" + profile.Mode + "/" + row.ID)
			proposedAdapterCount++
		}
	}
	for _, row := range ccd.Controls {
		recordID(row.ID)
		if row.ExecutionStatus != "proposed-adapter" {
			t.Fatalf("invalid CCD control %s", row.ID)
		}
		proposedAdapterCount++
	}
	plannedCCD := pack.PlannedInteroperabilityRuns.Concordium
	if plannedCCD.ExecutionStatus != "planned" || plannedCCD.Network != ccd.Network || plannedCCD.FixtureRevision != pack.Schema ||
		plannedCCD.AdapterVersion != nil || len(plannedCCD.ExpectedRows) != 7 || plannedCCD.ActualResults == nil || len(plannedCCD.ActualResults) != 0 {
		t.Fatal("invalid independent CCD plan")
	}
	for _, row := range plannedCCD.ExpectedRows {
		if !seenIDs[row.SourceCase] || !strings.HasPrefix(row.SourceCase, "ccd-") {
			t.Fatal("missing source for " + row.ID)
		}
		recordID(row.ID)
	}
	if pack.FizzlEvidence.Credit != "Fizzl (fizzl.eu)" || len(pack.FizzlEvidence.Vectors) != 3 {
		t.Fatal("missing Fizzl evidence")
	}
	for _, row := range pack.FizzlEvidence.Vectors {
		recordID(row.ID)
		if row.ExecutionStatus != "executable-ts" {
			t.Fatal("unexpected Fizzl execution tier")
		}
		tsOnlySkippedCount++
	}

	if pack.PortableDeliveryEvidence.WitnessPublicKeyHex != orderWitnessKey {
		t.Fatal("untrusted order witness key")
	}
	proposedAdapterCount += verifyAgentKoinEvidence(t, pack.AgentKoinEvidence, recordID)

	// Execute portable RFC 9530 Content-Digest + pre-payment criteriaHash vectors in Go
	if len(pack.PortableDeliveryEvidence.Vectors) < 3 {
		t.Fatalf("expected >=3 portableDeliveryEvidence vectors")
	}
	// Anchor the negative vector and the evaluation bundle to the same committed
	// criteria. Find the positive vector by ID so file order is immaterial.
	var prePaymentHash string
	for _, pv := range pack.PortableDeliveryEvidence.Vectors {
		if pv.ID == "rfc9530-content-digest-and-deliverable-hash-parity" {
			if len(pv.PrePaymentCriteriaInputs) < 2 {
				t.Fatal("missing criteria ordering controls")
			}
			_, digest, _, err := computeJcsDigestGo(pv.PrePaymentCriteriaInputs[0])
			if err != nil {
				t.Fatal(err)
			}
			prePaymentHash = digest
		}
	}
	if prePaymentHash == "" {
		t.Fatal("missing original pre-payment criteria")
	}
	for _, pv := range pack.PortableDeliveryEvidence.Vectors {
		recordID(pv.ID)
		switch pv.ID {
		case "rfc9530-content-digest-and-deliverable-hash-parity":
			if pv.ExecutionStatus != "executable-all" {
				t.Fatalf("%s: expected executable-all", pv.ID)
			}
			var exp struct {
				DeliverableHash       string `json:"deliverableHash"`
				RFC9530ContentDigest  string `json:"rfc9530ContentDigest"`
				CriteriaCanonicalJSON string `json:"criteriaCanonicalJson"`
				CriteriaHash          string `json:"criteriaHash"`
			}
			if err := json.Unmarshal(pv.Expected, &exp); err != nil {
				t.Fatalf("%s: unmarshal expected: %v", pv.ID, err)
			}
			sum := sha256.Sum256([]byte(pv.DeliverableUTF8))
			gotHex := "sha256:" + hex.EncodeToString(sum[:])
			gotCD := "sha-256=:" + base64.StdEncoding.EncodeToString(sum[:]) + ":"
			if gotHex != exp.DeliverableHash || gotCD != exp.RFC9530ContentDigest {
				t.Fatalf("%s: digest mismatch hex=%s cd=%s", pv.ID, gotHex, gotCD)
			}
			digestVerifiedCount++
			for _, rawCrit := range pv.PrePaymentCriteriaInputs {
				canon, digest, _, err := computeJcsDigestGo(rawCrit)
				if err != nil {
					t.Fatalf("%s: criteria parse failed: %v", pv.ID, err)
				}
				if canon != exp.CriteriaCanonicalJSON || digest != exp.CriteriaHash {
					t.Fatalf("%s: criteria JCS/hash mismatch got (%s, %s)", pv.ID, canon, digest)
				}
				digestVerifiedCount++
			}
			executed = append(executed, pv.ID)
		case "prepayment-criteria-hash-mutation-rejected":
			if pv.ExecutionStatus != "executable-all" {
				t.Fatalf("%s: expected executable-all", pv.ID)
			}
			var exp struct {
				MutatedCriteriaHash string `json:"mutatedCriteriaHash"`
				MatchesCommitted    bool   `json:"matchesCommittedCriteriaHash"`
			}
			if err := json.Unmarshal(pv.Expected, &exp); err != nil {
				t.Fatalf("%s: unmarshal expected: %v", pv.ID, err)
			}
			_, digest, _, err := computeJcsDigestGo(pv.MutatedCriteriaRaw)
			if err != nil {
				t.Fatalf("%s: mutated criteria parse failed: %v", pv.ID, err)
			}
			if pv.CommittedCriteriaHash != prePaymentHash {
				t.Fatalf("%s: changed pre-payment commitment", pv.ID)
			}
			if digest != exp.MutatedCriteriaHash || (digest == pv.CommittedCriteriaHash) != exp.MatchesCommitted || exp.MatchesCommitted {
				t.Fatalf("%s: mutated criteria unexpectedly matched committed hash", pv.ID)
			}
			digestVerifiedCount++
			executed = append(executed, pv.ID)
		case "delivered-matching-digest-fails-independent-evaluation":
			if pv.ExecutionStatus != "proposed-adapter" {
				t.Fatalf("%s: expected proposed-adapter", pv.ID)
			}
			var bundle struct {
				PaidID               string `json:"paidId"`
				PrePaymentHash       string `json:"prePaymentCriteriaHash"`
				Verdict              string `json:"independentEvaluatorVerdict"`
				DeliverableUTF8       string `json:"deliverableUtf8"`
				ReceiptDeliverable    string `json:"receiptDeliverableHash"`
				HTTPContentDigest     string `json:"httpContentDigest"`
				OrderWitness          *orderWitness
			}
			if err := json.Unmarshal(pv.EvidenceBundle, &bundle); err != nil {
				t.Fatalf("%s: unmarshal evidenceBundle: %v", pv.ID, err)
			}
			if len(pv.SettledPaidIDs) != 1 || strings.TrimSpace(bundle.PaidID) == "" || bundle.PaidID != pv.SettledPaidIDs[0] ||
				bundle.PrePaymentHash != prePaymentHash || bundle.Verdict != "rejected" {
				t.Fatalf("%s: unexpected purchase, commitment or evaluation verdict", pv.ID)
			}
			sum := sha256.Sum256([]byte(bundle.DeliverableUTF8))
			if "sha256:"+hex.EncodeToString(sum[:]) != bundle.ReceiptDeliverable || "sha-256=:"+base64.StdEncoding.EncodeToString(sum[:])+":" != bundle.HTTPContentDigest ||
				witnessTiming(t, bundle.OrderWitness, bundle.PaidID, prePaymentHash, bundle.ReceiptDeliverable) != "verified_pre_payment" {
				t.Fatalf("%s: bundle digest or pre-payment criteria invariant failed", pv.ID)
			}
			digestVerifiedCount++
			proposedAdapterCount++
		default:
			t.Fatalf("unexpected portableDeliveryEvidence vector %q", pv.ID)
		}
	}

	// Validate planned Hedera & AgentKoin interoperability fixtures (reported separately, never counted as passed runtime)
	hedera := pack.PlannedInteroperabilityRuns.Hedera
	if hedera.ExecutionStatus != "planned" {
		t.Fatalf("expected planned Hedera executionStatus, got %q", hedera.ExecutionStatus)
	}
	if hedera.FixtureRevision != pack.Schema {
		t.Fatalf("Hedera fixtureRevision=%q must match pack schema %q", hedera.FixtureRevision, pack.Schema)
	}
	if len(hedera.ExpectedRows) < 6 || len(hedera.ActualResults) != 0 {
		t.Fatalf("expected >=6 planned Hedera rows and 0 actualResults before execution, got rows=%d actual=%d", len(hedera.ExpectedRows), len(hedera.ActualResults))
	}
	validateHederaNative := func(reqFields []string, exclFields []string, verifyPayer bool) error {
		hasPayerID, hasValidStart := false, false
		for _, f := range reqFields {
			if f == "transactionID.accountID" {
				hasPayerID = true
			}
			if f == "transactionID.transactionValidStart" {
				hasValidStart = true
			}
			if f == "consensusTimestamp" || f == "receiptStatus" {
				return fmt.Errorf("post-submission field %q forbidden in signed inputs", f)
			}
		}
		if !hasPayerID || !hasValidStart {
			return fmt.Errorf("signed transactionID (accountID + transactionValidStart) required")
		}
		hasExclConsensus, hasExclReceipt := false, false
		for _, f := range exclFields {
			if f == "consensusTimestamp" {
				hasExclConsensus = true
			}
			if f == "receiptStatus" {
				hasExclReceipt = true
			}
		}
		if !hasExclConsensus || !hasExclReceipt {
			return fmt.Errorf("both consensusTimestamp and receiptStatus must be excluded")
		}
		if !verifyPayer {
			return fmt.Errorf("verifyPayerIndependently must be true")
		}
		return nil
	}
	native := hedera.Schemes.NativeDirect
	if err := validateHederaNative(native.SignedBodyRequiredFields, native.ExcludedPostSubmissionFields, native.VerifyPayerIndependently); err != nil {
		t.Fatalf("hedera-native-direct validation failed: %v", err)
	}
	// Negative controls: removing signed transactionID or including consensusTimestamp/receiptStatus MUST fail
	if err := validateHederaNative([]string{}, native.ExcludedPostSubmissionFields, true); err == nil {
		t.Fatalf("negative control failed: missing transactionID must be rejected")
	}
	if err := validateHederaNative(append(append([]string(nil), native.SignedBodyRequiredFields...), "consensusTimestamp"), native.ExcludedPostSubmissionFields, true); err == nil {
		t.Fatalf("negative control failed: consensusTimestamp in signed fields must be rejected")
	}
	if err := validateHederaNative(append(append([]string(nil), native.SignedBodyRequiredFields...), "receiptStatus"), native.ExcludedPostSubmissionFields, true); err == nil {
		t.Fatalf("negative control failed: receiptStatus in signed fields must be rejected")
	}
	if hedera.Schemes.Gateway.Status != "reserved-pending-signing-format" || hedera.Schemes.Gateway.DigestInputs != nil {
		t.Fatalf("hedera-x402-gateway must remain reserved with nil digestInputs")
	}
	mn := native.ConfirmedMultiNodeRecovery
	if mn.Status != "confirmed-for-planned-run" || !mn.ConsensusRecordAuthoritative || mn.AllowedAlternateEnvelopeDiffField != "nodeAccountID" || !mn.PreserveSignedBodyDigestForEvid || !mn.IndependentBuyerEntitlementReq || !mn.PaymentRelevantFieldsMustMatch || mn.TransactionIDAloneGrantsRights {
		t.Fatalf("hedera confirmedMultiNodeRecovery incomplete or invalid: %+v", mn)
	}
	if !hedera.RunRecordRequirements.PublishPerPaymentResults || !hedera.RunRecordRequirements.UseTestIdentifiersOnly || !hedera.RunRecordRequirements.ExcludeCredentials {
		t.Fatalf("hedera runRecordRequirements incomplete")
	}
	agentkoin := pack.PlannedInteroperabilityRuns.AgentKoin
	if agentkoin.ExecutionStatus != "planned" || agentkoin.FixtureRevision != pack.Schema || agentkoin.AdapterVersion != nil || len(agentkoin.ActualResults) != 0 || len(agentkoin.ExpectedRows) < 2 {
		t.Fatalf("planned agentkoin fixture invalid or unexpectedly marked executed")
	}
	if !agentkoin.RunRecordRequirements.PublishPerPaymentResults || !agentkoin.RunRecordRequirements.UseTestIdentifiersOnly || !agentkoin.RunRecordRequirements.ExcludeCredentials {
		t.Fatalf("agentkoin runRecordRequirements incomplete")
	}

	// Verify all portable paid-ID partition accounting controls independently in Go
	requiredVerdicts := map[string]bool{
		"ok": true, "overlap": true, "duplicate-row": true,
		"duplicate-paid": true, "missing": true, "unpaid": true, "mixed-evidence": true,
	}
	if len(pack.ClientObservations.Partitions) < 8 {
		t.Fatalf("expected >=8 portable paid-ID partition vectors, got %d", len(pack.ClientObservations.Partitions))
	}
	for _, pv := range pack.ClientObservations.Partitions {
		recordID(pv.ID)
		executed = append(executed, pv.ID)
		t.Run("partition/"+pv.ID, func(t *testing.T) {
			observed := partitionErrorGo(pv.Paid, pv.Outcomes)
			if observed != pv.Expected {
				t.Fatalf("%s: partition=%q want %q", pv.ID, observed, pv.Expected)
			}
		})
		delete(requiredVerdicts, pv.Expected)
	}
	if len(requiredVerdicts) != 0 {
		t.Fatalf("missing partition verdict coverage: %v", requiredVerdicts)
	}
	t.Logf(
		"Go #4774 conformance summary: executable-all passed=%d (canonical/I-JSON + partitions + RFC9530/criteriaHash), digest-recomputed=%d, ed25519-signatures-verified=%d, proposed-adapter=%d, executable-ts-out-of-scope=%d, planned(concordium+hedera+agentkoin)=%d",
		len(executed), digestVerifiedCount, signatureVerifiedCount, proposedAdapterCount, tsOnlySkippedCount, len(plannedCCD.ExpectedRows)+len(hedera.ExpectedRows)+len(agentkoin.ExpectedRows),
	)
}
