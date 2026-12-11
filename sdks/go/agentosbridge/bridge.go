// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

// Package agentosbridge provides a zero-dependency Go 1.22+ stdlib governance
// bridge implementing Agent OS Open Protocol v1.0.
package agentosbridge

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	DecisionTermsDomainPrefix   = "agent-os-decision-terms-v1:"
	DecisionReceiptDomainPrefix = "agent-os-decision-receipt-v1:"
	PqCosigDomainPrefix         = "agent-os-pq-cosig-v1:"
)

// CanonicalJSON serializes any JSON-compatible value into deterministic UTF-8
// canonical JSON (recursively sorted object keys, no HTML escaping, no extra whitespace)
// matching spec/v1/canonical-json-and-digests.md byte-for-byte.
func CanonicalJSON(v any) (string, error) {
	var buf bytes.Buffer
	if err := writeCanonicalJSON(&buf, v); err != nil {
		return "", err
	}
	return buf.String(), nil
}

func marshalStringNoEscape(s string) (string, error) {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(s); err != nil {
		return "", err
	}
	return strings.TrimSuffix(b.String(), "\n"), nil
}

func writeCanonicalJSON(buf *bytes.Buffer, v any) error {
	switch val := v.(type) {
	case nil:
		buf.WriteString("null")
		return nil
	case bool:
		if val {
			buf.WriteString("true")
		} else {
			buf.WriteString("false")
		}
		return nil
	case string:
		encoded, err := marshalStringNoEscape(val)
		if err != nil {
			return err
		}
		buf.WriteString(encoded)
		return nil
	case json.Number:
		buf.WriteString(val.String())
		return nil
	case int, int8, int16, int32, int64, uint, uint8, uint16, uint32, uint64, float32, float64:
		raw, err := json.Marshal(val)
		if err != nil {
			return err
		}
		buf.Write(raw)
		return nil
	case []any:
		buf.WriteByte('[')
		for i, item := range val {
			if i > 0 {
				buf.WriteByte(',')
			}
			if err := writeCanonicalJSON(buf, item); err != nil {
				return err
			}
		}
		buf.WriteByte(']')
		return nil
	case map[string]any:
		keys := make([]string, 0, len(val))
		for k := range val {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		buf.WriteByte('{')
		for i, k := range keys {
			if i > 0 {
				buf.WriteByte(',')
			}
			encodedKey, err := marshalStringNoEscape(k)
			if err != nil {
				return err
			}
			buf.WriteString(encodedKey)
			buf.WriteByte(':')
			if err := writeCanonicalJSON(buf, val[k]); err != nil {
				return err
			}
		}
		buf.WriteByte('}')
		return nil
	default:
		// Normalize arbitrary structs/slices via json round-trip with UseNumber
		raw, err := json.Marshal(val)
		if err != nil {
			return err
		}
		dec := json.NewDecoder(bytes.NewReader(raw))
		dec.UseNumber()
		var generic any
		if err := dec.Decode(&generic); err != nil {
			return err
		}
		return writeCanonicalJSON(buf, generic)
	}
}

func sha256Hex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

// TermsDigestRequest represents the canonical approval request fields.
type TermsDigestRequest struct {
	Title       string         `json:"title"`
	Category    string         `json:"category"`
	Description string         `json:"description,omitempty"`
	MandateRef  string         `json:"mandate_ref,omitempty"`
	Context     map[string]any `json:"context,omitempty"`
	Terms       map[string]any `json:"terms,omitempty"`
}

// ComputeTermsDigest computes the Open Protocol v1.0 canonical SHA-256 terms_digest.
func ComputeTermsDigest(req TermsDigestRequest) (string, error) {
	mandateRef := strings.TrimSpace(req.MandateRef)
	if mandateRef == "" && req.Context != nil {
		if raw, ok := req.Context["mandate_ref"].(string); ok {
			mandateRef = strings.TrimSpace(raw)
		}
	}

	terms := req.Terms
	if terms == nil && req.Context != nil {
		if ctxTerms, ok := req.Context["terms"].(map[string]any); ok {
			terms = ctxTerms
		}
	}

	category := req.Category
	if category == "" {
		category = "general"
	}

	var envelope map[string]any
	if terms != nil {
		envelope = map[string]any{
			"mode":     "structured-terms",
			"title":    req.Title,
			"category": category,
			"terms":    terms,
		}
		if mandateRef != "" {
			envelope["mandate_ref"] = mandateRef
		}
	} else {
		envelope = map[string]any{
			"mode":        "request-summary",
			"title":       req.Title,
			"category":    category,
			"description": req.Description,
		}
		if mandateRef != "" {
			envelope["mandate_ref"] = mandateRef
		}
		if req.Context != nil {
			visible := map[string]any{}
			for k, v := range req.Context {
				if k == "lobby_id" || v == nil {
					continue
				}
				visible[k] = v
			}
			if len(visible) > 0 {
				envelope["context"] = visible
			}
		}
	}

	canon, err := CanonicalJSON(envelope)
	if err != nil {
		return "", err
	}
	return sha256Hex(DecisionTermsDomainPrefix + canon), nil
}

// DecisionReceiptPayload is the canonical signed payload inside DecisionReceipt v1.
type DecisionReceiptPayload struct {
	Version     int    `json:"version"`
	RequestID   string `json:"request_id"`
	LobbyID     string `json:"lobby_id"`
	Decision    string `json:"decision"`
	AgentID     string `json:"agent_id"`
	MandateRef  string `json:"mandate_ref,omitempty"`
	TermsDigest string `json:"terms_digest"`
	DecidedBy   string `json:"decided_by"`
	DecidedAt   string `json:"decided_at"`
}

// DecisionReceiptSigner identifies the cryptographic signer of a DecisionReceipt.
type DecisionReceiptSigner struct {
	Scheme    string `json:"scheme"`
	ID        string `json:"id"`
	PublicKey string `json:"public_key,omitempty"`
}

// WorkloadIdentityContext represents an Open Protocol v1.1 oauth-wag+jwt attribution block.
type WorkloadIdentityContext struct {
	Scheme           string   `json:"scheme"`
	Issuer           string   `json:"issuer"`
	Subject          string   `json:"subject"`
	Tenant           string   `json:"tenant,omitempty"`
	Resource         string   `json:"resource,omitempty"`
	AssertionJTI     string   `json:"assertionJti"`
	Scopes           []string `json:"scopes"`
	VerifiedAt       string   `json:"verifiedAt"`
	DelegationDigest string   `json:"delegationDigest,omitempty"`
}

// PqCosignatureEnvelope represents an optional Open Protocol v1.1 Hybrid Post-Quantum co-signature.
type PqCosignatureEnvelope struct {
	Algorithm          string `json:"algorithm"`
	Standard           string `json:"standard"`
	DomainPrefix       string `json:"domain_prefix"`
	BoundPayloadDigest string `json:"bound_payload_digest"`
	PublicKeyB64       string `json:"public_key_b64"`
	SignatureB64       string `json:"signature_b64"`
	SignedAt           string `json:"signed_at"`
}

// DecisionReceipt is the Open Protocol v1.0/v1.1 verifiable operator approval envelope.
type DecisionReceipt struct {
	Payload          DecisionReceiptPayload   `json:"payload"`
	PayloadDigest    string                   `json:"payload_digest"`
	Signer           DecisionReceiptSigner    `json:"signer"`
	Signature        string                   `json:"signature"`
	WorkloadIdentity *WorkloadIdentityContext `json:"workload_identity,omitempty"`
	PqCosignature    *PqCosignatureEnvelope   `json:"pq_cosignature,omitempty"`
}

// DelegationGrant is one hop in a hierarchical Open Protocol sub-agent DelegationChain.
type DelegationGrant struct {
	GrantID            string   `json:"grantId"`
	ParentGrantID      string   `json:"parentGrantId,omitempty"`
	IssuerDID          string   `json:"issuerDid"`
	DelegateDID        string   `json:"delegateDid"`
	RootHumanDID       string   `json:"rootHumanDid"`
	Depth              int      `json:"depth"`
	MaxDelegationDepth int      `json:"maxDelegationDepth"`
	Actions            []string `json:"actions"`
	Origins            []string `json:"origins"`
	MaxSpendUSD        float64  `json:"maxSpendUsd"`
	ExpiresAt          string   `json:"expiresAt"`
}

// VerifyWorkloadIdentity validates an Open Protocol v1.1 oauth-wag+jwt WorkloadIdentityContext.
func VerifyWorkloadIdentity(ctx WorkloadIdentityContext) error {
	if ctx.Scheme != "oauth-wag+jwt" {
		return errors.New("INVALID_WAG_SCHEME")
	}
	if strings.TrimSpace(ctx.Issuer) == "" || strings.TrimSpace(ctx.Subject) == "" || strings.TrimSpace(ctx.AssertionJTI) == "" || strings.TrimSpace(ctx.VerifiedAt) == "" {
		return errors.New("INVALID_WAG_CLAIMS")
	}
	return nil
}

// VerifyPqCosignatureEnvelope validates structural digest binding on an optional v1.1 Hybrid PQ co-signature.
// When requireCryptoVerifier is true without a registered PQ verifier, fails closed with PQ_VERIFIER_UNAVAILABLE.
func VerifyPqCosignatureEnvelope(payloadDigest string, env PqCosignatureEnvelope, requireCryptoVerifier bool) error {
	if env.Algorithm != "ML-DSA-65" && env.Algorithm != "SLH-DSA-SHA2-128s" {
		return errors.New("UNSUPPORTED_PQ_ALGORITHM")
	}
	if env.DomainPrefix != PqCosigDomainPrefix {
		return errors.New("INVALID_PQ_DOMAIN_PREFIX")
	}
	if strings.ToLower(strings.TrimSpace(env.BoundPayloadDigest)) != strings.ToLower(strings.TrimSpace(payloadDigest)) {
		return errors.New("PQ_DIGEST_BINDING_MISMATCH")
	}
	if strings.TrimSpace(env.PublicKeyB64) == "" || strings.TrimSpace(env.SignatureB64) == "" {
		return errors.New("INVALID_PQ_SIGNATURE")
	}
	if requireCryptoVerifier {
		return errors.New("PQ_VERIFIER_UNAVAILABLE")
	}
	return nil
}

func isSubsetStrings(child, parent []string) bool {
	if len(parent) == 1 && parent[0] == "*" {
		return true
	}
	allowed := make(map[string]bool, len(parent))
	for _, p := range parent {
		allowed[p] = true
	}
	for _, c := range child {
		if !allowed[c] {
			return false
		}
	}
	return true
}

// VerifyDelegationChain verifies strict subset attenuation, depth cap, expiry, and cascading revocation.
// Returns the verified RootHumanDID on success.
func VerifyDelegationChain(chain []DelegationGrant, revokedIDs map[string]bool, now time.Time) (string, error) {
	if len(chain) == 0 {
		return "", errors.New("INVALID_DELEGATION_CHAIN")
	}
	rootHuman := strings.TrimSpace(chain[0].RootHumanDID)
	if rootHuman == "" {
		return "", errors.New("INVALID_DELEGATION_CHAIN")
	}
	maxDepth := chain[0].MaxDelegationDepth
	if maxDepth < 1 {
		maxDepth = 1
	}

	var prev *DelegationGrant
	var prevExp time.Time

	for i := range chain {
		link := &chain[i]
		if revokedIDs[link.GrantID] || revokedIDs[link.IssuerDID] || revokedIDs[link.DelegateDID] || revokedIDs[link.RootHumanDID] {
			return "", errors.New("DELEGATION_CHAIN_REVOKED")
		}
		if link.Depth > maxDepth || i >= maxDepth {
			return "", errors.New("DELEGATION_DEPTH_EXCEEDED")
		}
		exp, err := time.Parse(time.RFC3339, link.ExpiresAt)
		if err != nil {
			return "", errors.New("DELEGATION_EXPIRED")
		}
		if !now.IsZero() && now.After(exp) {
			return "", errors.New("DELEGATION_EXPIRED")
		}
		if math.IsNaN(link.MaxSpendUSD) || math.IsInf(link.MaxSpendUSD, 0) || link.MaxSpendUSD < 0 {
			return "", errors.New("DELEGATION_ATTENUATION_VIOLATION")
		}
		if prev != nil {
			if link.RootHumanDID != rootHuman || link.IssuerDID != prev.DelegateDID || link.ParentGrantID != prev.GrantID {
				return "", errors.New("DELEGATION_ATTENUATION_VIOLATION")
			}
			if link.MaxDelegationDepth > prev.MaxDelegationDepth {
				return "", errors.New("DELEGATION_ATTENUATION_VIOLATION")
			}
			if !isSubsetStrings(link.Actions, prev.Actions) || !isSubsetStrings(link.Origins, prev.Origins) {
				return "", errors.New("DELEGATION_ATTENUATION_VIOLATION")
			}
			if link.MaxSpendUSD > prev.MaxSpendUSD+1e-9 || exp.After(prevExp) {
				return "", errors.New("DELEGATION_ATTENUATION_VIOLATION")
			}
		}
		prev = link
		prevExp = exp
	}

	return rootHuman, nil
}

// CanonicalReceiptBytes returns the exact domain-separated UTF-8 bytes signed by the operator.
func CanonicalReceiptBytes(payload DecisionReceiptPayload) ([]byte, error) {
	m := map[string]any{
		"version":      1,
		"request_id":   payload.RequestID,
		"lobby_id":     payload.LobbyID,
		"decision":     payload.Decision,
		"agent_id":     payload.AgentID,
		"terms_digest": strings.ToLower(payload.TermsDigest),
		"decided_by":   payload.DecidedBy,
		"decided_at":   payload.DecidedAt,
	}
	if ref := strings.TrimSpace(payload.MandateRef); ref != "" {
		m["mandate_ref"] = ref
	}
	canon, err := CanonicalJSON(m)
	if err != nil {
		return nil, err
	}
	return []byte(DecisionReceiptDomainPrefix + canon), nil
}

// ComputeReceiptPayloadDigest computes the lowercase hex SHA-256 digest of CanonicalReceiptBytes.
func ComputeReceiptPayloadDigest(payload DecisionReceiptPayload) (string, error) {
	b, err := CanonicalReceiptBytes(payload)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:]), nil
}

