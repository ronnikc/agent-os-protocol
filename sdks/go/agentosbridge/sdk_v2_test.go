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
