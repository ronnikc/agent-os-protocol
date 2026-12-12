// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

// Package agentosbridgepq provides optional NIST FIPS-203 (ML-KEM-768),
// FIPS-204 (ML-DSA-65), and FIPS-205 (SLH-DSA-SHA2-128s) verification for
// Agent OS Open Protocol v1.2, keeping the core agentosbridge module zero-dependency.
package agentosbridgepq

import (
	"bytes"
	"crypto/mlkem"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"

	"github.com/cloudflare/circl/sign/mldsa/mldsa65"
	"github.com/cloudflare/circl/sign/slhdsa"
)

const (
	PqCosigDomainPrefix      = "agent-os-pq-cosig-v1:"
	PqDelegationDomainPrefix = "agent-os-pq-delegation-v1:"
	PqPackDomainPrefix       = "agent-os-pq-pack-v1:"
	PqAuditDomainPrefix      = "agent-os-pq-audit-v1:"
	PqIdHandoffDomainPrefix  = "agent-os-pq-id-handoff-v1:"

	CodePqDowngradeRejected    = "PQ_DOWNGRADE_REJECTED"
	CodePqDigestBindingMismatch = "PQ_DIGEST_BINDING_MISMATCH"
	CodeUntrustedPqSigner      = "UNTRUSTED_PQ_SIGNER"
	CodePqCosignatureInvalid   = "PQ_COSIGNATURE_INVALID"
)

// PqCosignatureEnvelope matches Open Protocol v1.2 spec/v1.2/schemas/hybrid-pq-cosignature.schema.json.
type PqCosignatureEnvelope struct {
	Algorithm              string `json:"algorithm"`
	NistFips               string `json:"nistFips"`
	DomainPrefix           string `json:"domainPrefix"`
	ClassicalPayloadDigest string `json:"classicalPayloadDigest"`
	PublicKeyBase64Url     string `json:"publicKeyBase64Url"`
	SignatureBase64Url     string `json:"signatureBase64Url"`
	SignedAt               string `json:"signedAt"`
}

type VerifyPqOptions struct {
	RequirePq          bool
	TrustedPqKeyHashes []string
}

type VerifyPqResult struct {
	Valid          bool
	HasPq          bool
	PqVerified     bool
	PqAlgorithm    string
	PqNistFips     string
	PqKeySha256    string
	Code           string
	Reason         string
}

// ComputePqPublicKeySha256 returns the lowercase SHA-256 hex digest of raw PQ public key bytes.
func ComputePqPublicKeySha256(rawPubKey []byte) string {
	sum := sha256.Sum256(rawPubKey)
	return hex.EncodeToString(sum[:])
}

// ComputePqSigningBytes returns canonical domain-separated UTF-8 bytes signed by FIPS-204/205.
func ComputePqSigningBytes(domainPrefix, artifactDigest string) []byte {
	return []byte(domainPrefix + strings.ToLower(strings.TrimSpace(artifactDigest)))
}

// VerifyMLDSA65 verifies a NIST FIPS-204 ML-DSA-65 signature (empty context) via cloudflare/circl.
func VerifyMLDSA65(rawPubKey, message, signature []byte) bool {
	if len(rawPubKey) != mldsa65.PublicKeySize || len(signature) != mldsa65.SignatureSize {
		return false
	}
	var pk mldsa65.PublicKey
	if err := pk.UnmarshalBinary(rawPubKey); err != nil {
		return false
	}
	return mldsa65.Verify(&pk, message, nil, signature)
}

// VerifySLHDSASHA2128s verifies a NIST FIPS-205 SLH-DSA-SHA2-128s signature (empty context) via cloudflare/circl.
func VerifySLHDSASHA2128s(rawPubKey, message, signature []byte) bool {
	pk := slhdsa.PublicKey{ID: slhdsa.SHA2_128s}
	if err := pk.UnmarshalBinary(rawPubKey); err != nil {
		return false
	}
	return slhdsa.Verify(&pk, slhdsa.NewMessage(message), signature, nil)
}