func decodeSignatureBytes(sig string) ([]byte, error) {
	trimmed := strings.TrimSpace(sig)
	if len(trimmed) == 128 {
		if b, err := hex.DecodeString(trimmed); err == nil {
			return b, nil
		}
	}
	b, err := base64.RawURLEncoding.DecodeString(trimmed)
	if err != nil {
		b, err = base64.URLEncoding.DecodeString(trimmed)
		if err != nil {
			return nil, errors.New("INVALID_ED25519_SIGNATURE_FORMAT")
		}
	}
	if len(b) != ed25519.SignatureSize {
		return nil, errors.New("INVALID_ED25519_SIGNATURE_FORMAT")
	}
	return b, nil
}

// VerifyDecisionReceiptEd25519 verifies cryptographic integrity of an Ed25519 DecisionReceipt v1
// offline against its embedded public key (for Open Protocol conformance vector verification).
//
// Deprecated: Unpinned signature check only — do not use as an authorization gate.
// Use VerifyDecisionReceiptEd25519WithTrustedKeys or LocalGovernanceBridge.GuardMutatingTool instead.
func VerifyDecisionReceiptEd25519(receipt DecisionReceipt, expectedTermsDigest string) error {
	return verifyDecisionReceiptEd25519Internal(receipt, expectedTermsDigest, nil, false)
}

