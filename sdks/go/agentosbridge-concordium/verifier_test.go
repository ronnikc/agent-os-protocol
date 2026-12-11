// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

package agentosbridgeconcordium

import (
	"context"
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"testing"

	v2 "github.com/Concordium/concordium-go-sdk/v2"
	"github.com/Concordium/concordium-go-sdk/v2/pb"
	"github.com/ronnikc/agent-os-protocol/sdks/go/agentosbridge"
)

func makeTestAccountAddress() v2.AccountAddress {
	var raw [32]byte
	for i := range raw {
		raw[i] = byte(i + 1)
	}
	return v2.AccountAddress{Value: raw}
}

func makeSignedConcordiumReceipt(t *testing.T, addr v2.AccountAddress, termsDigest string, decision string, sigs map[string]map[string]string) agentosbridge.DecisionReceipt {
	t.Helper()
	payload := agentosbridge.DecisionReceiptPayload{
		Version:     1,
		RequestID:   "req-ccd-go-1",
		LobbyID:     "lobby-ccd-go",
		Decision:    decision,
		AgentID:     "go-agent-ccd",
		TermsDigest: termsDigest,
		DecidedBy:   addr.ToBase58(),
		DecidedAt:   "2026-12-11T10:00:00Z",
	}
	pd, err := agentosbridge.ComputeReceiptPayloadDigest(payload)
	if err != nil {
		t.Fatalf("ComputeReceiptPayloadDigest: %v", err)
	}
	sigJSON, err := json.Marshal(sigs)
	if err != nil {
		t.Fatalf("marshal signature map: %v", err)
	}
	return agentosbridge.DecisionReceipt{
		Payload:       payload,
		PayloadDigest: pd,
		Signer: agentosbridge.DecisionReceiptSigner{
			Scheme: "concordium-account",
			ID:     addr.ToBase58(),
		},
		Signature: string(sigJSON),
	}
}

func TestVerifyAccountSignatureAndLocalGovernanceBridge(t *testing.T) {
	addr := makeTestAccountAddress()
	pub0, priv0, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatalf("GenerateKey 0: %v", err)
	}
	pub1, priv1, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatalf("GenerateKey 1: %v", err)
	}
	_, attackerPriv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatalf("GenerateKey attacker: %v", err)
	}

	accountInfo := &pb.AccountInfo{
		Address:   &pb.AccountAddress{Value: addr.Value[:]},
		Threshold: &pb.AccountThreshold{Value: 1},
		Creds: map[uint32]*pb.AccountCredential{
			0: {
				CredentialValues: &pb.AccountCredential_Normal{
					Normal: &pb.NormalCredentialValues{
						Keys: &pb.CredentialPublicKeys{
							Threshold: &pb.SignatureThreshold{Value: 2},
							Keys: map[uint32]*pb.AccountVerifyKey{
								0: {Key: &pb.AccountVerifyKey_Ed25519Key{Ed25519Key: pub0}},
								1: {Key: &pb.AccountVerifyKey_Ed25519Key{Ed25519Key: pub1}},
							},
						},
					},
				},
			},
		},
	}

	req := agentosbridge.TermsDigestRequest{
		Title:    "Transfer settlement",
		Category: "payment",
		Terms:    map[string]any{"asset": "EURR", "amount": "25.00"},
	}
	termsDigest, err := agentosbridge.ComputeTermsDigest(req)
	if err != nil {
		t.Fatalf("ComputeTermsDigest: %v", err)
	}

	// Build canonical receipt bytes and sign with both threshold=2 keys
	stub := makeSignedConcordiumReceipt(t, addr, termsDigest, "approved", map[string]map[string]string{})
	bytesToSign, err := agentosbridge.CanonicalReceiptBytes(stub.Payload)
	if err != nil {
		t.Fatalf("CanonicalReceiptBytes: %v", err)
	}
	sig0 := hex.EncodeToString(ed25519.Sign(priv0, bytesToSign))
	sig1 := hex.EncodeToString(ed25519.Sign(priv1, bytesToSign))
	attackerSig := hex.EncodeToString(ed25519.Sign(attackerPriv, bytesToSign))

	validReceipt := makeSignedConcordiumReceipt(t, addr, termsDigest, "approved", map[string]map[string]string{
		"0": {"0": sig0, "1": sig1},
	})

	// 1. Valid 2-of-2 credential signature passes through LocalGovernanceBridge in 1 line
	verifier := NewWithFetcher(func(ctx context.Context, got v2.AccountAddress) (*pb.AccountInfo, error) {
		if got != addr {
			t.Fatalf("unexpected account lookup: %s", got.ToBase58())
		}
		return accountInfo, nil
	})
	bridge := agentosbridge.NewLocalGovernanceBridge("lobby-ccd-go", "go-agent-ccd", 100.0, true)
	bridge.TrustedConcordiumAccounts = []string{addr.ToBase58()}
	bridge.ConcordiumVerifier = verifier.Verify

	if _, err := bridge.GuardMutatingTool("transfer", "x402://vendor", req, &validReceipt); err != nil {
		t.Fatalf("expected valid Concordium receipt to pass, got: %v", err)
	}

	// 2. Insufficient credential threshold (only 1 of 2 signatures) MUST fail closed
	underThreshold := makeSignedConcordiumReceipt(t, addr, termsDigest, "approved", map[string]map[string]string{
		"0": {"0": sig0},
	})
	if err := VerifyAccountSignature(underThreshold, accountInfo, termsDigest); err == nil {
		t.Fatalf("expected under-threshold signature to fail")
	}

	// 3. Forged key signature MUST fail closed
	forged := makeSignedConcordiumReceipt(t, addr, termsDigest, "approved", map[string]map[string]string{
		"0": {"0": sig0, "1": attackerSig},
	})
	if err := VerifyAccountSignature(forged, accountInfo, termsDigest); err == nil {
		t.Fatalf("expected forged signature to fail")
	}

	// 4. Unknown credential index MUST fail closed
	unknownCred := makeSignedConcordiumReceipt(t, addr, termsDigest, "approved", map[string]map[string]string{
		"9": {"0": sig0, "1": sig1},
	})
	if err := VerifyAccountSignature(unknownCred, accountInfo, termsDigest); err == nil {
		t.Fatalf("expected unknown credential index to fail")
	}

	// 5. Untrusted Concordium account MUST fail closed at LocalGovernanceBridge even with valid signature
	otherAddr := v2.AccountAddress{Value: [32]byte{9, 9, 9}}
	otherInfo := &pb.AccountInfo{
		Address:   &pb.AccountAddress{Value: otherAddr.Value[:]},
		Threshold: &pb.AccountThreshold{Value: 1},
		Creds:     accountInfo.Creds,
	}
	otherVerifier := NewWithFetcher(func(ctx context.Context, got v2.AccountAddress) (*pb.AccountInfo, error) {
		return otherInfo, nil
	})
	bridge.ConcordiumVerifier = otherVerifier.Verify
	otherReceipt := makeSignedConcordiumReceipt(t, otherAddr, termsDigest, "approved", map[string]map[string]string{
		"0": {"0": sig0, "1": sig1},
	})
	if _, err := bridge.GuardMutatingTool("transfer", "x402://vendor", req, &otherReceipt); err == nil || err.Error() != "UNTRUSTED_RECEIPT_SIGNER" {
		t.Fatalf("expected UNTRUSTED_RECEIPT_SIGNER for unpinned Concordium account, got: %v", err)
	}
}
