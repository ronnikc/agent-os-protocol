Title: Open Protocol v1.0 Conformance, Hierarchical Delegation Chains & Enterprise Fleet Operations
Keywords: open-protocol-v1, conformance-suite, json-schema, delegation-chains, attenuation, cascading-revocation, enterprise-fleet, helm-chart, docker-rootless, org-policy-distributor, fleet-emergency-halt, auditor-portal, webcrypto, airgap-bundle, polyglot-sdk, go-sdk, rust-sdk
Agents: api, backend, infrastructure, security, frontend, test, boss-agent
When to use: Validating third-party or polyglot (TypeScript, Python, Go, Rust) implementations against Open Protocol v1.0 RFC specs and golden vectors (`@agent-os-protocol/conformance`), issuing/verifying attenuated sub-agent `DelegationChain`s with cascading revocation, deploying the hardened rootless Enterprise Docker/Helm fleet kit and signed `OrgPolicyDistributor` / `FLEET_EMERGENCY_HALT`, running offline browser verification via `apps/auditor-portal/`, or packaging zero-egress air-gapped bundles with `agent-os airgap bundle|verify`.
Version: 1.1.0
Last updated: 2026-12-09

# Open Protocol v1.0 Conformance, Hierarchical Delegation Chains & Enterprise Fleet Operations

## Overview

Phase 20 (`v3.0.0`) establishes Agent OS Protocol as an open, independently verifiable industry protocol standard and turnkey enterprise autonomous fleet:

1. **Open Protocol v1.0 Spec & Independent Conformance Suite (`AO-20A`):** Four normative RFC specs (`spec/v1/*.md`), six Draft 2020-12 JSON Schemas (`spec/v1/schemas/*.schema.json`), 18 positive/negative golden vectors (`spec/v1/vectors/conformance-vectors-v1.json`), and standalone `@agent-os-protocol/conformance` producing deterministic SHA-256 conformance reports.
2. **Hierarchical Sub-Agent Delegation Chains & Least-Privilege Attenuation (`AO-20B`):** Cryptographic `DelegationChain` (`packages/protocol-core/src/delegation-chains.ts`) enforcing strict subset attenuation across actions/tools, browser origins, remaining spend caps (`childCap <= remainingParentCap`), and TTLs (`childExpiry <= parentExpiry`), bounded by human-configured `maxDelegationDepth` (default `2`), with instant cascading revocation (`DELEGATION_CHAIN_REVOKED`) and `rootHumanDid` + `delegationChainDigest` stamped into `ExecutionGovernancePipeline` traces and `.agent-os-audit.json`.
3. **Enterprise Fleet Control Plane & Hardened Docker / Helm Kit (`AO-20C`):** Turnkey rootless (`USER 10001:10001`) multi-stage Dockerfiles + Enterprise Compose (`deploy/enterprise/`), production Kubernetes Helm Chart (`deploy/helm/agent-os-lobby/` with `restricted` PodSecurity, HPA, PDB, NetworkPolicy, `/health`, `/metrics`), and signed `OrgPolicyDistributor` + `WorkstationFleetPolicyEnforcer` + `FLEET_EMERGENCY_HALT` preserving the non-custodial invariant (`ORG_ADMIN_CANNOT_SIGN_FOR_EMPLOYEE`).
4. **Zero-Install Browser Auditor Portal & Air-Gapped Enterprise Bundle (`AO-20D`):** Standalone client-side `apps/auditor-portal/` (strict `connect-src 'none'` CSP, zero external CDNs, pure W3C WebCrypto `crypto.subtle` Ed25519/ES256/SHA-256 verification + printable Executive Audit Report) and `agent-os airgap bundle|verify` (`SECRET_MATERIAL_FORBIDDEN` fail-closed secret block).
5. **Cross-Language Governance Bridges (`AO-20E`):** Byte-identical Open Protocol v1.0 digest parity across TypeScript (`@agent-os-protocol/governance-bridge`), Python (`agent-os-bridge`), zero-dependency Go 1.22+ (`sdks/go/agentosbridge`), and minimal Rust 2021 (`sdks/rust/agent-os-bridge`).

## Workflow

1. **Validate Wire-Level Interoperability (`AO-20A`):**
   - Run `npm run verify-protocol-conformance` or execute `packages/conformance/dist/cli.js --spec-dir spec/v1 --json`.
   - Confirm zero vector failures and match the deterministic `reportSha256` across environments.
