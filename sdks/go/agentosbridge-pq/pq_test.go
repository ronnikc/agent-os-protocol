// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

package agentosbridgepq

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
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

func TestFZDLv2HistoricalMLDSA65Verification(t *testing.T) {
	fzdlDir := filepath.Join("..", "..", "..", "spec", "conformance", "evidence", "fzdl-v2-2026-12-22")
	manifestRaw, err := os.ReadFile(filepath.Join(fzdlDir, "manifest.json"))
	if err != nil {
		t.Fatalf("read FZDL manifest: %v", err)
	}
	pqRaw, err := os.ReadFile(filepath.Join(fzdlDir, "pq.json"))
	if err != nil {
		t.Fatalf("read FZDL pq.json: %v", err)
	}

	var manifest struct {
		HistoricalContinuityPin struct {
			ExpectedPublicKeySHA256 string `json:"expectedPublicKeySha256"`
		} `json:"historicalContinuityPin"`
		ExpectedAnchors struct {
			LeafAndRootSHA256         string `json:"leafAndRootSha256"`
			OnChainPqCommitmentSHA256 string `json:"onChainPqCommitmentSha256"`
			MlDsa65DomainPrefix       string `json:"mlDsa65DomainPrefix"`
		} `json:"expectedAnchors"`
	}
	if err := json.Unmarshal(manifestRaw, &manifest); err != nil {
		t.Fatalf("parse FZDL manifest: %v", err)
	}

	var pqDoc struct {
		Kind          string                `json:"kind"`
		Root          string                `json:"root"`
		PqCosignature PqCosignatureEnvelope `json:"pq_cosignature"`
		OnChain       struct {
			Pq string `json:"pq"`
		} `json:"on_chain"`
	}
	if err := json.Unmarshal(pqRaw, &pqDoc); err != nil {
		t.Fatalf("parse FZDL pq.json: %v", err)
	}

	opts := VerifyPqOptions{
		RequirePq:          true,
		TrustedPqKeyHashes: []string{manifest.HistoricalContinuityPin.ExpectedPublicKeySHA256},
	}
	res := VerifyPqCosignatureEnvelope(
		manifest.ExpectedAnchors.LeafAndRootSHA256,
		manifest.ExpectedAnchors.MlDsa65DomainPrefix,
		&pqDoc.PqCosignature,
		opts,
	)
	if !res.Valid || !res.PqVerified || res.PqKeySha256 != manifest.HistoricalContinuityPin.ExpectedPublicKeySHA256 {
		t.Fatalf("FZDL v2 ML-DSA-65 cryptographic verification failed: %+v", res)
	}

	// Verify on-chain pq commitment = SHA-256(root || sig)
	rootBytes, err := hex.DecodeString(pqDoc.Root)
	if err != nil {
		t.Fatalf("decode root: %v", err)
	}
	sigBytes, err := base64.RawURLEncoding.DecodeString(pqDoc.PqCosignature.SignatureBase64Url)
	if err != nil {
		t.Fatalf("decode sig: %v", err)
	}
	sum := sha256.Sum256(append(rootBytes, sigBytes...))
	if hex.EncodeToString(sum[:]) != manifest.ExpectedAnchors.OnChainPqCommitmentSHA256 {
		t.Fatalf("on-chain pq commitment mismatch")
	}

	// Negative controls: tampered signature, wrong key hash, wrong domain prefix, downgrade
	badSigBytes := append([]byte{}, sigBytes...)
	badSigBytes[0] ^= 0x01
	badSigEnv := pqDoc.PqCosignature
	badSigEnv.SignatureBase64Url = base64.RawURLEncoding.EncodeToString(badSigBytes)
	if r := VerifyPqCosignatureEnvelope(pqDoc.Root, manifest.ExpectedAnchors.MlDsa65DomainPrefix, &badSigEnv, opts); r.Valid || r.Code != CodePqCosignatureInvalid {
		t.Fatalf("tampered ML-DSA-65 signature must fail with %s, got %+v", CodePqCosignatureInvalid, r)
	}
	if r := VerifyPqCosignatureEnvelope(pqDoc.Root, manifest.ExpectedAnchors.MlDsa65DomainPrefix, &pqDoc.PqCosignature, VerifyPqOptions{
		RequirePq:          true,
		TrustedPqKeyHashes: []string{strings.Repeat("ff", 32)},
	}); r.Valid || r.Code != CodeUntrustedPqSigner {
		t.Fatalf("untrusted PQ signer must fail with %s, got %+v", CodeUntrustedPqSigner, r)
	}
	badDomEnv := pqDoc.PqCosignature
	badDomEnv.DomainPrefix = PqCosigDomainPrefix
	if r := VerifyPqCosignatureEnvelope(pqDoc.Root, manifest.ExpectedAnchors.MlDsa65DomainPrefix, &badDomEnv, opts); r.Valid || r.Code != CodePqCosignatureInvalid {
		t.Fatalf("wrong domainPrefix must fail with %s, got %+v", CodePqCosignatureInvalid, r)
	}
	if r := VerifyPqCosignatureEnvelope(pqDoc.Root, manifest.ExpectedAnchors.MlDsa65DomainPrefix, nil, opts); r.Valid || r.Code != CodePqDowngradeRejected {
		t.Fatalf("missing PQ cosignature must fail with %s, got %+v", CodePqDowngradeRejected, r)
	}
}
