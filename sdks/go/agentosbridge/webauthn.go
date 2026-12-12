// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

package agentosbridge

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"encoding/pem"
	"errors"
)

// WebAuthnFido2Receipt represents an Open Protocol v2.0 hardware FIDO2 / Passkey DecisionReceipt.
type WebAuthnFido2Receipt struct {
	PayloadDigest string `json:"payload_digest"`
	Signer        struct {
		Scheme       string `json:"scheme"`
		PublicKeyPem string `json:"publicKeyPem"`
		RpID         string `json:"rpId"`
	} `json:"signer"`
	Assertion struct {
		AuthenticatorDataBase64Url string `json:"authenticatorDataBase64Url"`
		ClientDataJsonBase64Url    string `json:"clientDataJsonBase64Url"`
		SignatureBase64Url         string `json:"signatureBase64Url"`
	} `json:"assertion"`
}

// VerifyWebAuthnFido2Receipt verifies a W3C WebAuthn / FIDO2 ES256 hardware receipt offline (zero external deps).
func VerifyWebAuthnFido2Receipt(receipt WebAuthnFido2Receipt, expectedRpID string, requireUV bool, previousSignCount uint32) (uint32, error) {
	if receipt.Signer.Scheme != "webauthn-fido2-es256" {
		return 0, errors.New("WEBAUTHN_SIGNATURE_INVALID")
	}
	authData, err := base64.RawURLEncoding.DecodeString(receipt.Assertion.AuthenticatorDataBase64Url)
	if err != nil || len(authData) < 37 {
		return 0, errors.New("WEBAUTHN_SIGNATURE_INVALID")
	}
	expectedRpHash := sha256.Sum256([]byte(expectedRpID))
	if !bytes.Equal(authData[:32], expectedRpHash[:]) {
		return 0, errors.New("WEBAUTHN_RP_ID_MISMATCH")
	}
	flags := authData[32]
	if (flags & 0x01) == 0 {
		return 0, errors.New("WEBAUTHN_UP_REQUIRED")
	}
	if requireUV && (flags&0x04) == 0 {
		return 0, errors.New("WEBAUTHN_UV_REQUIRED")
	}
	signCount := binary.BigEndian.Uint32(authData[33:37])
	if previousSignCount > 0 && signCount <= previousSignCount {
		return signCount, errors.New("WEBAUTHN_SIGN_COUNT_ROLLBACK")
	}

	clientDataRaw, err := base64.RawURLEncoding.DecodeString(receipt.Assertion.ClientDataJsonBase64Url)
	if err != nil {
		return signCount, errors.New("WEBAUTHN_SIGNATURE_INVALID")
	}
	var clientData struct {
		Type      string `json:"type"`
		Challenge string `json:"challenge"`
	}
	if err := json.Unmarshal(clientDataRaw, &clientData); err != nil || clientData.Type != "webauthn.get" {
		return signCount, errors.New("WEBAUTHN_CHALLENGE_MISMATCH")
	}
	wantChallengeHash := sha256.Sum256([]byte(receipt.PayloadDigest))
	wantChallenge := base64.RawURLEncoding.EncodeToString(wantChallengeHash[:])
	if clientData.Challenge != wantChallenge {
		return signCount, errors.New("WEBAUTHN_CHALLENGE_MISMATCH")
	}

	block, _ := pem.Decode([]byte(receipt.Signer.PublicKeyPem))
	if block == nil {
		return signCount, errors.New("WEBAUTHN_SIGNATURE_INVALID")
	}
	pubAny, err := x509.ParsePKIXPublicKey(block.Bytes)
	if err != nil {
		return signCount, errors.New("WEBAUTHN_SIGNATURE_INVALID")
	}
	pubKey, ok := pubAny.(*ecdsa.PublicKey)
	if !ok {
		return signCount, errors.New("WEBAUTHN_SIGNATURE_INVALID")
	}

	clientDataHash := sha256.Sum256(clientDataRaw)
	signedInput := append(append([]byte{}, authData...), clientDataHash[:]...)
	digest := sha256.Sum256(signedInput)
	sigBytes, err := base64.RawURLEncoding.DecodeString(receipt.Assertion.SignatureBase64Url)
	if err != nil || !ecdsa.VerifyASN1(pubKey, digest[:], sigBytes) {
		return signCount, errors.New("WEBAUTHN_SIGNATURE_INVALID")
	}
	return signCount, nil
}
