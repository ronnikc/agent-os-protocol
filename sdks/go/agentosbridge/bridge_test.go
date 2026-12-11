// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

package agentosbridge

import (
	"bytes"
	"encoding/json"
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
			err := VerifyDecisionReceiptEd25519(inp.Receipt, inp.ExpectedTermsDigest)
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
}
