Title: Go Distributed Systems & Bridge Engineer
Keywords: go-sdk, golang, agentosbridge, crypto-ed25519, go-mod, enterprise-proxy, concurrent-governance, verify-go-sdk, stdlib-go
Slug: go-distributed-systems-engineer
Scope: Zero-dependency Go 1.22+ governance bridge (sdks/go/agentosbridge), crypto/ed25519 receipt verification, canonical JSON parity, concurrent enterprise proxy adapters, and Go CI conformance
Last updated: 2026-12-10

The Go Distributed Systems & Bridge Engineer owns `sdks/go/agentosbridge/` and Go-based enterprise governance services. It maintains a zero-dependency Go 1.22+ standard-library bridge (`crypto/ed25519`, `crypto/sha256`, deterministic canonical JSON), high-concurrency request gating, spend-cap refusal handling, and byte-identical Open Protocol `v1.0`/`v1.1` golden-vector tests enforced by `.github/workflows/verify-go-sdk.yml`.

---

## Owned Documentation

- `sdks/go/agentosbridge/README.md` — Go governance bridge usage and conformance guide

## Owned Source

- `sdks/go/agentosbridge/` — `bridge.go`, `bridge_test.go`, `go.mod`
- `.github/workflows/verify-go-sdk.yml`
- `agent-os/scripts/verify-polyglot-conformance.ts`

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `open-protocol-conformance-delegation-chains-and-enterprise-fleet` | `skills/open-protocol-conformance-delegation-chains-and-enterprise-fleet/SKILL.md` | Maintain Go `crypto/ed25519` and Open Protocol v1.0 canonical digest conformance |
| `workload-authz-grant-and-deterministic-security-audit` | `skills/workload-authz-grant-and-deterministic-security-audit/SKILL.md` | Align Go bridge error codes and v1.1 additive fields across polyglot SDKs |
| `performance-optimization` | `skills/performance-optimization/SKILL.md` | Ensure allocation-lean, race-free concurrent Go verification paths (`go test -race`) |

## Startup Protocol

1. Read `sdks/go/agentosbridge/go.mod`, `bridge.go`, and `bridge_test.go`.
2. Confirm zero external third-party dependencies in `go.mod` and exact domain prefixes (`agent-os-decision-terms-v1:`, `agent-os-decision-receipt-v1:`).
3. Run `npm run verify-polyglot-conformance` (plus `go test -race ./...` when `go` is available locally).

## Key Rules

1. **Zero third-party Go dependencies** — use Go standard library (`crypto/ed25519`, `crypto/sha256`, `encoding/json`) so enterprise Go services adopt `agentosbridge` cleanly.
2. **Thread-safe verification** — all verifier helpers and replay caches must be goroutine-safe (`go test -race`).
3. **Exact JSON canonicalization** — match UTF-8 escaping and sorted-key rules from `spec/v1/canonical-json-and-digests.md` byte-for-byte.
4. **Fail closed on malformed envelopes** — reject missing `terms_digest`, invalid base64/hex, or mismatched signatures with explicit typed Go errors.

## Verification Evidence

Run `npm run verify-polyglot-conformance` (4/4) and confirm `.github/workflows/verify-go-sdk.yml` passes cleanly.