2. **Issue & Enforce Attenuated Delegation Chains (`AO-20B`):**
   - Mint root human delegation via `issueRootHumanDelegation(...)` with explicit `maxDelegationDepth`, allowed actions/origins, spend cap, and expiry.
   - Narrow child delegations via `issueChildDelegation(...)` passing `parentSpentUsd`; never widen tools, origins, caps, or TTLs (`DELEGATION_ATTENUATION_VIOLATION`).
   - Pass `delegationChain` and `delegationContext` into `ExecutionGovernancePipeline.execute(...)`; revoke any ancestor node via `revokeDelegationNode(...)` to halt all descendants immediately (`DELEGATION_CHAIN_REVOKED`).
3. **Operate Enterprise Fleet Control Plane (`AO-20C`):**
   - Deploy self-hosted stack with `deploy/enterprise/docker-compose.enterprise.yml` or `helm upgrade --install agent-os-lobby deploy/helm/agent-os-lobby`.
   - Distribute signed org baselines via `PUT /api/v1/fleet/policy` and enforce on workstations with `WorkstationFleetPolicyEnforcer`; trigger `emergencyHalt: true` (`FLEET_EMERGENCY_HALT`) for immediate fleet-wide stop while keeping employee signing keys strictly non-custodial.
4. **Verify Offline in Browser & Air-Gapped Environments (`AO-20D`):**
   - Open `apps/auditor-portal/index.html` directly (local `file://` or static host) and drop `.agent-os-audit.json`, EU AI Act / ISO 27001 / SOC 2 Compliance Packs, `DecisionReceipt`s, or CycloneDX 1.5 SBOMs for zero-upload WebCrypto verification and PDF printing.
   - Package zero-egress artifacts via `agent-os airgap bundle --out <dir>` and verify offline via `agent-os airgap verify <dir>`.
5. **Integrate Polyglot Go & Rust Agent Services (`AO-20E`):**
   - Import `github.com/ronnikc/agent-os-protocol/sdks/go/agentosbridge` (Go 1.22+ stdlib) or `agent-os-bridge` (Rust 2021 crate) and verify `go test ./...` / `cargo test` against `spec/v1/vectors/conformance-vectors-v1.json`.

## Input Schema

```yaml
mode: conformance | delegation-chain | enterprise-fleet | auditor-portal | airgap-bundle | polyglot-sdk
specDir: string                        # default: spec/v1
organizationId: string
rootHumanDid: string                   # did:ccd:mainnet:...
maxDelegationDepth: integer            # default: 2
mandatorySandboxTier: os-native-strict | local-sandbox
sdkLanguage: typescript | python | go | rust
```

## Output Schema

```yaml
ok: boolean
conformanceReportSha256: string
delegationChainDigest: string
fleetPolicyVersion: integer
emergencyHaltActive: boolean
webCryptoVerified: boolean
airgapFileCount: integer
polyglotDigestParity: boolean
```

## Quality Gate

- `npm run verify-protocol-conformance` passes (3/3)
- `npm run verify-delegation-chains` passes (4/4)
- `npm run verify-enterprise-fleet` passes (4/4)
- `npm run verify-auditor-portal-airgap` passes (3/3)
- `npm run verify-polyglot-conformance` passes (3/3)
- `npm run verify-phase20-e2e` passes (5/5)

## Chain Metadata

```yaml
slug: open-protocol-conformance-delegation-chains-and-enterprise-fleet
stage: S4
suggested_next:
  - observability-e2ee-sync-live-marketplace-and-facilitator-routing
  - verifiable-decision-receipts
  - security-and-hardening
```

## Error Handling

- **Attempted privilege widening or depth overflow in child delegation:** Reject fail-closed with `DELEGATION_ATTENUATION_VIOLATION` or `DELEGATION_DEPTH_EXCEEDED`.
- **Revoked root or intermediate delegate node:** Reject execution immediately with `DELEGATION_CHAIN_REVOKED`.
- **Tampered or downgraded org fleet policy:** Reject with `POLICY_ROLLBACK_REJECTED` or invalid signature; reject org-admin forgery of employee receipts with `ORG_ADMIN_CANNOT_SIGN_FOR_EMPLOYEE`.
- **Secret file (`.env`, private key, vault) passed to air-gap bundler:** Abort fail-closed before copy with `SECRET_MATERIAL_FORBIDDEN`.