func parseEd25519PublicKeyPEM(rawPEM string) (ed25519.PublicKey, error) {
	if strings.TrimSpace(rawPEM) == "" {
		return nil, errors.New("MISSING_PUBLIC_KEY")
	}
	block, _ := pem.Decode([]byte(rawPEM))
	if block == nil {
		return nil, errors.New("INVALID_PUBLIC_KEY_PEM")
	}
	pubAny, err := x509.ParsePKIXPublicKey(block.Bytes)
	if err != nil {
		return nil, errors.New("PUBLIC_KEY_PARSE_ERROR")
	}
	pubKey, ok := pubAny.(ed25519.PublicKey)
	if !ok {
		return nil, errors.New("NOT_ED25519_PUBLIC_KEY")
	}
	return pubKey, nil
}

// VerifyDecisionReceiptEd25519WithTrustedKeys cryptographically verifies an Ed25519 DecisionReceipt v1
// offline and fails closed with NO_TRUSTED_SIGNERS_CONFIGURED if trustedPublicKeys is empty.
func VerifyDecisionReceiptEd25519WithTrustedKeys(receipt DecisionReceipt, expectedTermsDigest string, trustedPublicKeys []string) error {
	return verifyDecisionReceiptEd25519Internal(receipt, expectedTermsDigest, trustedPublicKeys, true)
}

