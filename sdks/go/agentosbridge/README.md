# `agentosbridge` — Zero-Dependency Go Governance Bridge for Agent OS Protocol

Pure Go 1.22+ stdlib client (`crypto/ed25519`, `crypto/sha256`, `encoding/json`, `net/http`) implementing **Open Protocol v1.0 & v1.1**:

- Byte-identical `CanonicalJSON` and `ComputeTermsDigest` (`agent-os-decision-terms-v1:`)
- Offline `VerifyDecisionReceiptEd25519` (`agent-os-decision-receipt-v1:`) with Open Protocol v1.1 `WorkloadIdentityContext` (`oauth-wag+jwt`) and fail-closed `PqCosignatureEnvelope` (`PQ_DIGEST_BINDING_MISMATCH` / `PQ_VERIFIER_UNAVAILABLE`) support
- Hierarchical `VerifyDelegationChain` enforcing strict subset attenuation (`DELEGATION_ATTENUATION_VIOLATION`), depth caps (`DELEGATION_DEPTH_EXCEEDED`), and cascading revocation (`DELEGATION_CHAIN_REVOKED`)
- Zero-server in-process `LocalGovernanceBridge` with spend caps, refusal ledger, and offline SHA-256 audit bundles
- Remote Lobby / Panel HTTP client (`HttpGovernanceClient`)

## Install via Go Module Proxy

When tagged with the Go sub-module tag (`sdks/go/agentosbridge/vX.Y.Z`):

```bash
go get github.com/ronnikc/agent-os-protocol/sdks/go/agentosbridge@v3.5.0
```

## Run Conformance Tests

```bash
cd sdks/go/agentosbridge
go vet ./...
go test -v ./...
```
