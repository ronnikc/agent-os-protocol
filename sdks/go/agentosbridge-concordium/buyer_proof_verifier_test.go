// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

package agentosbridgeconcordium

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

type stubBuyerProofFetcher struct {
	creds map[string][]BuyerProofCredentialSnapshot
	cis8  map[string]*BuyerProofCis8Binding
}

func (s *stubBuyerProofFetcher) FetchAccountCredentials(_ context.Context, _, accountAddress string) ([]BuyerProofCredentialSnapshot, error) {
	return s.creds[accountAddress], nil
}

func (s *stubBuyerProofFetcher) FetchCis8Binding(_ context.Context, _, publicKeyHex string) (*BuyerProofCis8Binding, error) {
	return s.cis8[publicKeyHex], nil
}

func TestBuyerProofFixedChallengeVectors(t *testing.T) {
	const (
		expectedV1 = "76d655feba3d50015bc4df00e3fdf6b010b2ab25d6d3528a7592fd8c444a5a2c"
		expectedV2 = "9856d5040622f0c7db8610e4e8a396bebebdde6f440ee494df5ec1ebd533192b"
	)

	v1, err := ComputeBuyerProofChallengeV1("mainnet", "4FmiTW2L4RvCsSVTjFAavYvrgnPLGNj43eiwPYmbhNqtAcMbWW")
	if err != nil {
		t.Fatalf("v1 challenge failed: %v", err)
	}
	if v1 != expectedV1 {
		t.Fatalf("v1 challenge mismatch: got %s want %s", v1, expectedV1)
	}

	v2, err := ComputeBuyerProofChallengeV2("mainnet", "https://api.example.com", "eip155:8453", "0x857b06519e91e3a54538791bdbb0e22373e36b66")
	if err != nil {
		t.Fatalf("v2 challenge failed: %v", err)
	}
	if v2 != expectedV2 {
		t.Fatalf("v2 challenge mismatch: got %s want %s", v2, expectedV2)
	}
}

func TestSharedX402PR4767ChallengeFixtures(t *testing.T) {
	fixturePath := filepath.Join("..", "..", "..", "spec", "conformance", "x402-buyer-requirements-4767-vectors.json")
	raw, err := os.ReadFile(fixturePath)
	if err != nil {
		t.Fatalf("failed to read shared x402#4767 fixture pack %s: %v", fixturePath, err)
	}
	var pack struct {
		Challenges []struct {
			ID          string `json:"id"`
			Version     int    `json:"version"`
			ExpectedHex string `json:"expectedHex"`
			Input       struct {
				Network string `json:"network"`
				Account string `json:"account"`
				Origin  string `json:"origin"`
				Payer   *struct {
					Network string `json:"network"`
					Address string `json:"address"`
				} `json:"payer"`
			} `json:"input"`
		} `json:"challenges"`
	}
	if err := json.Unmarshal(raw, &pack); err != nil {
		t.Fatalf("failed to parse shared x402#4767 fixture pack: %v", err)
	}
	if len(pack.Challenges) < 4 {
		t.Fatalf("expected >= 4 challenge vectors in shared fixture pack, got %d", len(pack.Challenges))
	}
	for _, vec := range pack.Challenges {
		t.Run(vec.ID, func(t *testing.T) {
			var got string
			var err error
			if vec.Version == 1 {
				got, err = ComputeBuyerProofChallengeV1(vec.Input.Network, vec.Input.Account)
			} else if vec.Version == 2 && vec.Input.Payer != nil {
				got, err = ComputeBuyerProofChallengeV2(vec.Input.Network, vec.Input.Origin, vec.Input.Payer.Network, vec.Input.Payer.Address)
			} else {
				t.Fatalf("unexpected fixture vector version=%d", vec.Version)
			}
			if err != nil {
				t.Fatalf("challenge computation failed for %s: %v", vec.ID, err)
			}
			if got != vec.ExpectedHex {
				t.Fatalf("challenge mismatch for %s: got %s want %s", vec.ID, got, vec.ExpectedHex)
			}
		})
	}
}

func TestVerifyBuyerProofOnChainFailClosedAndSuccess(t *testing.T) {
	const acct = "4FmiTW2L4RvCsSVTjFAavYvrgnPLGNj43eiwPYmbhNqtAcMbWW"
	v1Challenge, _ := ComputeBuyerProofChallengeV1("mainnet", acct)
	env := BuyerProofEnvelope{
		Version:             1,
		Network:             "mainnet",
		Account:             acct,
		CredID:              "cred-01",
		PresentationContext: v1Challenge,
	}

	// 1. Fails closed when verifier callbacks are nil
	res := VerifyBuyerProofOnChain(context.Background(), env, []uint32{0, 1}, nil, nil)
	if res.Valid || res.Code != "BUYER_PROOF_CHAIN_VERIFIER_REQUIRED" {
		t.Fatalf("expected BUYER_PROOF_CHAIN_VERIFIER_REQUIRED, got %+v", res)
	}

	fetcher := &stubBuyerProofFetcher{
		creds: map[string][]BuyerProofCredentialSnapshot{
			acct: {{CredID: "cred-01", IPIdentity: 1, Active: true, ValidToYYYYMM: "209912"}},
		},
	}

	// 2. Passes when active credential, accepted IdP, and presentation check pass
	okRes := VerifyBuyerProofOnChain(context.Background(), env, []uint32{0, 1}, fetcher, func(_ context.Context, _ BuyerProofEnvelope, _ string, _ BuyerProofCredentialSnapshot) (bool, error) {
		return true, nil
	})
	if !okRes.Valid || !okRes.ChainVerified || okRes.IPIdentity != 1 {
		t.Fatalf("expected valid chain verification, got %+v", okRes)
	}

	// 3. Rejects unaccepted identityProvider
	badIdp := VerifyBuyerProofOnChain(context.Background(), env, []uint32{2}, fetcher, func(_ context.Context, _ BuyerProofEnvelope, _ string, _ BuyerProofCredentialSnapshot) (bool, error) {
		return true, nil
	})
	if badIdp.Valid || badIdp.Code != "BUYER_PROOF_INVALID" {
		t.Fatalf("expected BUYER_PROOF_INVALID for unaccepted IdP, got %+v", badIdp)
	}
}