func verifyDecisionReceiptEd25519Internal(receipt DecisionReceipt, expectedTermsDigest string, trustedPublicKeys []string, requireTrusted bool) error {
	if receipt.Signer.Scheme != "ed25519" {
		return errors.New("NOT_ED25519_RECEIPT")
	}
	if receipt.Payload.Version != 1 {
		return errors.New("UNSUPPORTED_RECEIPT_VERSION")
	}
	if expectedTermsDigest != "" && strings.ToLower(receipt.Payload.TermsDigest) != strings.ToLower(expectedTermsDigest) {
		return errors.New("TERMS_DIGEST_MISMATCH")
	}
	bytesToSign, err := CanonicalReceiptBytes(receipt.Payload)
	if err != nil {
		return err
	}
	sum := sha256.Sum256(bytesToSign)
	if strings.ToLower(receipt.PayloadDigest) != hex.EncodeToString(sum[:]) {
		return errors.New("PAYLOAD_DIGEST_MISMATCH")
	}
	if requireTrusted && len(trustedPublicKeys) == 0 {
		return errors.New("NO_TRUSTED_SIGNERS_CONFIGURED")
	}
	pubKey, err := parseEd25519PublicKeyPEM(receipt.Signer.PublicKey)
	if err != nil {
		return err
	}
	if len(trustedPublicKeys) > 0 {
		matched := false
		for _, tk := range trustedPublicKeys {
			if candidate, err := parseEd25519PublicKeyPEM(tk); err == nil && bytes.Equal(candidate, pubKey) {
				matched = true
				break
			}
		}
		if !matched {
			return errors.New("UNTRUSTED_RECEIPT_SIGNER")
		}
	}
	sigBytes, err := decodeSignatureBytes(receipt.Signature)
	if err != nil {
		return err
	}
	if !ed25519.Verify(pubKey, bytesToSign, sigBytes) {
		return errors.New("INVALID_SIGNATURE")
	}
	if receipt.WorkloadIdentity != nil {
		if err := VerifyWorkloadIdentity(*receipt.WorkloadIdentity); err != nil {
			return err
		}
	}
	if receipt.PqCosignature != nil {
		if err := VerifyPqCosignatureEnvelope(receipt.PayloadDigest, *receipt.PqCosignature, true); err != nil {
			return err
		}
	}
	return nil
}

