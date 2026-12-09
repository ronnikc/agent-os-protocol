# `agentosbridge` — Zero-Dependency Go Governance Bridge for Agent OS Protocol

Pure Go 1.22+ stdlib client (`crypto/ed25519`, `crypto/sha256`, `encoding/json`, `net/http`) implementing Open Protocol v1.0:

- Byte-identical `CanonicalJSON` and `ComputeTermsDigest` (`agent-os-decision-terms-v1:`)
- Offline `VerifyDecisionReceiptEd25519` (`agent-os-decision-receipt-v1:`)
- Zero-server in-process `LocalGovernanceBridge` with spend caps, refusal ledger, and offline SHA-256 audit bundles
- Remote Lobby / Panel HTTP client (`HttpGovernanceClient`)

## Run Conformance Tests

```bash
cd sdks/go/agentosbridge
go test -v ./...
```
