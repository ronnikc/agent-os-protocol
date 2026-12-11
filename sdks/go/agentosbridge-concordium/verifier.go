// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

// Package agentosbridgeconcordium provides an optional Concordium on-chain
// account verifier built on Concordium's official Go SDK (`concordium-go-sdk`)
// so Go integrators using `agentosbridge.LocalGovernanceBridge` can enable
// fail-closed strict mode with Concordium as the cryptographic root of trust
// in one line.
package agentosbridgeconcordium

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"time"

	v2 "github.com/Concordium/concordium-go-sdk/v2"
	"github.com/Concordium/concordium-go-sdk/v2/pb"
	"github.com/ronnikc/agent-os-protocol/sdks/go/agentosbridge"
)

const (
	MainnetGRPCEndpoint = "grpc.mainnet.concordium.software:20000"
	TestnetGRPCEndpoint = "grpc.testnet.concordium.com:20000"
	defaultRPCTimeout   = 10 * time.Second
)

// AccountInfoFetcher abstracts fetching on-chain Concordium AccountInfo for a
// parsed 32-byte AccountAddress (injected in unit tests; backed by gRPC v2 in production).
type AccountInfoFetcher func(ctx context.Context, addr v2.AccountAddress) (*pb.AccountInfo, error)

// OnChainVerifier verifies `signer.scheme == "concordium-account"` DecisionReceipts
// against fresh on-chain Concordium AccountInfo credentials and thresholds.
type OnChainVerifier struct {
	NodeAddress string
	UseTLS      bool
	Timeout     time.Duration
	Fetcher     AccountInfoFetcher

	mu     sync.Mutex
	client *v2.Client
}

// NewMainnetVerifier returns an OnChainVerifier targeting Concordium's public Mainnet gRPC v2 node over TLS.
func NewMainnetVerifier() *OnChainVerifier {
	return NewGRPCVerifier(MainnetGRPCEndpoint, true)
}

// NewTestnetVerifier returns an OnChainVerifier targeting Concordium's public Testnet gRPC v2 node over TLS.
func NewTestnetVerifier() *OnChainVerifier {
	return NewGRPCVerifier(TestnetGRPCEndpoint, true)
}

// NewGRPCVerifier returns an OnChainVerifier targeting a custom Concordium gRPC v2 node endpoint.
func NewGRPCVerifier(nodeAddress string, useTLS bool) *OnChainVerifier {
	return &OnChainVerifier{
		NodeAddress: strings.TrimSpace(nodeAddress),
		UseTLS:      useTLS,
		Timeout:     defaultRPCTimeout,
	}
}

// NewWithFetcher returns an OnChainVerifier backed by a custom AccountInfoFetcher (useful for tests or custom gateways).
func NewWithFetcher(fetcher AccountInfoFetcher) *OnChainVerifier {
	return &OnChainVerifier{
		Timeout: defaultRPCTimeout,
		Fetcher: fetcher,
	}
}

// Close releases the underlying gRPC client connection if one was opened.
func (v *OnChainVerifier) Close() error {
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.client != nil {
		err := v.client.Close()
		v.client = nil
		return err
	}
	return nil
}

func (v *OnChainVerifier) getClient() (*v2.Client, error) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.client != nil {
		return v.client, nil
	}
	addr := strings.TrimSpace(v.NodeAddress)
	if addr == "" {
		return nil, errors.New("CONCORDIUM_NODE_ADDRESS_REQUIRED")
	}
	cfg := v2.Config{NodeAddress: addr}
	if v.UseTLS {
		creds, err := v2.HostTLSRoots()
		if err != nil {
			return nil, fmt.Errorf("CONCORDIUM_TLS_ERROR: %w", err)
		}
		cfg.TlsCredentials = creds
	}
	client, err := v2.NewClient(cfg)
	if err != nil {
		return nil, fmt.Errorf("CONCORDIUM_GRPC_CONNECT_ERROR: %w", err)
	}
	v.client = client
	return client, nil
}

