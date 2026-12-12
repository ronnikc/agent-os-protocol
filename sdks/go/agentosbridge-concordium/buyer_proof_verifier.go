// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

package agentosbridgeconcordium

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/url"
	"slices"
	"strings"
	"time"
)

// BuyerProofEnvelope represents an x402 `concordium-buyer-proof` v1 or v2 envelope
// (`x402-foundation/x402#4182`).
type BuyerProofEnvelope struct {
	Version             int    `json:"version"`
	Network             string `json:"network"` // "mainnet" | "testnet"
	Account             string `json:"account,omitempty"`
	Origin              string `json:"origin,omitempty"`
	PayerNetwork        string `json:"payerNetwork,omitempty"`
	PayerAddress        string `json:"payerAddress,omitempty"`
	PayerCis8KeyHex     string `json:"payerCis8KeyHex,omitempty"`
	CredID              string `json:"credId"`
	PresentationContext string `json:"presentationContext"`
}

// BuyerProofCredentialSnapshot models an on-chain Concordium credential record.
type BuyerProofCredentialSnapshot struct {
	CredID        string
	IPIdentity    uint32
	Active        bool
	ValidToYYYYMM string
}

// BuyerProofCis8Binding models an on-chain CIS-8 key registration binding.
type BuyerProofCis8Binding struct {
	PublicKeyHex   string
	CredID         string
	AccountAddress string
	StillBound     bool
}

// BuyerProofChainFetcher abstracts on-chain Concordium lookups (gRPC v2 or test double).
type BuyerProofChainFetcher interface {
	FetchAccountCredentials(ctx context.Context, network, accountAddress string) ([]BuyerProofCredentialSnapshot, error)
	FetchCis8Binding(ctx context.Context, network, publicKeyHex string) (*BuyerProofCis8Binding, error)
}

// BuyerProofPresentationChecker verifies the cryptographic ZKP presentation against chain parameters.
type BuyerProofPresentationChecker func(ctx context.Context, env BuyerProofEnvelope, expectedChallenge string, cred BuyerProofCredentialSnapshot) (bool, error)

// BuyerProofVerificationResult reports fail-closed verification results for x402 sellers/facilitators.
type BuyerProofVerificationResult struct {
	Valid             bool
	ChainVerified     bool
	ExpectedChallenge string
	IPIdentity        uint32
	Code              string
	Reason            string
}

// ComputeBuyerProofChallengeV1 computes:
// hex(sha256("concordium-x402-buyer-proof:v1|" + network + "|" + account))
func ComputeBuyerProofChallengeV1(network, account string) (string, error) {
	netNorm := normalizeBuyerProofNetwork(network)
	if netNorm == "" {
		return "", errors.New("BUYER_PROOF_INVALID_NETWORK")
	}
	acct := strings.TrimSpace(account)
	if acct == "" {
		return "", errors.New("BUYER_PROOF_ACCOUNT_REQUIRED")
	}
	sum := sha256.Sum256([]byte("concordium-x402-buyer-proof:v1|" + netNorm + "|" + acct))
	return hex.EncodeToString(sum[:]), nil
}

// ComputeBuyerProofChallengeV2 computes:
// hex(sha256("concordium-x402-buyer-proof:v2|" + network + "|" + origin + "|" + payerNetwork + "|" + payerAddress))
func ComputeBuyerProofChallengeV2(network, origin, payerNetwork, payerAddress string) (string, error) {
	netNorm := normalizeBuyerProofNetwork(network)
	if netNorm == "" {
		return "", errors.New("BUYER_PROOF_INVALID_NETWORK")
	}
	u, err := url.Parse(strings.TrimSpace(origin))
	if err != nil || u.Scheme == "" || u.Host == "" {
		return "", errors.New("BUYER_PROOF_INVALID_ORIGIN")
	}
	normOrigin := strings.ToLower(u.Scheme + "://" + u.Host)
	pNet := strings.TrimSpace(payerNetwork)
	pAddr := strings.TrimSpace(payerAddress)
	if pNet == "" || pAddr == "" {
		return "", errors.New("BUYER_PROOF_PAYER_REQUIRED")
	}
	if strings.HasPrefix(strings.ToLower(pNet), "eip155:") {
		pAddr = strings.ToLower(pAddr)
	}
	sum := sha256.Sum256([]byte("concordium-x402-buyer-proof:v2|" + netNorm + "|" + normOrigin + "|" + pNet + "|" + pAddr))
	return hex.EncodeToString(sum[:]), nil
}

func normalizeBuyerProofNetwork(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "mainnet", "ccd:9dd9ca4d19e9393877d2c44b70f89acb":
		return "mainnet"
	case "testnet", "ccd:4221332d34e1694168c2a0c0b3fd0f27":
		return "testnet"
	default:
		return ""
	}
}

