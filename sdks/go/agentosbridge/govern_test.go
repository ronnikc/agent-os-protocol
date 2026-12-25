// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

package agentosbridge

import (
	"crypto/ed25519"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"math"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type governVectorFile struct {
	SchemaVersion     string `json:"schemaVersion"`
	MediationBoundary string `json:"mediationBoundary"`
	Vectors           []struct {
		ID         string                 `json:"id"`
		Policy     GovernPolicy           `json:"policy"`
		Invocation GovernPolicyInvocation `json:"invocation"`
		Expected   struct {
			Allowed          bool   `json:"allowed"`
			Code             string `json:"code"`
			RequiresApproval bool   `json:"requiresApproval"`
		} `json:"expected"`
	} `json:"vectors"`
}

func makeSignedReceipt(t *testing.T, priv ed25519.PrivateKey, pubPEM, lobbyID, decision, termsDigest, decidedAt string) DecisionReceipt {
	t.Helper()
	payload := DecisionReceiptPayload{
		Version:     1,
		RequestID:   "req-go-1",
		LobbyID:     lobbyID,
		Decision:    decision,
		AgentID:     "go-agent",
		TermsDigest: termsDigest,
		DecidedBy:   "did:ccd:human:owner",
		DecidedAt:   decidedAt,
	}
	rawBytes, err := CanonicalReceiptBytes(payload)
	if err != nil {
		t.Fatalf("CanonicalReceiptBytes: %v", err)
	}
	pd, err := ComputeReceiptPayloadDigest(payload)
	if err != nil {
		t.Fatalf("ComputeReceiptPayloadDigest: %v", err)
	}
	sig := ed25519.Sign(priv, rawBytes)
	return DecisionReceipt{
		Payload:       payload,
		PayloadDigest: pd,
		Signer: DecisionReceiptSigner{
			Scheme:    "ed25519",
			ID:        "did:ccd:human:owner",
			PublicKey: pubPEM,
		},
		Signature: hex.EncodeToString(sig),
	}
}

func testEd25519KeyPair(t *testing.T, seedByte byte) (ed25519.PrivateKey, string) {
	t.Helper()
	seed := make([]byte, ed25519.SeedSize)
	for i := range seed {
		seed[i] = seedByte
	}
	priv := ed25519.NewKeyFromSeed(seed)
	pub := priv.Public().(ed25519.PublicKey)
	der, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		t.Fatalf("MarshalPKIXPublicKey: %v", err)
	}
	pemText := string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der}))
	return priv, pemText
}

func TestGovernPolicyConformanceVectors(t *testing.T) {
	path := filepath.Join("..", "..", "..", "spec", "conformance", "govern-policy-v1.json")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read govern-policy-v1.json: %v", err)
	}
	var doc governVectorFile
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("unmarshal govern-policy-v1.json: %v", err)
	}
	if doc.MediationBoundary != GovernMediationBoundary {
		t.Fatalf("mediation boundary mismatch")
	}
	if len(doc.Vectors) < 20 {
		t.Fatalf("expected at least 20 golden vectors, got %d", len(doc.Vectors))
	}
	for _, v := range doc.Vectors {
		got := EvaluateGovernPolicy(v.Policy, v.Invocation)
		if got.Allowed != v.Expected.Allowed || got.Code != v.Expected.Code || got.RequiresApproval != v.Expected.RequiresApproval {
			t.Errorf("%s: got (allowed=%v code=%s reqApproval=%v), want (allowed=%v code=%s reqApproval=%v)",
				v.ID, got.Allowed, got.Code, got.RequiresApproval,
				v.Expected.Allowed, v.Expected.Code, v.Expected.RequiresApproval)
		}
	}
	// Explicit NaN/Inf fail-closed checks
	nanVal := math.NaN()
	if got := EvaluateGovernPolicy(GovernPolicy{MaxSpendUsd: &nanVal}, GovernPolicyInvocation{Tool: "t"}); got.Code != "INVALID_POLICY" {
		t.Fatalf("expected INVALID_POLICY for NaN cap, got %+v", got)
	}
	cap10 := 10.0
	if got := EvaluateGovernPolicy(GovernPolicy{MaxSpendUsd: &cap10}, GovernPolicyInvocation{Tool: "t", CumulativeSpendUsd: math.Inf(1)}); got.Code != "INVALID_SPEND_AMOUNT" {
		t.Fatalf("expected INVALID_SPEND_AMOUNT for +Inf cumulative spend, got %+v", got)
	}
}