// VerifyPqCosignatureEnvelope performs fail-closed Open Protocol v1.2 PQ co-signature verification.
func VerifyPqCosignatureEnvelope(
	expectedDigest string,
	expectedDomainPrefix string,
	env *PqCosignatureEnvelope,
	opts VerifyPqOptions,
) VerifyPqResult {
	if env == nil {
		if opts.RequirePq {
			return VerifyPqResult{
				Valid:  false,
				HasPq:  false,
				Code:   CodePqDowngradeRejected,
				Reason: "Hybrid PQ co-signature required by policy but absent.",
			}
		}
		return VerifyPqResult{Valid: true, HasPq: false}
	}

	if env.DomainPrefix != expectedDomainPrefix {
		return VerifyPqResult{
			Valid:       false,
			HasPq:       true,
			PqAlgorithm: env.Algorithm,
			PqNistFips:  env.NistFips,
			Code:        CodePqCosignatureInvalid,
			Reason:      fmt.Sprintf("unexpected domainPrefix %q (expected %q)", env.DomainPrefix, expectedDomainPrefix),
		}
	}

	normExpected := strings.ToLower(strings.TrimSpace(expectedDigest))
	if strings.ToLower(strings.TrimSpace(env.ClassicalPayloadDigest)) != normExpected {
		return VerifyPqResult{
			Valid:       false,
			HasPq:       true,
			PqAlgorithm: env.Algorithm,
			PqNistFips:  env.NistFips,
			Code:        CodePqDigestBindingMismatch,
			Reason:      "classicalPayloadDigest does not match artifact digest",
		}
	}

	pubBytes, err := base64.RawURLEncoding.DecodeString(env.PublicKeyBase64Url)
	if err != nil || len(pubBytes) == 0 {
		return VerifyPqResult{
			Valid:       false,
			HasPq:       true,
			PqAlgorithm: env.Algorithm,
			PqNistFips:  env.NistFips,
			Code:        CodePqCosignatureInvalid,
			Reason:      "invalid base64url publicKeyBase64Url",
		}
	}
	sigBytes, err := base64.RawURLEncoding.DecodeString(env.SignatureBase64Url)
	if err != nil || len(sigBytes) == 0 {
		return VerifyPqResult{
			Valid:       false,
			HasPq:       true,
			PqAlgorithm: env.Algorithm,
			PqNistFips:  env.NistFips,
			Code:        CodePqCosignatureInvalid,
			Reason:      "invalid base64url signatureBase64Url",
		}
	}

	keyHash := ComputePqPublicKeySha256(pubBytes)
	if len(opts.TrustedPqKeyHashes) > 0 {
		matched := false
		for _, allowed := range opts.TrustedPqKeyHashes {
			if strings.EqualFold(strings.TrimSpace(allowed), keyHash) {
				matched = true
				break
			}
		}
		if !matched {
			return VerifyPqResult{
				Valid:       false,
				HasPq:       true,
				PqAlgorithm: env.Algorithm,
				PqNistFips:  env.NistFips,
				PqKeySha256: keyHash,
				Code:        CodeUntrustedPqSigner,
				Reason:      "PQ public key hash is not in TrustedPqKeyHashes",
			}
		}
	}

	signingBytes := ComputePqSigningBytes(expectedDomainPrefix, normExpected)
	var ok bool
	switch env.Algorithm {
	case "ML-DSA-65":
		if env.NistFips != "FIPS-204" {
			return VerifyPqResult{Valid: false, HasPq: true, Code: CodePqCosignatureInvalid, Reason: "expected FIPS-204 for ML-DSA-65"}
		}
		ok = VerifyMLDSA65(pubBytes, signingBytes, sigBytes)
	case "SLH-DSA-SHA2-128s":
		if env.NistFips != "FIPS-205" {
			return VerifyPqResult{Valid: false, HasPq: true, Code: CodePqCosignatureInvalid, Reason: "expected FIPS-205 for SLH-DSA-SHA2-128s"}
		}
		ok = VerifySLHDSASHA2128s(pubBytes, signingBytes, sigBytes)
	default:
		return VerifyPqResult{
			Valid:       false,
			HasPq:       true,
			PqAlgorithm: env.Algorithm,
			Code:        CodePqCosignatureInvalid,
			Reason:      fmt.Sprintf("unsupported PQ algorithm %q", env.Algorithm),
		}
	}

	if !ok {
		return VerifyPqResult{
			Valid:       false,
			HasPq:       true,
			PqAlgorithm: env.Algorithm,
			PqNistFips:  env.NistFips,
			PqKeySha256: keyHash,
			Code:        CodePqCosignatureInvalid,
			Reason:      "FIPS-204/205 signature verification failed",
		}
	}

	return VerifyPqResult{
		Valid:       true,
		HasPq:       true,
		PqVerified:  true,
		PqAlgorithm: env.Algorithm,
		PqNistFips:  env.NistFips,
		PqKeySha256: keyHash,
	}
}

// MLKEM768RoundTripSelfTest exercises Go standard library crypto/mlkem (NIST FIPS-203 ML-KEM-768).
func MLKEM768RoundTripSelfTest() error {
	dk, err := mlkem.GenerateKey768()
	if err != nil {
		return err
	}
	ek, err := mlkem.NewEncapsulationKey768(dk.EncapsulationKey().Bytes())
	if err != nil {
		return err
	}
	ssEnc, ct := ek.Encapsulate()
	ssDec, err := dk.Decapsulate(ct)
	if err != nil {
		return err
	}
	if !bytes.Equal(ssEnc, ssDec) {
		return errors.New("ML-KEM-768 shared secrets did not match")
	}
	return nil
}
