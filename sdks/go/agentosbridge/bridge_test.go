// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

package agentosbridge

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"math"
	"os"
	"path/filepath"
	"testing"
	"time"
)

type conformanceFile struct {
	Schema  string              `json:"schema"`
	Vectors []conformanceVector `json:"vectors"`
}

type conformanceVector struct {
	ID          string          `json:"id"`
	Kind        string          `json:"kind"`
	ExpectValid bool            `json:"expectValid"`
	Input       json.RawMessage `json:"input"`
}

func decodeWithNumbers(raw []byte, target any) error {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	return dec.Decode(target)
}

func TestOpenProtocolV1ConformanceVectors(t *testing.T) {
	vectorsPath := filepath.Join("..", "..", "..", "spec", "v1", "vectors", "conformance-vectors-v1.json")
	raw, err := os.ReadFile(vectorsPath)
	if err != nil {
		t.Fatalf("failed reading conformance vectors: %v", err)
	}
	var cf conformanceFile
	if err := json.Unmarshal(raw, &cf); err != nil {
		t.Fatalf("failed parsing conformance vectors: %v", err)
	}

	checked := 0
	for _, v := range cf.Vectors {
		switch v.Kind {
		case "canonical-json":
			var inp map[string]any
			if err := decodeWithNumbers(v.Input, &inp); err != nil {
				t.Fatalf("%s: decode error: %v", v.ID, err)
			}
			got, err := CanonicalJSON(inp["value"])
			if err != nil {
				t.Fatalf("%s: CanonicalJSON error: %v", v.ID, err)
			}
			want, _ := inp["expectedCanonicalJson"].(string)
			actualValid := got == want
			if actualValid != v.ExpectValid {
				t.Fatalf("%s: expectValid=%v got=%v (canonical=%s want=%s)", v.ID, v.ExpectValid, actualValid, got, want)
			}
			checked++

		case "terms-digest":
			var inp struct {
				Request             TermsDigestRequest `json:"request"`
				ExpectedTermsDigest string             `json:"expectedTermsDigest"`
			}
			if err := decodeWithNumbers(v.Input, &inp); err != nil {
				t.Fatalf("%s: decode error: %v", v.ID, err)
			}
			got, err := ComputeTermsDigest(inp.Request)
			if err != nil {
				t.Fatalf("%s: ComputeTermsDigest error: %v", v.ID, err)
			}
			actualValid := got == inp.ExpectedTermsDigest
			if actualValid != v.ExpectValid {
				t.Fatalf("%s: expectValid=%v got=%v (digest=%s want=%s)", v.ID, v.ExpectValid, actualValid, got, inp.ExpectedTermsDigest)
			}
			checked++

		case "decision-receipt":
			var inp struct {
				Receipt             DecisionReceipt `json:"receipt"`
				ExpectedTermsDigest string          `json:"expectedTermsDigest"`
			}
			if err := json.Unmarshal(v.Input, &inp); err != nil {
				t.Fatalf("%s: decode error: %v", v.ID, err)
			}
			if inp.Receipt.Signer.Scheme != "ed25519" {
				continue
			}
			var trusted []string
			if inp.Receipt.Signer.PublicKey != "" {
				trusted = []string{inp.Receipt.Signer.PublicKey}
			}
			err := VerifyDecisionReceiptEd25519WithTrustedKeys(inp.Receipt, inp.ExpectedTermsDigest, trusted)
			actualValid := err == nil
			if actualValid != v.ExpectValid {
				t.Fatalf("%s: expectValid=%v got=%v (err=%v)", v.ID, v.ExpectValid, actualValid, err)
			}
			checked++
		}
	}

	if checked < 7 {
		t.Fatalf("expected at least 7 Go conformance vectors checked, got %d", checked)
	}
}

func TestLocalGovernanceBridgeFailClosedAndAudit(t *testing.T) {
	bridge := NewLocalGovernanceBridge("lobby-go", "go-agent-1", 10.0, true)

	if err := bridge.EnforceSpendCap(6.0, "x402://api"); err != nil {
		t.Fatalf("expected spend within cap to succeed: %v", err)
	}
	if err := bridge.EnforceSpendCap(5.0, "x402://api"); err == nil {
		t.Fatalf("expected spend over cap to fail closed")
	}

	req := TermsDigestRequest{
		Title:    "Delete staging cluster",
		Category: "deploy",
		Terms:    map[string]any{"env": "staging"},
	}
	if _, err := bridge.GuardMutatingTool("cluster.delete", "k8s://staging", req, nil); err == nil {
		t.Fatalf("expected missing receipt to fail closed with APPROVAL_REQUIRED")
	}

	bundle, err := bridge.ExportOfflineAuditBundle()
	if err != nil {
		t.Fatalf("ExportOfflineAuditBundle failed: %v", err)
	}
	if len(bundle.BundleSHA256) != 64 {
		t.Fatalf("expected 64-hex BundleSHA256, got %q", bundle.BundleSHA256)
	}
	if len(bundle.Refusals) != 2 {
		t.Fatalf("expected 2 refusal records, got %d", len(bundle.Refusals))
	}
}