// RefusalRecord captures a fail-closed local governance refusal.
type RefusalRecord struct {
	AgentID    string `json:"agentId"`
	Action     string `json:"action"`
	Resource   string `json:"resource"`
	ReasonCode string `json:"reasonCode"`
	Reason     string `json:"reason"`
	RecordedAt string `json:"recordedAt"`
}

// OfflineAuditBundle is a tamper-evident zero-server audit export.
type OfflineAuditBundle struct {
	Schema       string            `json:"schema"`
	LobbyID      string            `json:"lobbyId"`
	AgentID      string            `json:"agentId"`
	GeneratedAt  string            `json:"generatedAt"`
	Receipts     []DecisionReceipt `json:"receipts"`
	Refusals     []RefusalRecord   `json:"refusals"`
	BundleSHA256 string            `json:"bundleSha256"`
}

// ConcordiumAccountVerifier verifies a `signer.scheme == "concordium-account"` DecisionReceipt
// against the approver's on-chain Concordium account credentials and threshold.
type ConcordiumAccountVerifier func(receipt DecisionReceipt, expectedTermsDigest string) error

// LocalGovernanceBridge provides zero-server in-process governance for Go agents.
// Fails closed with NO_TRUSTED_SIGNERS_CONFIGURED unless TrustedPublicKeys or
// TrustedConcordiumAccounts + ConcordiumVerifier are configured (or AllowUntrustedSelfSigned is explicitly enabled for tests).
type LocalGovernanceBridge struct {
	mu                        sync.Mutex
	LobbyID                   string
	AgentID                   string
	MaxSpendUSD               float64
	HasSpendCap               bool
	TrustedPublicKeys         []string
	TrustedConcordiumAccounts []string
	ConcordiumVerifier        ConcordiumAccountVerifier
	AllowUntrustedSelfSigned  bool
	spentUSD                  float64
	receipts                  []DecisionReceipt
	refusals                  []RefusalRecord
}