// VerifyBuyerProofOnChain performs fail-closed structural, challenge, active-credential,
// account/CIS-8 binding, identityProviders allowlist, and cryptographic presentation checks.
func VerifyBuyerProofOnChain(
	ctx context.Context,
	env BuyerProofEnvelope,
	acceptedIPs []uint32,
	fetcher BuyerProofChainFetcher,
	checkPresentation BuyerProofPresentationChecker,
) BuyerProofVerificationResult {
	if fetcher == nil || checkPresentation == nil {
		return BuyerProofVerificationResult{
			Valid:  false,
			Code:   "BUYER_PROOF_CHAIN_VERIFIER_REQUIRED",
			Reason: "Both on-chain fetcher and cryptographic presentation checker are required.",
		}
	}
	netNorm := normalizeBuyerProofNetwork(env.Network)
	if netNorm == "" {
		return BuyerProofVerificationResult{Valid: false, Code: "BUYER_PROOF_INVALID", Reason: "Unsupported Concordium network."}
	}

	var expectedChallenge string
	var err error
	if env.Version == 1 {
		expectedChallenge, err = ComputeBuyerProofChallengeV1(netNorm, env.Account)
	} else if env.Version == 2 {
		expectedChallenge, err = ComputeBuyerProofChallengeV2(netNorm, env.Origin, env.PayerNetwork, env.PayerAddress)
	} else {
		return BuyerProofVerificationResult{Valid: false, Code: "BUYER_PROOF_INVALID", Reason: "Unsupported buyer proof version."}
	}
	if err != nil {
		return BuyerProofVerificationResult{Valid: false, Code: "BUYER_PROOF_INVALID", Reason: err.Error()}
	}
	if !strings.EqualFold(strings.TrimSpace(env.PresentationContext), expectedChallenge) {
		return BuyerProofVerificationResult{
			Valid:             false,
			ExpectedChallenge: expectedChallenge,
			Code:              "BUYER_PROOF_INVALID",
			Reason:            "presentationContext does not match expected SHA-256 challenge.",
		}
	}

	credID := strings.TrimSpace(env.CredID)
	if credID == "" {
		return BuyerProofVerificationResult{Valid: false, ExpectedChallenge: expectedChallenge, Code: "BUYER_PROOF_BINDING_MISMATCH", Reason: "credId is required."}
	}

	accountAddr := strings.TrimSpace(env.Account)
	if env.Version == 2 && strings.TrimSpace(env.PayerCis8KeyHex) != "" {
		cis8, err := fetcher.FetchCis8Binding(ctx, netNorm, strings.TrimSpace(env.PayerCis8KeyHex))
		if err != nil {
			return BuyerProofVerificationResult{Valid: false, ExpectedChallenge: expectedChallenge, Code: "BUYER_PROOF_VERIFIER_UNAVAILABLE", Reason: err.Error()}
		}
		if cis8 == nil || !cis8.StillBound || !strings.EqualFold(cis8.CredID, credID) {
			return BuyerProofVerificationResult{Valid: false, ExpectedChallenge: expectedChallenge, Code: "BUYER_PROOF_BINDING_MISMATCH", Reason: "CIS-8 key is not actively bound to credId."}
		}
		if cis8.AccountAddress != "" {
			accountAddr = cis8.AccountAddress
		}
	}
	if accountAddr == "" {
		return BuyerProofVerificationResult{Valid: false, ExpectedChallenge: expectedChallenge, Code: "BUYER_PROOF_BINDING_MISMATCH", Reason: "No bound Concordium account address resolved."}
	}

	creds, err := fetcher.FetchAccountCredentials(ctx, netNorm, accountAddr)
	if err != nil {
		return BuyerProofVerificationResult{Valid: false, ExpectedChallenge: expectedChallenge, Code: "BUYER_PROOF_VERIFIER_UNAVAILABLE", Reason: err.Error()}
	}

	var matched *BuyerProofCredentialSnapshot
	for i := range creds {
		if strings.EqualFold(creds[i].CredID, credID) {
			matched = &creds[i]
			break
		}
	}
	if matched == nil {
		return BuyerProofVerificationResult{Valid: false, ExpectedChallenge: expectedChallenge, Code: "BUYER_PROOF_BINDING_MISMATCH", Reason: "Credential not found on account."}
	}
	nowYYYYMM := time.Now().UTC().Format("200601")
	if !matched.Active || (matched.ValidToYYYYMM != "" && matched.ValidToYYYYMM < nowYYYYMM) {
		return BuyerProofVerificationResult{Valid: false, ExpectedChallenge: expectedChallenge, IPIdentity: matched.IPIdentity, Code: "BUYER_PROOF_CREDENTIAL_INACTIVE", Reason: "Credential is revoked or expired on chain."}
	}
	if len(acceptedIPs) > 0 && !slices.Contains(acceptedIPs, matched.IPIdentity) {
		return BuyerProofVerificationResult{
			Valid:             false,
			ExpectedChallenge: expectedChallenge,
			IPIdentity:        matched.IPIdentity,
			Code:              "BUYER_PROOF_INVALID",
			Reason:            fmt.Sprintf("Credential identityProvider %d is not accepted.", matched.IPIdentity),
		}
	}

	ok, err := checkPresentation(ctx, env, expectedChallenge, *matched)
	if err != nil {
		return BuyerProofVerificationResult{Valid: false, ExpectedChallenge: expectedChallenge, IPIdentity: matched.IPIdentity, Code: "BUYER_PROOF_VERIFIER_UNAVAILABLE", Reason: err.Error()}
	}
	if !ok {
		return BuyerProofVerificationResult{Valid: false, ExpectedChallenge: expectedChallenge, IPIdentity: matched.IPIdentity, Code: "BUYER_PROOF_PRESENTATION_INVALID", Reason: "Cryptographic ZKP presentation verification failed."}
	}

	return BuyerProofVerificationResult{
		Valid:             true,
		ChainVerified:     true,
		ExpectedChallenge: expectedChallenge,
		IPIdentity:        matched.IPIdentity,
	}
}