func TestTwoLineDropInPolicyMutationAndRevoke(t *testing.T) {
	calls := 0
	allowedTools := []string{"read_file"}
	deniedPrefixes := []string{".env", "~/.ssh"}
	zero := 0.0
	pol := GovernPolicy{
		DefaultEffect:          "deny",
		MaxSpendUsd:            &zero,
		AllowedTools:           allowedTools,
		DeniedResourcePrefixes: deniedPrefixes,
	}
	safeRead := Govern("read_file", pol, func(path string) (string, error) {
		calls++
		return "ok:" + path, nil
	})
	// Mutate caller's slices/pointer after construction — must have ZERO effect!
	allowedTools[0] = "*"
	deniedPrefixes[0] = "ignored"
	zero = 9999.0

	out, dec, err := safeRead.Call("src/main.go", GovernCallOptions{Resource: "workspace:src/main.go"})
	if err != nil || !dec.Allowed || out != "ok:src/main.go" {
		t.Fatalf("expected allowed call, got out=%q dec=%+v err=%v", out, dec, err)
	}
	_, decDeny, errDeny := safeRead.Call(".env", GovernCallOptions{Resource: ".env"})
	if errDeny == nil || decDeny.Code != "RESOURCE_DENIED" {
		t.Fatalf("expected RESOURCE_DENIED despite mutation, got dec=%+v err=%v", decDeny, errDeny)
	}
	_, decSpend, errSpend := safeRead.Call("src/main.go", GovernCallOptions{Resource: "workspace:src/main.go", SpendUsd: 0.01})
	if errSpend == nil || decSpend.Code != "SPEND_CAP_EXCEEDED" {
		t.Fatalf("expected SPEND_CAP_EXCEEDED despite mutation, got dec=%+v err=%v", decSpend, errSpend)
	}
	safeRead.Revoke()
	_, decKill, errKill := safeRead.Call("src/main.go", GovernCallOptions{Resource: "workspace:src/main.go"})
	if errKill == nil || decKill.Code != "KILL_SWITCH_ACTIVE" {
		t.Fatalf("expected KILL_SWITCH_ACTIVE after Revoke, got dec=%+v err=%v", decKill, errKill)
	}
	if calls != 1 {
		t.Fatalf("expected underlying fn called exactly once, got %d", calls)
	}
}

func TestConcurrentSpendAtomicReservationNeverExceedsCap(t *testing.T) {
	ledger, err := NewGovernBudgetLedger(1.0, "shared")
	if err != nil {
		t.Fatalf("NewGovernBudgetLedger: %v", err)
	}
	var executed atomic.Int32
	cap1 := 1.0
	toolA := GovernWithOptions("pay_a", GovernPolicy{AllowedTools: []string{"pay_a"}, MaxSpendUsd: &cap1}, func(i int) (int, error) {
		executed.Add(1)
		time.Sleep(5 * time.Millisecond)
		return i, nil
	}, GovernWrapperOptions{BudgetLedger: ledger})
	toolB := GovernWithOptions("pay_b", GovernPolicy{AllowedTools: []string{"pay_b"}, MaxSpendUsd: &cap1}, func(i int) (int, error) {
		executed.Add(1)
		time.Sleep(5 * time.Millisecond)
		return i, nil
	}, GovernWrapperOptions{BudgetLedger: ledger})

	var wg sync.WaitGroup
	var okCount atomic.Int32
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			var errCall error
			if idx%2 == 0 {
				_, _, errCall = toolA.Call(idx, GovernCallOptions{SpendUsd: 0.30})
			} else {
				_, _, errCall = toolB.Call(idx, GovernCallOptions{SpendUsd: 0.30})
			}
			if errCall == nil {
				okCount.Add(1)
			}
		}(i)
	}
	wg.Wait()
	if okCount.Load() != 3 || executed.Load() != 3 {
		t.Fatalf("expected exactly 3 concurrent calls allowed under $1.00 cap ($0.30 each), got ok=%d executed=%d spent=%.4f", okCount.Load(), executed.Load(), ledger.SpentUsd())
	}
}

