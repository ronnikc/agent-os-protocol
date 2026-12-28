// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

package agentosbridge

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

type sdkV2HandoffVectorFile struct {
	SchemaVersion string `json:"schemaVersion"`
	Vectors       []struct {
		ID       string              `json:"id"`
		Request  SdkV2HandoffRequest `json:"request"`
		Expected struct {
			Allowed              bool   `json:"allowed"`
			Code                 string `json:"code"`
			NegotiatedResumeMode string `json:"negotiatedResumeMode"`
		} `json:"expected"`
	} `json:"vectors"`
}

type deliveryVectorFile struct {
	SchemaVersion string `json:"schemaVersion"`
	Vectors       []struct {
		ID                       string          `json:"id"`
		TrustedPublicKeys        []string        `json:"trustedPublicKeys"`
		Now                      string          `json:"now"`
		MaxCheckAgeSeconds       float64         `json:"maxCheckAgeSeconds"`
		ReproducedArtifactSha256 string          `json:"reproducedArtifactSha256"`
		Envelope                 json.RawMessage `json:"envelope"`
		Expected                 struct {
			OverallAcceptable   bool                 `json:"overall_acceptable"`
			Verdicts            DeliveryFourVerdicts `json:"verdicts"`
			RequiredReasonCodes []string             `json:"required_reason_codes"`
		} `json:"expected"`
	} `json:"vectors"`
}

func TestSdkV2HandoffConformanceVectors(t *testing.T) {
	path := filepath.Join("..", "..", "..", "spec", "conformance", "sdk-v2-handoff-result-v1.json")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read sdk-v2-handoff-result-v1.json: %v", err)
	}
	var doc sdkV2HandoffVectorFile
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("unmarshal sdk-v2-handoff-result-v1.json: %v", err)
	}
	if doc.SchemaVersion != SdkV2HandoffResultSchema {
		t.Fatalf("schemaVersion mismatch: got %s", doc.SchemaVersion)
	}
	if len(doc.Vectors) < 10 {
		t.Fatalf("expected at least 10 handoff vectors, got %d", len(doc.Vectors))
	}
	for _, v := range doc.Vectors {
		got := EvaluateSdkV2Handoff(v.Request)
		if got.Allowed != v.Expected.Allowed || got.Code != v.Expected.Code || got.NegotiatedResumeMode != v.Expected.NegotiatedResumeMode {
			t.Errorf("%s: got (allowed=%v code=%s mode=%s), want (allowed=%v code=%s mode=%s)",
				v.ID, got.Allowed, got.Code, got.NegotiatedResumeMode,
				v.Expected.Allowed, v.Expected.Code, v.Expected.NegotiatedResumeMode)
		}
	}
}

func TestDeliveryRecordV1CrossOrgVectors(t *testing.T) {
	path := filepath.Join("..", "..", "..", "spec", "conformance", "delivery-record-v1.json")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read delivery-record-v1.json: %v", err)
	}
	var doc deliveryVectorFile
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("unmarshal delivery-record-v1.json: %v", err)
	}
	if len(doc.Vectors) < 10 {
		t.Fatalf("expected at least 10 delivery vectors, got %d", len(doc.Vectors))
	}
	for _, v := range doc.Vectors {
		nowT, err := time.Parse(time.RFC3339, v.Now)
		if err != nil {
			t.Fatalf("%s: invalid now timestamp %s: %v", v.ID, v.Now, err)
		}
		got := VerifyDeliveryRecordCrossOrgJSON(v.Envelope, CrossOrgDeliveryVerifyOptions{
			TrustedPublicKeys:        v.TrustedPublicKeys,
			Now:                      nowT,
			MaxCheckAgeSeconds:       v.MaxCheckAgeSeconds,
			ReproducedArtifactSha256: v.ReproducedArtifactSha256,
		})
		if got.OverallAcceptable != v.Expected.OverallAcceptable {
			t.Errorf("%s: overall_acceptable got %v, want %v (codes=%v)", v.ID, got.OverallAcceptable, v.Expected.OverallAcceptable, got.ReasonCodes)
		}
		if got.Verdicts != v.Expected.Verdicts {
			t.Errorf("%s: verdicts got %+v, want %+v", v.ID, got.Verdicts, v.Expected.Verdicts)
		}
		for _, wantCode := range v.Expected.RequiredReasonCodes {
			found := false
			for _, gotCode := range got.ReasonCodes {
				if gotCode == wantCode {
					found = true
					break
				}
			}
			if !found {
				t.Errorf("%s: missing required reason code %s (got %v)", v.ID, wantCode, got.ReasonCodes)
			}
		}
	}
}

func TestFormalKernelV11TracesReplayGo(t *testing.T) {
	path := filepath.Join("..", "..", "..", "spec", "formal", "policy-kernel-v1.1-traces.json")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read policy-kernel-v1.1-traces.json: %v", err)
	}
	var doc struct {
		ModelProofDoesNotReplaceRuntimeChecks bool `json:"modelProofDoesNotReplaceRuntimeChecks"`
		BudgetTraces                          []struct {
			ID                string `json:"id"`
			CapMicroUsd       int64  `json:"capMicroUsd"`
			ExpectRaceWinners int    `json:"expectRaceWinners"`
		} `json:"budgetTraces"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("unmarshal traces: %v", err)
	}
	if !doc.ModelProofDoesNotReplaceRuntimeChecks {
		t.Fatalf("expected modelProofDoesNotReplaceRuntimeChecks=true")
	}
	cap1 := 1.0
	ledger, err := NewGovernBudgetLedger(cap1, "shared")
	if err != nil {
		t.Fatalf("NewGovernBudgetLedger: %v", err)
	}
	w1 := GovernWithOptions("w1_call", GovernPolicy{AllowedTools: []string{"w1_call"}, MaxSpendUsd: &cap1}, func(s string) (string, error) {
		return s, nil
	}, GovernWrapperOptions{BudgetLedger: ledger})
	w2 := GovernWithOptions("w2_call", GovernPolicy{AllowedTools: []string{"w2_call"}, MaxSpendUsd: &cap1}, func(s string) (string, error) {
		return s, nil
	}, GovernWrapperOptions{BudgetLedger: ledger})

	if _, _, err := w1.Call("init", GovernCallOptions{SpendUsd: 0.50}); err != nil {
		t.Fatalf("initial $0.50 reserve failed: %v", err)
	}
	_, dec1, err1 := w1.Call("race1", GovernCallOptions{SpendUsd: 0.50})
	_, dec2, err2 := w2.Call("race2", GovernCallOptions{SpendUsd: 0.50})
	winners := 0
	if err1 == nil {
		winners++
	}
	if err2 == nil {
		winners++
	}
	if winners != 1 {
		t.Fatalf("expected strictly 1 winner on last $0.50 race, got %d (dec1=%+v dec2=%+v)", winners, dec1, dec2)
	}
	if dec2.Code != "SPEND_CAP_EXCEEDED" && dec1.Code != "SPEND_CAP_EXCEEDED" {
		t.Fatalf("expected SPEND_CAP_EXCEEDED on losing worker, got dec1=%s dec2=%s", dec1.Code, dec2.Code)
	}
}
