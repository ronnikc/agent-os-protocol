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

func TestOpenProtocolV2GoldenVectors(t *testing.T) {
	vecDir := filepath.Join("..", "..", "..", "spec", "v2", "vectors")
	now := time.Date(2026, 12, 12, 12, 0, 0, 0, time.UTC)

	// 1. Valid AgentPassport v2
	rawValidPass, err := os.ReadFile(filepath.Join(vecDir, "agent-passport-v2-valid.json"))
	if err != nil {
		t.Fatalf("read valid passport vector: %v", err)
	}
	var passVec struct {
		TrustedIssuerPublicKeyPem string          `json:"trustedIssuerPublicKeyPem"`
		Passport                  json.RawMessage `json:"passport"`
	}
	if err := json.Unmarshal(rawValidPass, &passVec); err != nil {
		t.Fatalf("unmarshal valid passport vector: %v", err)
	}
	digest, err := VerifyAgentPassportV2JSON(passVec.Passport, []string{passVec.TrustedIssuerPublicKeyPem}, now)
	if err != nil {
		t.Fatalf("expected valid AgentPassport v2, got error: %v", err)
	}
	if digest == "" {
		t.Fatalf("expected non-empty passport digest")
	}
	if _, err := VerifyAgentPassportV2JSON(passVec.Passport, nil, now); err == nil {
		t.Fatalf("expected NO_TRUSTED_SIGNERS_CONFIGURED when trustedIssuerPems is empty")
	}

	// 2. Tampered AgentPassport v2
	rawTamperedPass, err := os.ReadFile(filepath.Join(vecDir, "agent-passport-v2-tampered.json"))
	if err != nil {
		t.Fatalf("read tampered passport vector: %v", err)
	}
	var tamperedPassVec struct {
		TrustedIssuerPublicKeyPem string          `json:"trustedIssuerPublicKeyPem"`
		Passport                  json.RawMessage `json:"passport"`
	}
	if err := json.Unmarshal(rawTamperedPass, &tamperedPassVec); err != nil {
		t.Fatalf("unmarshal tampered passport vector: %v", err)
	}
	if _, err := VerifyAgentPassportV2JSON(tamperedPassVec.Passport, []string{tamperedPassVec.TrustedIssuerPublicKeyPem}, now); err == nil {
		t.Fatalf("expected tampered AgentPassport v2 to be rejected")
	}

	// 3. Valid ExecutionAttestation v1.2
	rawValidAtt, err := os.ReadFile(filepath.Join(vecDir, "execution-attestation-v1.2-valid.json"))
	if err != nil {
		t.Fatalf("read valid attestation vector: %v", err)
	}
	var attVec struct {
		TrustedPublicKeyPem string          `json:"trustedPublicKeyPem"`
		Attestation         json.RawMessage `json:"attestation"`
	}
	if err := json.Unmarshal(rawValidAtt, &attVec); err != nil {
		t.Fatalf("unmarshal valid attestation vector: %v", err)
	}
	if _, err := VerifyExecutionAttestationV12JSON(attVec.Attestation, []string{attVec.TrustedPublicKeyPem}); err != nil {
		t.Fatalf("expected valid ExecutionAttestation v1.2, got error: %v", err)
	}

	// 4. Tampered ExecutionAttestation v1.2
	rawTamperedAtt, err := os.ReadFile(filepath.Join(vecDir, "execution-attestation-v1.2-tampered.json"))
	if err != nil {
		t.Fatalf("read tampered attestation vector: %v", err)
	}
	var tamperedAttVec struct {
		TrustedPublicKeyPem string          `json:"trustedPublicKeyPem"`
		Attestation         json.RawMessage `json:"attestation"`
	}
	if err := json.Unmarshal(rawTamperedAtt, &tamperedAttVec); err != nil {
		t.Fatalf("unmarshal tampered attestation vector: %v", err)
	}
	if _, err := VerifyExecutionAttestationV12JSON(tamperedAttVec.Attestation, []string{tamperedAttVec.TrustedPublicKeyPem}); err == nil {
		t.Fatalf("expected tampered ExecutionAttestation v1.2 to be rejected")
	}
}