func TestSignedReceiptVerificationReplayExpiryAndUntrusted(t *testing.T) {
	privGood, pubGood := testEd25519KeyPair(t, 7)
	privBad, pubBad := testEd25519KeyPair(t, 9)
	now := time.Date(2026, 12, 25, 10, 0, 0, 0, time.UTC)

	calls := 0
	zero := 0.0
	safePush := GovernWithOptions("git.push", GovernPolicy{
		AllowedTools:          []string{"git.push"},
		ApprovalRequiredTools: []string{"git.push"},
		MaxSpendUsd:           &zero,
	}, func(branch string) (string, error) {
		calls++
		return "pushed:" + branch, nil
	}, GovernWrapperOptions{
		ScopeID:           "ws-alpha",
		TrustedPublicKeys: []string{pubGood},
		NowFn:             func() time.Time { return now },
	})

	td, err := ComputeTermsDigest(TermsDigestRequest{
		Title:    "Invoke git.push",
		Category: "govern_tool",
		Terms:    map[string]any{"scopeId": "ws-alpha", "tool": "git.push", "resource": "repo:feat", "spendUsd": 0.0, "args": "feat"},
	})
	if err != nil {
		t.Fatalf("ComputeTermsDigest: %v", err)
	}

	// 1. Untrusted signer fails closed
	badRec := makeSignedReceipt(t, privBad, pubBad, "ws-alpha", "approved", td, now.Format(time.RFC3339))
	if _, dec, err := safePush.Call("feat", GovernCallOptions{Resource: "repo:feat", DecisionReceipt: &badRec}); err == nil || dec.Code != "UNTRUSTED_RECEIPT_SIGNER" {
		t.Fatalf("expected UNTRUSTED_RECEIPT_SIGNER, got dec=%+v err=%v", dec, err)
	}
	// 2. Expired receipt fails closed
	oldRec := makeSignedReceipt(t, privGood, pubGood, "ws-alpha", "approved", td, now.Add(-10*time.Minute).Format(time.RFC3339))
	if _, dec, err := safePush.Call("feat", GovernCallOptions{Resource: "repo:feat", DecisionReceipt: &oldRec}); err == nil || dec.Code != "RECEIPT_EXPIRED" {
		t.Fatalf("expected RECEIPT_EXPIRED, got dec=%+v err=%v", dec, err)
	}
	// 3. Valid signed receipt succeeds once
	goodRec := makeSignedReceipt(t, privGood, pubGood, "ws-alpha", "approved", td, now.Format(time.RFC3339))
	out, dec, err := safePush.Call("feat", GovernCallOptions{Resource: "repo:feat", DecisionReceipt: &goodRec})
	if err != nil || !dec.Allowed || dec.Code != "ALLOWED_WITH_RECEIPT" || out != "pushed:feat" {
		t.Fatalf("expected ALLOWED_WITH_RECEIPT, got out=%q dec=%+v err=%v", out, dec, err)
	}
	// 4. Replay of same signed receipt fails closed!
	if _, decRep, errRep := safePush.Call("feat", GovernCallOptions{Resource: "repo:feat", DecisionReceipt: &goodRec}); errRep == nil || decRep.Code != "RECEIPT_REPLAYED" {
		t.Fatalf("expected RECEIPT_REPLAYED, got dec=%+v err=%v", decRep, errRep)
	}
	if calls != 1 {
		t.Fatalf("expected underlying fn called strictly once, got %d", calls)
	}
}

func TestWaveCSalamiSlicingLargeCapNoPanicAndGV01Priority(t *testing.T) {
	// Sub-micro-USD positive spend MUST NOT round to 0 and bypass $0 cap
	zero := 0.0
	decSalami := EvaluateGovernPolicy(GovernPolicy{AllowedTools: []string{"pay_x402"}, MaxSpendUsd: &zero}, GovernPolicyInvocation{
		Tool:     "pay_x402",
		SpendUsd: 0.0000004,
	})
	if decSalami.Allowed || decSalami.Code != "SPEND_CAP_EXCEEDED" {
		t.Fatalf("expected sub-micro-USD spend blocked with SPEND_CAP_EXCEEDED, got %+v", decSalami)
	}

	// Huge finite cap 1e15 MUST NOT panic with nil ledger in GovernWithOptions/Call/Revoke/SpentUsd
	huge := 1e15
	hugeTool := GovernWithOptions("pay_x402", GovernPolicy{AllowedTools: []string{"pay_x402"}, MaxSpendUsd: &huge}, func(x int) (int, error) {
		return x, nil
	}, GovernWrapperOptions{})
	if _, decHuge, errHuge := hugeTool.Call(1, GovernCallOptions{SpendUsd: 0}); errHuge == nil || decHuge.Code != "INVALID_POLICY" {
		t.Fatalf("expected INVALID_POLICY for huge cap without panic, got dec=%+v err=%v", decHuge, errHuge)
	}
	_ = hugeTool.SpentUsd()
	hugeTool.Revoke()

	// NaN spend MUST return INVALID_SPEND_AMOUNT (not INVALID_INVOCATION from ComputeTermsDigest)
	cap10 := 10.0
	tNan := Govern("pay_x402", GovernPolicy{AllowedTools: []string{"pay_x402"}, MaxSpendUsd: &cap10}, func(x int) (int, error) { return x, nil })
	if _, decNan, errNan := tNan.Call(1, GovernCallOptions{SpendUsd: math.NaN()}); errNan == nil || decNan.Code != "INVALID_SPEND_AMOUNT" {
		t.Fatalf("expected INVALID_SPEND_AMOUNT for NaN spend, got dec=%+v err=%v", decNan, errNan)
	}

	// GV-01: revoked handle MUST return KILL_SWITCH_ACTIVE before receipt verification / HTTP
	revokedTool := GovernWithOptions("git.push", GovernPolicy{
		AllowedTools:          []string{"git.push"},
		ApprovalRequiredTools: []string{"git.push"},
	}, func(s string) (string, error) { return s, nil }, GovernWrapperOptions{
		ApprovalServerURL: "http://127.0.0.1:1",
	})
	revokedTool.Revoke()
	if _, decKill, errKill := revokedTool.Call("main", GovernCallOptions{DecisionReceipt: &DecisionReceipt{}}); errKill == nil || decKill.Code != "KILL_SWITCH_ACTIVE" {
		t.Fatalf("expected KILL_SWITCH_ACTIVE before receipt/HTTP checks, got dec=%+v err=%v", decKill, errKill)
	}
}
