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

func TestDeliveryRecordV11CrossOrgVectors(t *testing.T) {
	path := filepath.Join("..", "..", "..", "spec", "conformance", "delivery-record-v1.1.json")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read delivery-record-v1.1.json: %v", err)
	}
	var doc struct {
		SchemaVersion string `json:"schemaVersion"`
		Vectors       []struct {
			ID                       string          `json:"id"`
			TrustedPublicKeys        []string        `json:"trustedPublicKeys"`
			Now                      string          `json:"now"`
			MaxCheckAgeSeconds       float64         `json:"maxCheckAgeSeconds"`
			ReproducedArtifactSha256 string          `json:"reproducedArtifactSha256"`
			Envelope                 json.RawMessage `json:"envelope"`
			RawJSON                  string          `json:"rawJson"`
			Expected                 struct {
				OverallAcceptable   bool                 `json:"overall_acceptable"`
				Verdicts            DeliveryFourVerdicts `json:"verdicts"`
				RequiredReasonCodes []string             `json:"required_reason_codes"`
			} `json:"expected"`
		} `json:"vectors"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("unmarshal delivery-record-v1.1.json: %v", err)
	}
	if len(doc.Vectors) < 20 {
		t.Fatalf("expected at least 20 v1.1 vectors, got %d", len(doc.Vectors))
	}
	// Append the generated fleet record without replacing the golden vectors.
	if extra := os.Getenv("AGENT_OS_FLEET_VECTOR"); extra != "" {
		raw, err := os.ReadFile(extra)
		if err != nil {
			t.Fatal(err)
		}
		golden := doc.Vectors
		doc.Vectors = nil
		if err := json.Unmarshal(raw, &doc); err != nil || len(doc.Vectors) != 2 {
			t.Fatal("expected full and redacted fleet vectors", err)
		}
		doc.Vectors = append(golden, doc.Vectors...)
	}
	for _, v := range doc.Vectors {
		nowT, err := time.Parse(time.RFC3339, v.Now)
		if err != nil {
			t.Fatalf("%s: invalid now timestamp %s: %v", v.ID, v.Now, err)
		}
		input := v.Envelope
		if v.RawJSON != "" {
			input = []byte(v.RawJSON)
		}
		got := VerifyDeliveryRecordCrossOrgJSON(input, CrossOrgDeliveryVerifyOptions{
			TrustedPublicKeys:        v.TrustedPublicKeys,
			Now:                      nowT,
			MaxCheckAgeSeconds:       v.MaxCheckAgeSeconds,
			ReproducedArtifactSha256: v.ReproducedArtifactSha256,
		})
		if got.OverallAcceptable != v.Expected.OverallAcceptable {
			t.Errorf("%s: overall_acceptable got %v, want %v (codes=%v)", v.ID, got.OverallAcceptable, v.Expected.OverallAcceptable, got.ReasonCodes)
		}
		if got.Verdicts != v.Expected.Verdicts {
			t.Errorf("%s: verdicts got %+v, want %+v (codes=%v)", v.ID, got.Verdicts, v.Expected.Verdicts, got.ReasonCodes)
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
			ExpectRaceWinners            int   `json:"expectRaceWinners"`
			ExpectRaceBudgetExceeded     int   `json:"expectRaceBudgetExceeded"`
			ExpectFinalCommittedMicroUsd int64 `json:"expectFinalCommittedMicroUsd"`
			Steps []struct {
				Op          string
				OperationID string
				MicroUsd    int64
				ExpectOk    bool
				ExpectCode  string
			} `json:"steps"`
		} `json:"budgetTraces"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("unmarshal traces: %v", err)
	}
	if !doc.ModelProofDoesNotReplaceRuntimeChecks {
		t.Fatalf("expected modelProofDoesNotReplaceRuntimeChecks=true")
	}
	if len(doc.BudgetTraces) != 3 {
		t.Fatal("expected all three budget traces")
	}
	for _, trace := range doc.BudgetTraces {
		l, err := NewGovernBudgetLedger(float64(trace.CapMicroUsd)/1e6, "shared")
		if err != nil {
			t.Fatal(err)
		}
		start := make(chan struct{})
		out := make(chan error, len(trace.Steps))
		races := 0
		for _, step := range trace.Steps {
			switch step.Op {
			case "reserve":
				err = l.ReserveOperation(step.OperationID, step.MicroUsd)
			case "race_reserve":
				races++
				go func(id string, amount int64) {
					<-start
					out <- l.ReserveOperation(id, amount)
				}(step.OperationID, step.MicroUsd)
				continue
			default:
				err = l.ResolveOperation(step.OperationID, step.Op)
			}
			if (err == nil) != step.ExpectOk || (err != nil && err.Error() != step.ExpectCode) {
				t.Fatalf("%s %s: %v", trace.ID, step.Op, err)
			}
		}
		close(start)
		wins, losses := 0, 0
		for i := 0; i < races; i++ {
			if err := <-out; err == nil {
				wins++
			} else if err.Error() == "budget_exceeded" {
				losses++
			} else {
				t.Fatal(err)
			}
		}
		if wins != trace.ExpectRaceWinners || losses != trace.ExpectRaceBudgetExceeded ||
			l.spentMicros+l.heldMicros != trace.ExpectFinalCommittedMicroUsd {
			t.Fatalf("%s: wrong race or balance", trace.ID)
		}
	}
}