func (v *OnChainVerifier) fetchAccountInfo(ctx context.Context, addr v2.AccountAddress) (*pb.AccountInfo, error) {
	if v.Fetcher != nil {
		return v.Fetcher(ctx, addr)
	}
	client, err := v.getClient()
	if err != nil {
		return nil, err
	}
	req := &pb.AccountInfoRequest{
		BlockHash: &pb.BlockHashInput{
			BlockHashInput: &pb.BlockHashInput_LastFinal{
				LastFinal: &pb.Empty{},
			},
		},
		AccountIdentifier: &pb.AccountIdentifierInput{
			AccountIdentifierInput: &pb.AccountIdentifierInput_Address{
				Address: &pb.AccountAddress{Value: addr.Value[:]},
			},
		},
	}
	info, err := client.GrpcClient.GetAccountInfo(ctx, req)
	if err != nil {
		return nil, fmt.Errorf("CONCORDIUM_ACCOUNT_LOOKUP_FAILED: %w", err)
	}
	if info == nil {
		return nil, errors.New("CONCORDIUM_ACCOUNT_NOT_FOUND")
	}
	return info, nil
}

// Verify implements `agentosbridge.ConcordiumAccountVerifier` so it can be assigned directly:
//
//	bridge.ConcordiumVerifier = concordium.NewMainnetVerifier().Verify
func (v *OnChainVerifier) Verify(receipt agentosbridge.DecisionReceipt, expectedTermsDigest string) error {
	timeout := v.Timeout
	if timeout <= 0 {
		timeout = defaultRPCTimeout
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	return v.VerifyContext(ctx, receipt, expectedTermsDigest)
}

// VerifyContext verifies a `concordium-account` DecisionReceipt using the supplied context.
func (v *OnChainVerifier) VerifyContext(ctx context.Context, receipt agentosbridge.DecisionReceipt, expectedTermsDigest string) error {
	if receipt.Signer.Scheme != "concordium-account" {
		return errors.New("NOT_CONCORDIUM_ACCOUNT_RECEIPT")
	}
	addr, err := v2.AccountAddressFromString(strings.TrimSpace(receipt.Signer.ID))
	if err != nil {
		return errors.New("INVALID_CONCORDIUM_ACCOUNT_ADDRESS")
	}
	info, err := v.fetchAccountInfo(ctx, addr)
	if err != nil {
		return err
	}
	return VerifyAccountSignature(receipt, info, expectedTermsDigest)
}

// VerifyAccountSignature cryptographically verifies a `concordium-account` DecisionReceipt v1
// against a Concordium protobuf `pb.AccountInfo` snapshot (enforcing account threshold,
// per-credential signature threshold, and Ed25519 verification over CanonicalReceiptBytes).
func VerifyAccountSignature(receipt agentosbridge.DecisionReceipt, info *pb.AccountInfo, expectedTermsDigest string) error {
	if receipt.Signer.Scheme != "concordium-account" {
		return errors.New("NOT_CONCORDIUM_ACCOUNT_RECEIPT")
	}
	if receipt.Payload.Version != 1 {
		return errors.New("UNSUPPORTED_RECEIPT_VERSION")
	}
	if info == nil {
		return errors.New("CONCORDIUM_ACCOUNT_NOT_FOUND")
	}

	signerAddr, err := v2.AccountAddressFromString(strings.TrimSpace(receipt.Signer.ID))
	if err != nil {
		return errors.New("INVALID_CONCORDIUM_ACCOUNT_ADDRESS")
	}
	if infoAddr := info.GetAddress().GetValue(); len(infoAddr) > 0 {
		if !bytes.Equal(infoAddr, signerAddr.Value[:]) {
			return errors.New("ACCOUNT_INFO_ADDRESS_MISMATCH")
		}
	}

	if expectedTermsDigest != "" && strings.ToLower(receipt.Payload.TermsDigest) != strings.ToLower(expectedTermsDigest) {
		return errors.New("TERMS_DIGEST_MISMATCH")
	}

	bytesToSign, err := agentosbridge.CanonicalReceiptBytes(receipt.Payload)
	if err != nil {
		return err
	}
	sum := sha256.Sum256(bytesToSign)
	if strings.ToLower(receipt.PayloadDigest) != hex.EncodeToString(sum[:]) {
		return errors.New("PAYLOAD_DIGEST_MISMATCH")
	}

	var sigMap map[string]map[string]string
	if err := json.Unmarshal([]byte(strings.TrimSpace(receipt.Signature)), &sigMap); err != nil || len(sigMap) == 0 {
		return errors.New("INVALID_CONCORDIUM_SIGNATURE_MAP")
	}

	accountThreshold := info.GetThreshold().GetValue()
	if accountThreshold < 1 || len(sigMap) < int(accountThreshold) {
		return errors.New("INVALID_CONCORDIUM_SIGNATURE")
	}

	creds := info.GetCreds()
	if len(creds) == 0 {
		return errors.New("INVALID_CONCORDIUM_SIGNATURE")
	}

	for credIdxStr, credSigs := range sigMap {
		credIdx64, err := strconv.ParseUint(credIdxStr, 10, 32)
		if err != nil || len(credSigs) == 0 {
			return errors.New("INVALID_CONCORDIUM_SIGNATURE")
		}
		cred, ok := creds[uint32(credIdx64)]
		if !ok || cred == nil {
			return errors.New("INVALID_CONCORDIUM_SIGNATURE")
		}
		var credKeys *pb.CredentialPublicKeys
		if initCred := cred.GetInitial(); initCred != nil {
			credKeys = initCred.GetKeys()
		} else if normCred := cred.GetNormal(); normCred != nil {
			credKeys = normCred.GetKeys()
		}
		if credKeys == nil {
			return errors.New("INVALID_CONCORDIUM_SIGNATURE")
		}
		credThreshold := credKeys.GetThreshold().GetValue()
		if credThreshold < 1 || len(credSigs) < int(credThreshold) {
			return errors.New("INVALID_CONCORDIUM_SIGNATURE")
		}
		pubKeys := credKeys.GetKeys()
		for keyIdxStr, sigHex := range credSigs {
			keyIdx64, err := strconv.ParseUint(keyIdxStr, 10, 32)
			if err != nil {
				return errors.New("INVALID_CONCORDIUM_SIGNATURE")
			}
			verifyKey, ok := pubKeys[uint32(keyIdx64)]
			if !ok || verifyKey == nil {
				return errors.New("INVALID_CONCORDIUM_SIGNATURE")
			}
			pubBytes := verifyKey.GetEd25519Key()
			if len(pubBytes) != ed25519.PublicKeySize {
				return errors.New("INVALID_CONCORDIUM_SIGNATURE")
			}
			sigBytes, err := hex.DecodeString(strings.TrimSpace(sigHex))
			if err != nil || len(sigBytes) != ed25519.SignatureSize {
				return errors.New("INVALID_CONCORDIUM_SIGNATURE")
			}
			if !ed25519.Verify(ed25519.PublicKey(pubBytes), bytesToSign, sigBytes) {
				return errors.New("INVALID_CONCORDIUM_SIGNATURE")
			}
		}
	}

	if receipt.WorkloadIdentity != nil {
		if err := agentosbridge.VerifyWorkloadIdentity(*receipt.WorkloadIdentity); err != nil {
			return err
		}
	}
	if receipt.PqCosignature != nil {
		if err := agentosbridge.VerifyPqCosignatureEnvelope(receipt.PayloadDigest, *receipt.PqCosignature, true); err != nil {
			return err
		}
	}

	return nil
}