func NewLocalGovernanceBridge(lobbyID, agentID string, maxSpendUSD float64, enforceCap bool) *LocalGovernanceBridge {
	return &LocalGovernanceBridge{
		LobbyID:     lobbyID,
		AgentID:     agentID,
		MaxSpendUSD: maxSpendUSD,
		HasSpendCap: enforceCap,
		receipts:    []DecisionReceipt{},
		refusals:    []RefusalRecord{},
	}
}

func (b *LocalGovernanceBridge) recordRefusal(action, resource, code, reason string) RefusalRecord {
	rec := RefusalRecord{
		AgentID:    b.AgentID,
		Action:     action,
		Resource:   resource,
		ReasonCode: code,
		Reason:     reason,
		RecordedAt: time.Now().UTC().Format(time.RFC3339Nano),
	}
	b.refusals = append(b.refusals, rec)
	return rec
}

// EnforceSpendCap checks and records spend against MaxSpendUSD fail-closed.
func (b *LocalGovernanceBridge) EnforceSpendCap(amountUSD float64, resource string) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if math.IsNaN(amountUSD) || math.IsInf(amountUSD, 0) || amountUSD < 0 {
		b.recordRefusal("spend", resource, "POLICY_DENIED", "Negative or non-finite spend amount rejected.")
		return errors.New("POLICY_DENIED")
	}
	if b.HasSpendCap && (b.spentUSD+amountUSD) > b.MaxSpendUSD+1e-9 {
		b.recordRefusal("spend", resource, "SPEND_CAP_EXCEEDED", fmt.Sprintf("Spend %.2f exceeds cap %.2f", b.spentUSD+amountUSD, b.MaxSpendUSD))
		return errors.New("SPEND_CAP_EXCEEDED")
	}
	b.spentUSD += amountUSD
	return nil
}