func TestOpenProtocolV11ConformanceVectors(t *testing.T) {
	vectorsPath := filepath.Join("..", "..", "..", "spec", "v1.1", "vectors", "conformance-vectors-v1.1.json")
	raw, err := os.ReadFile(vectorsPath)
	if err != nil {
		t.Fatalf("failed reading v1.1 conformance vectors: %v", err)
	}
	var cf conformanceFile
	if err := json.Unmarshal(raw, &cf); err != nil {
		t.Fatalf("failed parsing v1.1 conformance vectors: %v", err)
	}

	checked := 0
	for _, v := range cf.Vectors {
		switch v.Kind {
		case "vop-close-match":
			var inp struct {
				Request             TermsDigestRequest `json:"request"`
				ExpectedTermsDigest string             `json:"expectedTermsDigest"`
			}
			if err := decodeWithNumbers(v.Input, &inp); err != nil {
				t.Fatalf("%s: decode error: %v", v.ID, err)
			}
			got, err := ComputeTermsDigest(inp.Request)
			if err != nil {
				t.Fatalf("%s: ComputeTermsDigest error: %v", v.ID, err)
			}
			if (got == inp.ExpectedTermsDigest) != v.ExpectValid {
				t.Fatalf("%s: expectValid=%v got=%v", v.ID, v.ExpectValid, got == inp.ExpectedTermsDigest)
			}
			checked++

		case "workload-identity":
			var inp struct {
				Artifact WorkloadIdentityContext `json:"artifact"`
			}
			if err := json.Unmarshal(v.Input, &inp); err != nil {
				t.Fatalf("%s: decode error: %v", v.ID, err)
			}
			err := VerifyWorkloadIdentity(inp.Artifact)
			if (err == nil) != v.ExpectValid {
				t.Fatalf("%s: expectValid=%v gotErr=%v", v.ID, v.ExpectValid, err)
			}
			checked++

		case "pq-cosignature":
			var inp struct {
				PayloadDigest string                `json:"payloadDigest"`
				Artifact      PqCosignatureEnvelope `json:"artifact"`
			}
			if err := json.Unmarshal(v.Input, &inp); err != nil {
				t.Fatalf("%s: decode error: %v", v.ID, err)
			}
			err := VerifyPqCosignatureEnvelope(inp.PayloadDigest, inp.Artifact, false)
			if (err == nil) != v.ExpectValid {
				t.Fatalf("%s: expectValid=%v gotErr=%v", v.ID, v.ExpectValid, err)
			}
			if v.ExpectValid {
				if err := VerifyPqCosignatureEnvelope(inp.PayloadDigest, inp.Artifact, true); err == nil || err.Error() != "PQ_VERIFIER_UNAVAILABLE" {
					t.Fatalf("%s: expected PQ_VERIFIER_UNAVAILABLE when crypto verifier required, got %v", v.ID, err)
				}
			}
			checked++
		}
	}

	if checked != 6 {
		t.Fatalf("expected 6 v1.1 conformance vectors checked, got %d", checked)
	}
}

