// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

package agentosbridgepq

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

type v12VectorFile struct {
	Schema  string      `json:"schema"`
	Vectors []v12Vector `json:"vectors"`
}

type v12Vector struct {
	ID                string          `json:"id"`
	Kind              string          `json:"kind"`
	ExpectValid       bool            `json:"expectValid"`
	ExpectedErrorCode string          `json:"expectedErrorCode"`
	Input             json.RawMessage `json:"input"`
}

type receiptVectorInput struct {
	Receipt struct {
		PayloadDigest string                 `json:"payload_digest"`
		PqCosignature *PqCosignatureEnvelope `json:"pq_cosignature"`
	} `json:"receipt"`
	RequirePq          bool     `json:"requirePq"`
	TrustedPqKeyHashes []string `json:"trustedPqKeyHashes"`
}

type artifactVectorInput struct {
	ArtifactDigest     string                 `json:"artifactDigest"`
	DomainPrefix       string                 `json:"domainPrefix"`
	Envelope           *PqCosignatureEnvelope `json:"envelope"`
	RequirePq          bool                   `json:"requirePq"`
	TrustedPqKeyHashes []string               `json:"trustedPqKeyHashes"`
}

func TestOpenProtocolV12GoldenVectors(t *testing.T) {
	vecPath := filepath.Join("..", "..", "..", "spec", "v1.2", "vectors", "conformance-vectors-v1.2.json")
	raw, err := os.ReadFile(vecPath)
	if err != nil {
		t.Fatalf("read v1.2 vectors: %v", err)
	}
	var file v12VectorFile
	if err := json.Unmarshal(raw, &file); err != nil {
		t.Fatalf("parse v1.2 vectors: %v", err)
	}
	if file.Schema != "agent-os-conformance-vectors/v1.2" {
		t.Fatalf("unexpected schema: %s", file.Schema)
	}

	verifiedCount := 0
	for _, v := range file.Vectors {
		switch v.Kind {
		case "hybrid-decision-receipt":
			var in receiptVectorInput
			if err := json.Unmarshal(v.Input, &in); err != nil {
				t.Fatalf("vector %s decode failed: %v", v.ID, err)
			}
			res := VerifyPqCosignatureEnvelope(
				in.Receipt.PayloadDigest,
				PqCosigDomainPrefix,
				in.Receipt.PqCosignature,
				VerifyPqOptions{
					RequirePq:          in.RequirePq,
					TrustedPqKeyHashes: in.TrustedPqKeyHashes,
				},
			)
			if res.Valid != v.ExpectValid {
				t.Fatalf("vector %s: got valid=%v (code=%s, reason=%s), want %v", v.ID, res.Valid, res.Code, res.Reason, v.ExpectValid)
			}
			if !v.ExpectValid && v.ExpectedErrorCode != "" && res.Code != v.ExpectedErrorCode {
				t.Fatalf("vector %s: got code=%s, want %s", v.ID, res.Code, v.ExpectedErrorCode)
			}
			verifiedCount++
		case "pq-artifact-cosignature":
			var in artifactVectorInput
			if err := json.Unmarshal(v.Input, &in); err != nil {
				t.Fatalf("vector %s decode failed: %v", v.ID, err)
			}
			res := VerifyPqCosignatureEnvelope(
				in.ArtifactDigest,
				in.DomainPrefix,
				in.Envelope,
				VerifyPqOptions{
					RequirePq:          in.RequirePq,
					TrustedPqKeyHashes: in.TrustedPqKeyHashes,
				},
			)
			if res.Valid != v.ExpectValid {
				t.Fatalf("vector %s: got valid=%v (code=%s, reason=%s), want %v", v.ID, res.Valid, res.Code, res.Reason, v.ExpectValid)
			}
			if !v.ExpectValid && v.ExpectedErrorCode != "" && res.Code != v.ExpectedErrorCode {
				t.Fatalf("vector %s: got code=%s, want %s", v.ID, res.Code, v.ExpectedErrorCode)
			}
			verifiedCount++
		}
	}

	if verifiedCount < 8 {
		t.Fatalf("expected at least 8 PQ signature vectors verified, got %d", verifiedCount)
	}
}

func TestMLKEM768RoundTrip(t *testing.T) {
	if err := MLKEM768RoundTripSelfTest(); err != nil {
		t.Fatalf("ML-KEM-768 round-trip failed: %v", err)
	}
}