// GuardMutatingTool requires a verified DecisionReceipt bound to canonical termsDigest and a configured trust anchor.
// Fails closed with NO_TRUSTED_SIGNERS_CONFIGURED when no TrustedPublicKeys or ConcordiumVerifier is configured
// (unless AllowUntrustedSelfSigned is explicitly set to true for local testing).
func (b *LocalGovernanceBridge) GuardMutatingTool(action, resource string, req TermsDigestRequest, receipt *DecisionReceipt) (string, error) {
	termsDigest, err := ComputeTermsDigest(req)
	if err != nil {
		return "", err
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if receipt == nil {
		b.recordRefusal(action, resource, "APPROVAL_REQUIRED", "Mutating tool requires cryptographic DecisionReceipt.")
		return termsDigest, errors.New("APPROVAL_REQUIRED")
	}

	if receipt.Signer.Scheme == "concordium-account" {
		if b.ConcordiumVerifier == nil {
			b.recordRefusal(action, resource, "NO_TRUSTED_SIGNERS_CONFIGURED", "ConcordiumVerifier must be configured to verify concordium-account receipts on-chain.")
			return termsDigest, errors.New("NO_TRUSTED_SIGNERS_CONFIGURED")
		}
		if len(b.TrustedConcordiumAccounts) > 0 {
			allowed := false
			for _, acct := range b.TrustedConcordiumAccounts {
				if strings.TrimSpace(acct) == strings.TrimSpace(receipt.Signer.ID) {
					allowed = true
					break
				}
			}
			if !allowed {
				b.recordRefusal(action, resource, "UNTRUSTED_RECEIPT_SIGNER", "Concordium signer account is not in TrustedConcordiumAccounts.")
				return termsDigest, errors.New("UNTRUSTED_RECEIPT_SIGNER")
			}
		}
		if err := b.ConcordiumVerifier(*receipt, termsDigest); err != nil {
			b.recordRefusal(action, resource, "INVALID_DECISION_RECEIPT", err.Error())
			return termsDigest, err
		}
	} else if len(b.TrustedPublicKeys) > 0 {
		if err := VerifyDecisionReceiptEd25519WithTrustedKeys(*receipt, termsDigest, b.TrustedPublicKeys); err != nil {
			code := "INVALID_DECISION_RECEIPT"
			if err.Error() == "UNTRUSTED_RECEIPT_SIGNER" || err.Error() == "NO_TRUSTED_SIGNERS_CONFIGURED" {
				code = err.Error()
			}
			b.recordRefusal(action, resource, code, err.Error())
			return termsDigest, err
		}
	} else if b.AllowUntrustedSelfSigned {
		if err := verifyDecisionReceiptEd25519Internal(*receipt, termsDigest, nil, false); err != nil {
			b.recordRefusal(action, resource, "INVALID_DECISION_RECEIPT", err.Error())
			return termsDigest, err
		}
	} else {
		b.recordRefusal(action, resource, "NO_TRUSTED_SIGNERS_CONFIGURED", "Configure TrustedPublicKeys or TrustedConcordiumAccounts + ConcordiumVerifier before approving mutating tools.")
		return termsDigest, errors.New("NO_TRUSTED_SIGNERS_CONFIGURED")
	}

	if receipt.Payload.Decision != "approved" {
		b.recordRefusal(action, resource, "DECISION_DENIED", "DecisionReceipt decision was not approved.")
		return termsDigest, errors.New("DECISION_DENIED")
	}
	b.receipts = append(b.receipts, *receipt)
	return termsDigest, nil
}

// ExportOfflineAuditBundle exports a deterministic SHA-256-fingerprinted audit bundle.
func (b *LocalGovernanceBridge) ExportOfflineAuditBundle() (OfflineAuditBundle, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	body := map[string]any{
		"schema":      "agent-os-go-audit/v1",
		"lobbyId":     b.LobbyID,
		"agentId":     b.AgentID,
		"generatedAt": time.Now().UTC().Format(time.RFC3339Nano),
		"receipts":    b.receipts,
		"refusals":    b.refusals,
	}
	canon, err := CanonicalJSON(body)
	if err != nil {
		return OfflineAuditBundle{}, err
	}
	return OfflineAuditBundle{
		Schema:       "agent-os-go-audit/v1",
		LobbyID:      b.LobbyID,
		AgentID:      b.AgentID,
		GeneratedAt:  body["generatedAt"].(string),
		Receipts:     append([]DecisionReceipt(nil), b.receipts...),
		Refusals:     append([]RefusalRecord(nil), b.refusals...),
		BundleSHA256: sha256Hex(canon),
	}, nil
}

// HttpGovernanceClient connects a Go agent to a local Panel or hosted Lobby server.
type HttpGovernanceClient struct {
	BaseURL string
	Client  *http.Client
}

func NewHttpGovernanceClient(baseURL string) *HttpGovernanceClient {
	return &HttpGovernanceClient{
		BaseURL: strings.TrimRight(baseURL, "/"),
		Client:  &http.Client{Timeout: 10 * time.Second},
	}
}

func (c *HttpGovernanceClient) GetHealth() (map[string]any, int, error) {
	resp, err := c.Client.Get(c.BaseURL + "/health")
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, resp.StatusCode, err
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, resp.StatusCode, err
	}
	return out, resp.StatusCode, nil
}