func TestDelegationChainVerification(t *testing.T) {
	now := time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC)
	root := DelegationGrant{
		GrantID:            "grant-root",
		IssuerDID:          "did:ccd:mainnet:human-alice",
		DelegateDID:        "did:ccd:mainnet:boss-agent",
		RootHumanDID:       "did:ccd:mainnet:human-alice",
		Depth:              0,
		MaxDelegationDepth: 3,
		Actions:            []string{"read", "pay-x402", "audit"},
		Origins:            []string{"https://checkout.fizzl.eu", "https://api.acme.example"},
		MaxSpendUSD:        50.0,
		ExpiresAt:          "2026-12-10T18:00:00Z",
	}
	child := DelegationGrant{
		GrantID:            "grant-child",
		ParentGrantID:      "grant-root",
		IssuerDID:          "did:ccd:mainnet:boss-agent",
		DelegateDID:        "did:ccd:mainnet:commerce-agent",
		RootHumanDID:       "did:ccd:mainnet:human-alice",
		Depth:              1,
		MaxDelegationDepth: 3,
		Actions:            []string{"pay-x402"},
		Origins:            []string{"https://checkout.fizzl.eu"},
		MaxSpendUSD:        20.0,
		ExpiresAt:          "2026-12-10T15:00:00Z",
	}

	rootDid, err := VerifyDelegationChain([]DelegationGrant{root, child}, map[string]bool{}, now)
	if err != nil || rootDid != "did:ccd:mainnet:human-alice" {
		t.Fatalf("expected valid delegation chain, got rootDid=%q err=%v", rootDid, err)
	}

	// Attenuation violation (widened spend cap)
	widened := child
	widened.MaxSpendUSD = 75.0
	if _, err := VerifyDelegationChain([]DelegationGrant{root, widened}, map[string]bool{}, now); err == nil || err.Error() != "DELEGATION_ATTENUATION_VIOLATION" {
		t.Fatalf("expected DELEGATION_ATTENUATION_VIOLATION, got %v", err)
	}

	// Depth exceeded
	deep := child
	deep.Depth = 4
	if _, err := VerifyDelegationChain([]DelegationGrant{root, deep}, map[string]bool{}, now); err == nil || err.Error() != "DELEGATION_DEPTH_EXCEEDED" {
		t.Fatalf("expected DELEGATION_DEPTH_EXCEEDED, got %v", err)
	}

	// Cascading revocation
	if _, err := VerifyDelegationChain([]DelegationGrant{root, child}, map[string]bool{"grant-root": true}, now); err == nil || err.Error() != "DELEGATION_CHAIN_REVOKED" {
		t.Fatalf("expected DELEGATION_CHAIN_REVOKED, got %v", err)
	}

	// Non-finite NaN spend must fail closed
	nanGrant := child
	nanGrant.MaxSpendUSD = math.NaN()
	if _, err := VerifyDelegationChain([]DelegationGrant{root, nanGrant}, map[string]bool{}, now); err == nil || err.Error() != "DELEGATION_ATTENUATION_VIOLATION" {
		t.Fatalf("expected DELEGATION_ATTENUATION_VIOLATION on NaN spend, got %v", err)
	}
}

