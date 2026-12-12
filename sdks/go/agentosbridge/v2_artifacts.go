// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

package agentosbridge

import (
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"strings"
	"time"
)

const (
	AgentPassportV2DomainPrefix      = "agent-os-passport-v2:"
	ExecutionAttestationDomainPrefix = "agent-os-execution-attestation-v1:"
)

func parseEd25519SpkiPem(pemText string) (ed25519.PublicKey, error) {
	block, _ := pem.Decode([]byte(strings.TrimSpace(pemText)))
	if block == nil {
		return nil, errors.New("INVALID_PUBLIC_KEY_PEM")
	}
	pub, err := x509.ParsePKIXPublicKey(block.Bytes)
	if err != nil {
		return nil, errors.New("INVALID_PUBLIC_KEY_SPKI")
	}
	edPub, ok := pub.(ed25519.PublicKey)
	if !ok {
		return nil, errors.New("NOT_ED25519_PUBLIC_KEY")
	}
	return edPub, nil
}

func decodeBase64UrlRawOrPadded(raw string) ([]byte, error) {
	s := strings.TrimSpace(raw)
	if b, err := base64.RawURLEncoding.DecodeString(s); err == nil {
		return b, nil
	}
	return base64.URLEncoding.DecodeString(s)
}

func pemPinned(pemText string, trusted []string) bool {
	norm := strings.TrimSpace(pemText)
	for _, t := range trusted {
		if strings.TrimSpace(t) == norm {
			return true
		}
	}
	return false
}

// VerifyAgentPassportV2JSON verifies an Open Protocol v2.0 `agent-os-passport/v2`
// JSON document fail-closed against `trustedIssuerPems` (never accepts unpinned keys).
func VerifyAgentPassportV2JSON(rawJSON []byte, trustedIssuerPems []string, now time.Time) (string, error) {
	if len(trustedIssuerPems) == 0 {
		return "", errors.New("NO_TRUSTED_SIGNERS_CONFIGURED")
	}
	var doc map[string]any
	dec := json.NewDecoder(strings.NewReader(string(rawJSON)))
	dec.UseNumber()
	if err := dec.Decode(&doc); err != nil {
		return "", errors.New("INVALID_PASSPORT_JSON")
	}
	payload, ok := doc["payload"].(map[string]any)
	if !ok {
		return "", errors.New("PASSPORT_PAYLOAD_MISSING")
	}
	if schema, _ := payload["schema"].(string); schema != "agent-os-passport/v2" {
		return "", errors.New("UNSUPPORTED_PASSPORT_SCHEMA")
	}
	if expStr, _ := payload["expiresAt"].(string); expStr != "" {
		exp, err := time.Parse(time.RFC3339, expStr)
		if err != nil || !now.Before(exp) {
			return "", errors.New("PASSPORT_EXPIRED")
		}
	}

	canon, err := CanonicalJSON(payload)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256([]byte(AgentPassportV2DomainPrefix + canon))
	recomputedDigest := hex.EncodeToString(sum[:])

	claimedDigest, _ := doc["passportDigest"].(string)
	if !strings.EqualFold(strings.TrimSpace(claimedDigest), recomputedDigest) {
		return "", errors.New("PASSPORT_DIGEST_MISMATCH")
	}

	issuerPem, _ := doc["issuerPublicKeyPem"].(string)
	if !pemPinned(issuerPem, trustedIssuerPems) {
		return "", errors.New("PASSPORT_UNTRUSTED_ISSUER")
	}
	pub, err := parseEd25519SpkiPem(issuerPem)
	if err != nil {
		return "", err
	}

	sigStr, _ := doc["signatureBase64Url"].(string)
	sigBytes, err := decodeBase64UrlRawOrPadded(sigStr)
	if err != nil || len(sigBytes) != ed25519.SignatureSize {
		return "", errors.New("PASSPORT_SIGNATURE_INVALID")
	}
	signingBytes := []byte(AgentPassportV2DomainPrefix + recomputedDigest)
	if !ed25519.Verify(pub, signingBytes, sigBytes) {
		return "", errors.New("PASSPORT_SIGNATURE_INVALID")
	}
	return recomputedDigest, nil
}

// VerifyExecutionAttestationV12JSON verifies an Open Protocol v1.2/v2.0
// `agent-os-execution-attestation/v1.2` JSON document fail-closed against `trustedSignerPems`.
func VerifyExecutionAttestationV12JSON(rawJSON []byte, trustedSignerPems []string) (string, error) {
	if len(trustedSignerPems) == 0 {
		return "", errors.New("NO_TRUSTED_SIGNERS_CONFIGURED")
	}
	var doc map[string]any
	dec := json.NewDecoder(strings.NewReader(string(rawJSON)))
	dec.UseNumber()
	if err := dec.Decode(&doc); err != nil {
		return "", errors.New("INVALID_ATTESTATION_JSON")
	}
	payload, ok := doc["payload"].(map[string]any)
	if !ok {
		return "", errors.New("ATTESTATION_PAYLOAD_MISSING")
	}
	if schema, _ := payload["schema"].(string); schema != "agent-os-execution-attestation/v1.2" {
		return "", errors.New("UNSUPPORTED_ATTESTATION_SCHEMA")
	}

	canon, err := CanonicalJSON(payload)
	if err != nil {
		return "", err
	}
	signingInput := ExecutionAttestationDomainPrefix + canon
	sum := sha256.Sum256([]byte(signingInput))
	recomputedDigest := hex.EncodeToString(sum[:])

	claimedDigest, _ := doc["payload_digest"].(string)
	if !strings.EqualFold(strings.TrimSpace(claimedDigest), recomputedDigest) {
		return "", errors.New("ATTESTATION_DIGEST_MISMATCH")
	}

	signer, ok := doc["signer"].(map[string]any)
	if !ok {
		return "", errors.New("ATTESTATION_SIGNER_MISSING")
	}
	if scheme, _ := signer["scheme"].(string); scheme != "ed25519" {
		return "", errors.New("UNSUPPORTED_ATTESTATION_SCHEME")
	}
	pubPem, _ := signer["public_key"].(string)
	if !pemPinned(pubPem, trustedSignerPems) {
		return "", errors.New("ATTESTATION_UNTRUSTED_SIGNER")
	}
	pub, err := parseEd25519SpkiPem(pubPem)
	if err != nil {
		return "", err
	}

	sigStr, _ := doc["signature"].(string)
	sigBytes, err := decodeBase64UrlRawOrPadded(sigStr)
	if err != nil || len(sigBytes) != ed25519.SignatureSize {
		return "", errors.New("ATTESTATION_SIGNATURE_INVALID")
	}
	if !ed25519.Verify(pub, []byte(signingInput), sigBytes) {
		return "", errors.New("ATTESTATION_SIGNATURE_INVALID")
	}
	return recomputedDigest, nil
}