func TestSecurityHardeningRegressions(t *testing.T) {
	bridge := NewLocalGovernanceBridge("lobby-sec", "go-agent-sec", 10.0, true)

	// NaN and Inf spend must fail closed and must NOT poison spentUSD
	if err := bridge.EnforceSpendCap(math.NaN(), "x402://api"); err == nil || err.Error() != "POLICY_DENIED" {
		t.Fatalf("expected POLICY_DENIED on NaN spend, got %v", err)
	}
	if err := bridge.EnforceSpendCap(math.Inf(1), "x402://api"); err == nil || err.Error() != "POLICY_DENIED" {
		t.Fatalf("expected POLICY_DENIED on +Inf spend, got %v", err)
	}
	if err := bridge.EnforceSpendCap(15.0, "x402://api"); err == nil || err.Error() != "SPEND_CAP_EXCEEDED" {
		t.Fatalf("expected SPEND_CAP_EXCEEDED after NaN probe, got %v", err)
	}

	// Cryptographically valid "denied" DecisionReceipt MUST be rejected by GuardMutatingTool
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("keygen: %v", err)
	}
	der, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		t.Fatalf("marshal pkix: %v", err)
	}
	pubPEM := string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der}))

	req := TermsDigestRequest{
		Title:    "Delete production database",
		Category: "ops",
		Terms:    map[string]any{"db": "prod-primary"},
	}
	td, err := ComputeTermsDigest(req)
	if err != nil {
		t.Fatalf("terms digest: %v", err)
	}
	payload := DecisionReceiptPayload{
		Version:     1,
		RequestID:   "req-denied-1",
		LobbyID:     "lobby-sec",
		Decision:    "denied",
		AgentID:     "go-agent-sec",
		TermsDigest: td,
		DecidedBy:   "did:ccd:human:owner",
		DecidedAt:   "2026-12-11T12:00:00Z",
	}
	bytesToSign, err := CanonicalReceiptBytes(payload)
	if err != nil {
		t.Fatalf("canonical receipt bytes: %v", err)
	}
	pd, err := ComputeReceiptPayloadDigest(payload)
	if err != nil {
		t.Fatalf("payload digest: %v", err)
	}
	sig := base64.RawURLEncoding.EncodeToString(ed25519.Sign(priv, bytesToSign))
	deniedReceipt := DecisionReceipt{
		Payload:       payload,
		PayloadDigest: pd,
		Signer:        DecisionReceiptSigner{Scheme: "ed25519", ID: "did:ccd:human:owner", PublicKey: pubPEM},
		Signature:     sig,
	}
	// Without any trusted signers configured, GuardMutatingTool AND VerifyDecisionReceiptEd25519WithTrustedKeys MUST fail closed!
	if err := VerifyDecisionReceiptEd25519WithTrustedKeys(deniedReceipt, td, nil); err == nil || err.Error() != "NO_TRUSTED_SIGNERS_CONFIGURED" {
		t.Fatalf("expected NO_TRUSTED_SIGNERS_CONFIGURED when trustedPublicKeys is nil, got %v", err)
	}
	if _, err := bridge.GuardMutatingTool("db.delete", "db://prod", req, &deniedReceipt); err == nil || err.Error() != "NO_TRUSTED_SIGNERS_CONFIGURED" {
		t.Fatalf("expected NO_TRUSTED_SIGNERS_CONFIGURED before configuring trust anchor, got %v", err)
	}

	// Once trusted signer is configured, a cryptographically valid "denied" DecisionReceipt MUST still be rejected
	bridge.TrustedPublicKeys = []string{pubPEM}
	if _, err := bridge.GuardMutatingTool("db.delete", "db://prod", req, &deniedReceipt); err == nil || err.Error() != "DECISION_DENIED" {
		t.Fatalf("expected DECISION_DENIED for signed denied receipt, got %v", err)
	}

	// Untrusted signer must be rejected when TrustedPublicKeys is configured
	pubOther, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("keygen 2: %v", err)
	}
	derOther, _ := x509.MarshalPKIXPublicKey(pubOther)
	otherPEM := string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: derOther}))
	approvedPayload := payload
	approvedPayload.Decision = "approved"
	approvedBytes, _ := CanonicalReceiptBytes(approvedPayload)
	approvedPD, _ := ComputeReceiptPayloadDigest(approvedPayload)
	approvedReceipt := DecisionReceipt{
		Payload:       approvedPayload,
		PayloadDigest: approvedPD,
		Signer:        DecisionReceiptSigner{Scheme: "ed25519", ID: "did:ccd:human:owner", PublicKey: pubPEM},
		Signature:     base64.RawURLEncoding.EncodeToString(ed25519.Sign(priv, approvedBytes)),
	}
	bridge.TrustedPublicKeys = []string{otherPEM}
	if _, err := bridge.GuardMutatingTool("db.delete", "db://prod", req, &approvedReceipt); err == nil || err.Error() != "UNTRUSTED_RECEIPT_SIGNER" {
		t.Fatalf("expected UNTRUSTED_RECEIPT_SIGNER, got %v", err)
	}
	bridge.TrustedPublicKeys = []string{pubPEM}
	if _, err := bridge.GuardMutatingTool("db.delete", "db://prod", req, &approvedReceipt); err != nil {
		t.Fatalf("expected trusted approved receipt to pass, got %v", err)
	}

	// On-chain Concordium account root-of-trust verification
	ccdBridge := NewLocalGovernanceBridge("lobby-sec", "go-agent-sec", 10.0, true)
	ccdReceipt := DecisionReceipt{
		Payload:       approvedPayload,
		PayloadDigest: approvedPD,
		Signer:        DecisionReceiptSigner{Scheme: "concordium-account", ID: "3XSLuJcXg6xEua6iBPnWacc3iWh93yEDMCqX8FbE3RDSbEnT9P"},
		Signature:     `{"0":{"0":"deadbeef"}}`,
	}
	if _, err := ccdBridge.GuardMutatingTool("db.delete", "db://prod", req, &ccdReceipt); err == nil || err.Error() != "NO_TRUSTED_SIGNERS_CONFIGURED" {
		t.Fatalf("expected NO_TRUSTED_SIGNERS_CONFIGURED without ConcordiumVerifier, got %v", err)
	}
	ccdBridge.TrustedConcordiumAccounts = []string{"3XSLuJcXg6xEua6iBPnWacc3iWh93yEDMCqX8FbE3RDSbEnT9P"}
	ccdBridge.ConcordiumVerifier = func(r DecisionReceipt, expectedTD string) error {
		if r.Payload.TermsDigest != expectedTD {
			return errors.New("TERMS_DIGEST_MISMATCH")
		}
		return nil
	}
	if _, err := ccdBridge.GuardMutatingTool("db.delete", "db://prod", req, &ccdReceipt); err != nil {
		t.Fatalf("expected trusted concordium-account receipt to pass with ConcordiumVerifier, got %v", err)
	}
	ccdReceipt.Signer.ID = "4UntrustedAccountAddress"
	if _, err := ccdBridge.GuardMutatingTool("db.delete", "db://prod", req, &ccdReceipt); err == nil || err.Error() != "UNTRUSTED_RECEIPT_SIGNER" {
		t.Fatalf("expected UNTRUSTED_RECEIPT_SIGNER for untrusted Concordium account, got %v", err)
	}
}
